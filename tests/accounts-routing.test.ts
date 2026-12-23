import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setInstalledClientsScanner, resolveTierTarget } from "../src/config/quota-health.js";
import { availableDelegationClients, parseCrossHarnessConfig, resolveDelegatedClient } from "../src/delegation/cross-harness.js";
import { Health } from "../src/failover/health.js";
import { resolvePeerStage } from "../src/herdr/peer.js";
import { planExecution } from "../src/pipelines/planner.js";
import type { TriageDecision } from "../src/types/index.js";

const NOW = Date.now();
const HOUR = 3_600_000;

let configDir: string;
let stateDir: string;
let health: Health;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function declareAccounts(accounts: unknown): void {
  writeFileSync(join(configDir, "routing.json"), JSON.stringify({ pins: {}, overrides: {}, accounts }));
}

const WORK = { claude: { work: { env: { CLAUDE_CONFIG_DIR: "/srv/claude-work-fixture" } } } };

function usage(file: string, percent: number): void {
  writeFileSync(join(stateDir, file), JSON.stringify({ updatedAt: NOW - 1000, limits: [{ kind: "seven_day", percentUsed: percent, resetsAt: NOW + 2 * HOUR }] }));
}

function opts(extra: Record<string, unknown> = {}) {
  return { configDir, stateDir, health, now: () => NOW, ...extra } as Parameters<typeof resolveTierTarget>[2];
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "jev-accr-cfg-"));
  stateDir = mkdtempSync(join(tmpdir(), "jev-accr-state-"));
  health = new Health({ env: { HERDR_JEV_HEALTH_DIR: stateDir }, now: () => NOW });
  setEnv("HERDR_JEV_CONFIG_DIR", configDir);
  setEnv("HERDR_JEV_STATE_DIR", stateDir);
  setEnv("HERDR_JEV_HEALTH_DIR", stateDir);
  setEnv("HERDR_JEV_CROSS_HARNESS", undefined);
  setEnv("HERDR_JEV_EXCLUDE_CLIENTS", undefined);
  setEnv("HERDR_JEV_ENABLE_OPENCODE", undefined);
});

afterEach(() => {
  setInstalledClientsScanner(null);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  rmSync(configDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("resolveTierTarget fallback order", () => {
  it("another installed CLI comes first, with accounts declared or not", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    expect(resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude", "codex"] })).client).toBe("codex");
    declareAccounts(WORK);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude", "codex"] }));
    expect(target.client).toBe("codex");
    expect(target.account).toBeUndefined();
  });

  it("with no other CLI installed the same CLI on a declared healthy account, same model", () => {
    declareAccounts(WORK);
    const before = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"] }));
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"] }));
    expect(target.client).toBe("claude");
    expect(target.account).toBe("work");
    expect(target.model).toBe(before.model);
    expect(target.health).toBe("healthy");
    expect(target.allExhausted).toBeUndefined();
    expect(target.delegated).toBe(false);
    expect(target.fallbackReason).toContain("claude@work");
    expect(target.fallbackReason).toContain("claude_exhausted");
  });

  it("a locked account is skipped and the result falls back to the default account", () => {
    declareAccounts(WORK);
    health.lock("claude/claude-sonnet-5-5", "quota", NOW + HOUR);
    usage("usage-claude.json", 95);
    health.lock("claude@work/*", "quota", NOW + 2 * HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"], claudeUsagePath: join(stateDir, "usage-claude.json") }));
    expect(target.client).toBe("claude");
    expect(target.account).toBeUndefined();
    expect(target.model).not.toBe("claude-sonnet-5-5");
    expect(target.health).toBe("tight");
    expect(target.allExhausted).toBeUndefined();
    expect(target.fallbackReason).toContain("no_healthy_peer_available");
  });

  it("a tight default account moves to a healthy declared account", () => {
    declareAccounts(WORK);
    usage("usage-claude.json", 95);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"], claudeUsagePath: join(stateDir, "usage-claude.json") }));
    expect(target.account).toBe("work");
    expect(target.fallbackReason).toContain("claude_tight");
  });

  it("an account whose own usage is tight is not chosen", () => {
    declareAccounts(WORK);
    usage("usage-claude.json", 95);
    usage("usage-claude@work.json", 96);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"], claudeUsagePath: join(stateDir, "usage-claude.json") }));
    expect(target.account).toBeUndefined();
    expect(target.health).toBe("tight");
  });

  it("the default account's usage file is never read for a named account", () => {
    declareAccounts(WORK);
    usage("usage-claude.json", 100);
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"], claudeUsagePath: join(stateDir, "usage-claude.json") }));
    expect(target.account).toBe("work");
  });

  it("when the other CLI is exhausted too the account still wins over staying exhausted", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("codex/*", "quota", NOW + 2 * HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude", "codex"] }));
    expect(target.client).toBe("claude");
    expect(target.account).toBe("work");
  });

  it("everything exhausted reports what is exhausted and the earliest reset", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + 3 * HOUR);
    health.lock("claude@work/*", "quota", NOW + HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"] }));
    expect(target.client).toBe("claude");
    expect(target.account).toBeUndefined();
    expect(target.allExhausted).toBe(true);
    expect(target.health).toBe("exhausted");
    expect(target.earliestReset).toBe(NOW + HOUR);
    expect(target.exhausted?.map((e) => `${e.client}${e.account ? `@${e.account}` : ""}`)).toEqual(["claude", "claude@work"]);
    expect(target.fallbackReason).toContain("no_healthy_peer_available");
    expect(target.fallbackReason).toContain(new Date(NOW + HOUR).toISOString());
  });

  it("no accounts declared: the exhausted result keeps today's shape", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"] }));
    expect(target.account).toBeUndefined();
    expect("account" in target).toBe(false);
    expect(target.allExhausted).toBe(true);
    expect(target.fallbackReason).toContain("no_healthy_peer_available(claude_exhausted)");
    expect(target.earliestReset).toBe(NOW + HOUR);
  });

  it("no accounts declared and nothing exhausted: no account fields appear", () => {
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude", "codex"] }));
    expect("account" in target).toBe(false);
    expect("exhausted" in target).toBe(false);
    expect("earliestReset" in target).toBe(false);
  });
});

describe("resolveDelegatedClient fallback order", () => {
  const config = parseCrossHarnessConfig("auto");
  const run = (extra: Record<string, unknown> = {}, role: "advisor" | "implementer" = "advisor") =>
    resolveDelegatedClient("claude", role, { config, configDir, ...extra } as Parameters<typeof resolveDelegatedClient>[2]);

  it("claude exhausted with codex installed goes to codex", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = run({ installedClients: ["claude", "codex"] });
    expect(target.client).toBe("codex");
    expect(target.account).toBeUndefined();
  });

  it("claude exhausted with no other CLI goes to a healthy declared account", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = run({ installedClients: ["claude"] });
    expect(target.client).toBe("claude");
    expect(target.account).toBe("work");
    expect(target.delegated).toBe(false);
    expect(target.reason).toContain("claude@work");
  });

  it("every account exhausted returns the exhausted result with the earliest reset", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + 3 * HOUR);
    health.lock("claude@work/*", "quota", NOW + HOUR);
    const target = run({ installedClients: ["claude"] });
    expect(target.client).toBe("claude");
    expect(target.account).toBeUndefined();
    expect(target.allExhausted).toBe(true);
    expect(target.earliestReset).toBeGreaterThan(0);
    expect(target.exhausted?.map((e) => `${e.client}${e.account ? `@${e.account}` : ""}`)).toEqual(["claude", "claude@work"]);
  });

  it("peers skipped as not installed and peers exhausted say different things", () => {
    const notInstalled = run({ installedClients: ["claude"] }, "implementer");
    expect(notInstalled.client).toBe("claude");
    expect(notInstalled.reason).toContain("not installed");
    expect(notInstalled.reason).not.toContain("quota exhausted");

    health.lock("codex/*", "quota", NOW + HOUR);
    const exhausted = run({ installedClients: ["claude", "codex"] }, "implementer");
    expect(exhausted.client).toBe("claude");
    expect(exhausted.reason).toContain("quota exhausted");
    expect(exhausted.reason).not.toContain("not installed");
  });

  it("a locked source with no peer installed says no peer is installed, not that peers are exhausted", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    for (const role of ["implementer", "advisor"] as const) {
      const target = run({ installedClients: ["claude"] }, role);
      expect(target.client).toBe("claude");
      expect(target.allExhausted).toBe(true);
      expect(target.reason).not.toContain("All cross-harness peers quota exhausted");
      expect(target.reason).toContain("No installed cross-harness peer available");
      expect(target.reason).toContain("all harnesses quota exhausted");
    }
    expect(run({ installedClients: ["claude"] }, "implementer").reason).toContain("recommended codex is not installed");
    expect(run({ installedClients: ["claude"] }, "advisor").reason).not.toContain("is not installed");
  });

  it("a locked source with an exhausted installed peer still says peers are exhausted", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("codex/*", "quota", NOW + 2 * HOUR);
    const target = run({ installedClients: ["claude", "codex"] }, "implementer");
    expect(target.reason).toContain("All cross-harness peers quota exhausted");
    expect(target.reason).not.toContain("not installed");
  });

  it("no accounts declared: results are today's", () => {
    const healthy = run({ installedClients: ["claude", "codex"] }, "implementer");
    expect(healthy).toEqual({ client: "codex", delegated: true, reason: "Jev dynamic cross-harness decision: optimal client for implementer is codex" });
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = run({ installedClients: ["claude"] });
    expect(target.client).toBe("claude");
    expect(target.account).toBeUndefined();
    expect(target.allExhausted).toBe(true);
  });
});

describe("resolveDelegatedClient with cross-harness disabled", () => {
  const config = parseCrossHarnessConfig("disabled");
  const run = (extra: Record<string, unknown> = {}, role: "advisor" | "implementer" = "advisor") =>
    resolveDelegatedClient("claude", role, { config, configDir, installedClients: ["claude", "codex"], ...extra } as Parameters<typeof resolveDelegatedClient>[2]);
  const TODAY = { client: "claude", delegated: false, reason: "Cross-harness disabled: self-delegating within claude" };

  it("a locked source CLI moves to a healthy declared account of the same CLI, never to another CLI", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = run();
    expect(target.client).toBe("claude");
    expect(target.account).toBe("work");
    expect(target.delegated).toBe(false);
    expect(target.allExhausted).toBeUndefined();
    expect(target.reason).toContain("claude@work");
  });

  it("a healthy source CLI stays on the default account", () => {
    declareAccounts(WORK);
    expect(run()).toEqual(TODAY);
  });

  it("every account exhausted keeps today's result", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + 3 * HOUR);
    health.lock("claude@work/*", "quota", NOW + HOUR);
    expect(run()).toEqual(TODAY);
  });

  it("with no accounts declared a locked source keeps today's result", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    expect(run()).toEqual(TODAY);
  });

  it("accounts of another CLI are not used for the source CLI", () => {
    declareAccounts({ codex: { second: { env: { CODEX_HOME: "/srv/codex-second-fixture" } } } });
    health.lock("claude/*", "quota", NOW + HOUR);
    expect(run()).toEqual(TODAY);
  });
});

describe("resolveDelegatedClient mapped mode accounts", () => {
  const run = (mapping: string, extra: Record<string, unknown> = {}) =>
    resolveDelegatedClient("claude", "implementer", { config: parseCrossHarnessConfig(mapping), configDir, installedClients: ["claude", "codex", "kimi"], ...extra } as Parameters<typeof resolveDelegatedClient>[2]);
  const CODEX_SECOND = { codex: { second: { env: { CODEX_HOME: "/srv/codex-second-fixture" } } } };

  it("an account of the recommended CLI is not used when that CLI is not a mapped peer", () => {
    declareAccounts(CODEX_SECOND);
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("kimi/*", "quota", NOW + 2 * HOUR);
    const target = run("claude:kimi");
    expect(target.client).toBe("claude");
    expect(target.account).toBeUndefined();
    expect(target.delegated).toBe(false);
    expect(target.allExhausted).toBe(true);
  });

  it("the source CLI's own account is used when the recommended CLI is not a mapped peer", () => {
    declareAccounts({ ...WORK, ...CODEX_SECOND });
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("kimi/*", "quota", NOW + 2 * HOUR);
    const target = run("claude:kimi");
    expect(target.client).toBe("claude");
    expect(target.account).toBe("work");
    expect(target.delegated).toBe(false);
  });

  it("an account of the recommended CLI is used when that CLI is a mapped peer", () => {
    declareAccounts(CODEX_SECOND);
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("codex/*", "quota", NOW + 2 * HOUR);
    const target = run("claude:codex");
    expect(target.client).toBe("codex");
    expect(target.account).toBe("second");
    expect(target.delegated).toBe(true);
  });
});

describe("resolveTierTarget on an explicit account", () => {
  it("the model chosen for the primary CLI skips the models locked on that account", () => {
    declareAccounts(WORK);
    health.lock("claude@work/claude-sonnet-5-5", "quota", NOW + HOUR);
    const onDefault = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"] }));
    expect(onDefault.model).toBe("claude-sonnet-5-5");
    const onWork = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude"], account: "work" }));
    expect(onWork.account).toBe("work");
    expect(onWork.model).not.toBe("claude-sonnet-5-5");
    expect(onWork.fallbackReason).toContain("same_client_fallback: claude-sonnet-5-5");
  });
});

describe("resolveTierTarget with cross-harness disabled", () => {
  it("still moves to a healthy declared account of the same CLI and never to another CLI", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude", "codex"], crossHarnessMode: "disabled" }));
    expect(target.client).toBe("claude");
    expect(target.account).toBe("work");
    expect(target.health).toBe("healthy");
    expect(target.delegated).toBe(false);
  });

  it("reads the disabled mode from routing.json too", () => {
    writeFileSync(join(configDir, "routing.json"), JSON.stringify({ pins: {}, overrides: {}, crossHarness: { mode: "disabled" }, accounts: WORK }));
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude", "codex"] }));
    expect(target.client).toBe("claude");
    expect(target.account).toBe("work");
  });

  it("with no accounts declared the exhausted result is unchanged", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    const target = resolveTierTarget("claude", "implementer", opts({ installedClients: ["claude", "codex"], crossHarnessMode: "disabled" }));
    expect(target.client).toBe("claude");
    expect("account" in target).toBe(false);
    expect(target.allExhausted).toBe(true);
    expect(target.health).toBe("exhausted");
    expect("exhausted" in target).toBe(false);
    expect("earliestReset" in target).toBe(false);
    expect(target.fallbackReason ?? "").not.toContain("no_healthy_peer_available");
  });
});

describe("availableDelegationClients honors installed clients", () => {
  it("drops peers that are not installed and keeps today's behaviour when unknown", () => {
    const config = parseCrossHarnessConfig("auto");
    const all = availableDelegationClients("claude", config, "implementer");
    expect(all).toContain("codex");
    expect(all).toContain("kimi");
    expect(availableDelegationClients("claude", config, "implementer", { installedClients: ["claude", "codex"] })).toEqual(["codex"]);
    expect(availableDelegationClients("claude", config, "implementer", { installedClients: [] })).toEqual(all);
    setInstalledClientsScanner(() => ["claude", "kimi"]);
    expect(availableDelegationClients("claude", config, "implementer")).toEqual(["kimi"]);
  });
});

describe("planner carries the chosen account", () => {
  const triage: TriageDecision = { complexity: "moderate", confidence: 0.9, needsResearch: false, effort: "high", recommendedPipeline: "triad", latencyMs: 1, rawAnswers: {} };

  it("a stage resolved onto a declared account carries its name; without accounts no field is added", () => {
    setInstalledClientsScanner(() => ["claude"]);
    health.lock("claude/*", "quota", NOW + HOUR);
    const base = { configDir, stateDir, crossHarness: parseCrossHarnessConfig("auto") };
    const without = planExecution("t", "claude", triage, base);
    expect(without.stages.every((stage) => !("account" in stage))).toBe(true);
    declareAccounts(WORK);
    const withAccount = planExecution("t", "claude", triage, base);
    expect(withAccount.stages.find((stage) => stage.role === "advisor")?.account).toBe("work");
  });
});

describe("resolvePeerStage and the default Codex usage observation", () => {
  const REPO_DIR = resolve(import.meta.dir, "..");
  const CODEX_SECOND = { codex: { second: { env: { CODEX_HOME: "/srv/codex-second-fixture" } } } };
  const SCRIPT = [
    `import { setInstalledClientsScanner } from ${JSON.stringify(join(REPO_DIR, "src/config/quota-health.ts"))};`,
    `import { resolvePeerStage } from ${JSON.stringify(join(REPO_DIR, "src/herdr/peer.ts"))};`,
    "setInstalledClientsScanner(() => JSON.parse(process.argv[3]));",
    "try {",
    "  const peer = await resolvePeerStage(JSON.parse(process.argv[2]));",
    "  console.log(JSON.stringify({ client: peer.client, account: peer.stage.account ?? null }));",
    "} catch (error) {",
    "  console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));",
    "}",
  ].join("\n");

  function peerWithExhaustedDefaultUsage(input: Record<string, unknown>, installed: string[]): { client?: string; account?: string | null; error?: string } {
    const home = mkdtempSync(join(tmpdir(), "jev-accr-home-"));
    const scripts = mkdtempSync(join(tmpdir(), "jev-accr-script-"));
    try {
      const usageDir = join(home, ".local", "state", "herdr", "plugins", "herdr-agent-usage");
      mkdirSync(usageDir, { recursive: true });
      const now = Math.floor(Date.now() / 1000);
      writeFileSync(join(usageDir, "codex-app-server.json"), JSON.stringify({ account_id: "acct", fetched_at_unix: now, windows: [{ remaining_percent: 0, resets_at: now + 3600 }] }));
      const script = join(scripts, "peer.ts");
      writeFileSync(script, SCRIPT);
      const run = spawnSync(process.execPath, [script, JSON.stringify(input), JSON.stringify(installed)], {
        cwd: REPO_DIR,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          HERDR_JEV_CONFIG_DIR: configDir,
          HERDR_JEV_STATE_DIR: stateDir,
          HERDR_JEV_HEALTH_DIR: stateDir,
          HERDR_JEV_TEST_GUARD: "1",
          AI_HARNESS_TEST_GUARD: "1",
          HERDR_JEV_NO_TELEMETRY: "1",
        },
      });
      return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(scripts, { recursive: true, force: true });
    }
  }

  const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto" };

  it("a peer moved onto a named Codex account is not refused for the default account's usage", () => {
    declareAccounts(CODEX_SECOND);
    expect(peerWithExhaustedDefaultUsage(input, ["codex"])).toEqual({ client: "codex", account: "second" });
  });

  it("an explicit Codex target is still refused when the default account usage is exhausted", () => {
    declareAccounts(CODEX_SECOND);
    const refused = peerWithExhaustedDefaultUsage({ ...input, source: "claude", target: "codex" }, ["codex", "claude"]);
    expect(refused.error).toContain("Codex account quota is exhausted");
  });

  it("without a declared account the exhausted default usage still refuses the peer", () => {
    const refused = peerWithExhaustedDefaultUsage(input, ["codex"]);
    expect(refused.error).toContain("quota exhausted");
  });
});

describe("resolvePeerStage carries the chosen account", () => {
  const input = { source: "claude", role: "advisor" as const, prompt: "Give an opinion", crossHarness: "auto" };

  it("a peer resolved onto a declared account carries its name", async () => {
    setInstalledClientsScanner(() => ["claude"]);
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    const peer = await resolvePeerStage(input);
    expect(peer.client).toBe("claude");
    expect(peer.stage.account).toBe("work");
  });

  it("an explicit target never gets an account from the cascade", async () => {
    setInstalledClientsScanner(() => ["claude", "codex"]);
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    const peer = await resolvePeerStage({ ...input, source: "codex", target: "claude" });
    expect(peer.stage.account).toBeUndefined();
  });

  it("everything exhausted is still refused", async () => {
    setInstalledClientsScanner(() => ["claude"]);
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("claude@work/*", "quota", NOW + HOUR);
    await expect(resolvePeerStage(input)).rejects.toThrow("quota exhausted");
  });

  it("without accounts a healthy peer has no account field and an exhausted source is refused", async () => {
    setInstalledClientsScanner(() => ["claude"]);
    expect("account" in (await resolvePeerStage(input)).stage).toBe(false);
    health.lock("claude/*", "quota", NOW + HOUR);
    await expect(resolvePeerStage(input)).rejects.toThrow("quota exhausted");
  });
});
