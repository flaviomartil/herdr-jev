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

describe("resolvePeerStage and an explicit model", () => {
  const REPO_DIR = resolve(import.meta.dir, "..");
  const CODEX_SECOND = { codex: { second: { env: { CODEX_HOME: "/srv/codex-second-fixture" } } } };
  const BOTH = { ...WORK, ...CODEX_SECOND };
  const SCRIPT = [
    `import { setInstalledClientsScanner } from ${JSON.stringify(join(REPO_DIR, "src/config/quota-health.ts"))};`,
    `import { resolvePeerStage } from ${JSON.stringify(join(REPO_DIR, "src/herdr/peer.ts"))};`,
    "setInstalledClientsScanner(() => JSON.parse(process.argv[3]));",
    "try {",
    "  const peer = await resolvePeerStage(JSON.parse(process.argv[2]));",
    "  console.log(JSON.stringify({ client: peer.client, stageClient: peer.stage.client, model: peer.stage.model, account: peer.stage.account ?? null }));",
    "} catch (error) {",
    "  console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));",
    "}",
  ].join("\n");

  type Result = { client?: string; stageClient?: string; model?: string; account?: string | null; error?: string };

  function peerInChild(input: Record<string, unknown>, installed: string[], options: { exhaustedCodexUsage?: boolean; env?: Record<string, string> } = {}): Result {
    const home = mkdtempSync(join(tmpdir(), "jev-model-home-"));
    const scripts = mkdtempSync(join(tmpdir(), "jev-model-script-"));
    try {
      if (options.exhaustedCodexUsage) {
        const usageDir = join(home, ".local", "state", "herdr", "plugins", "herdr-agent-usage");
        mkdirSync(usageDir, { recursive: true });
        const now = Math.floor(Date.now() / 1000);
        writeFileSync(join(usageDir, "codex-app-server.json"), JSON.stringify({ account_id: "acct", fetched_at_unix: now, windows: [{ remaining_percent: 0, resets_at: now + 3600 }] }));
      }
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
          ...options.env,
        },
      });
      return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(scripts, { recursive: true, force: true });
    }
  }

  const reviewer = { source: "claude", role: "reviewer", prompt: "Review the change", crossHarness: "auto" };
  const both = ["claude", "codex"];

  it("a Claude model from a Claude source stays on Claude although the cascade picks Codex", () => {
    expect(peerInChild(reviewer, both).client).toBe("codex");
    const peer = peerInChild({ ...reviewer, model: "claude-opus-5-6", effort: "high" }, both);
    expect(peer).toEqual({ client: "claude", stageClient: "claude", model: "claude-opus-5-6", account: null });
  });

  it("a Codex model from a Claude source runs on Codex although the cascade stays on Claude", () => {
    const advisor = { ...reviewer, role: "advisor" };
    expect(peerInChild(advisor, both).client).toBe("claude");
    expect(peerInChild({ ...advisor, model: "gpt-6.2-sol" }, both)).toEqual({ client: "codex", stageClient: "codex", model: "gpt-6.2-sol", account: null });
  });

  it("a Codex model from a Codex source stays on Codex although the cascade picks Claude", () => {
    const input = { ...reviewer, source: "codex" };
    expect(peerInChild(input, both).client).toBe("claude");
    expect(peerInChild({ ...input, model: "gpt-6.2-sol" }, both)).toMatchObject({ client: "codex", model: "gpt-6.2-sol" });
  });

  it("a model family unknown to the catalog is placed by its family", () => {
    expect(peerInChild({ ...reviewer, model: "claude-opus-9-9" }, both).client).toBe("claude");
    expect(peerInChild({ ...reviewer, source: "codex", model: "claude-opus-9-9" }, both).client).toBe("claude");
    expect(peerInChild({ ...reviewer, role: "advisor", model: "gpt-9-nova" }, both).client).toBe("codex");
  });

  it("a model alias is placed on the CLI that defines it", () => {
    expect(peerInChild({ ...reviewer, model: "opus" }, both).client).toBe("claude");
    expect(peerInChild({ ...reviewer, role: "advisor", model: "luna" }, both).client).toBe("codex");
  });

  it("another CLI is subject to the same permission check as an explicit target", () => {
    const advisor = { ...reviewer, role: "advisor", model: "gpt-6.2-sol" };
    const refusal = "Peer target codex is disallowed by cross-harness configuration for claude";
    expect(peerInChild({ ...advisor, crossHarness: "disabled" }, both).error ?? "").toContain(refusal);
    expect(peerInChild({ ...advisor, crossHarness: "claude:antigravity" }, both).error ?? "").toContain(refusal);
    expect(peerInChild({ ...advisor, crossHarness: "claude:codex" }, both).client).toBe("codex");
  });

  it("a model of the source CLI needs no peer permission", () => {
    const input = { ...reviewer, model: "claude-opus-5-6" };
    expect(peerInChild({ ...input, crossHarness: "disabled" }, both).client).toBe("claude");
    expect(peerInChild({ ...input, crossHarness: "claude:antigravity" }, both).client).toBe("claude");
  });

  it("a source alias keeps its own label and needs no peer permission for its base CLI's models", () => {
    const env = { HERDR_JEV_ALLOW_ALIASES: "1", HERDR_JEV_ALIAS_STUDIO: "claude" };
    const input = { ...reviewer, source: "studio", crossHarness: "claude:kimi", model: "claude-opus-5-6" };
    const peer = peerInChild(input, ["claude", "kimi"], { env });
    expect(peer.error).toBeUndefined();
    expect(peer.client).toBe("studio");
    expect(peerInChild({ ...input, model: undefined }, ["claude", "kimi"], { env }).client).toBe("kimi");
  });

  it("a model the repo cannot place keeps the cascade's choice", () => {
    expect(peerInChild({ ...reviewer, model: "exact-agy-model" }, both)).toMatchObject({ client: "codex", model: "exact-agy-model" });
    expect(peerInChild({ ...reviewer, model: "gpt-oss-120b" }, both)).toMatchObject({ client: "codex", model: "gpt-oss-120b" });
  });

  it("a model owned by the cascade's own pick leaves the cascade alone", () => {
    const input = { source: "codex", role: "reviewer", prompt: "Review the change", crossHarness: "auto", model: "gemini-4-neon" };
    expect(peerInChild(input, ["codex", "antigravity"]).client).toBe("antigravity");
  });

  it("with no model nothing changes", () => {
    expect(peerInChild(reviewer, both).client).toBe("codex");
    expect(peerInChild({ ...reviewer, model: "  " }, both).client).toBe("codex");
  });

  it("a Claude model forced onto an exhausted Claude moves to Claude's own declared account", () => {
    declareAccounts(BOTH);
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("codex/*", "quota", NOW + HOUR);
    const input = { ...reviewer, role: "implementer" };
    expect(peerInChild(input, both)).toMatchObject({ client: "codex", account: "second" });
    expect(peerInChild({ ...input, model: "claude-opus-5-6" }, both)).toEqual({ client: "claude", stageClient: "claude", model: "claude-opus-5-6", account: "work" });
  });

  it("a Claude model forced onto an exhausted Claude never takes an account of another CLI", () => {
    declareAccounts(CODEX_SECOND);
    health.lock("claude/*", "quota", NOW + HOUR);
    health.lock("codex/*", "quota", NOW + HOUR);
    const input = { ...reviewer, role: "implementer" };
    expect(peerInChild(input, both)).toMatchObject({ client: "codex", account: "second" });
    const forced = peerInChild({ ...input, model: "claude-opus-5-6" }, both);
    expect(forced.error ?? "").toContain("quota exhausted");
    expect(forced.error ?? "").toContain("claude-opus-5-6");
    expect(forced.client).toBeUndefined();
  });

  it("a healthy declared account is not used when the forced CLI is healthy", () => {
    declareAccounts(BOTH);
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-6" }, both)).toMatchObject({ client: "claude", account: null });
  });

  it("a Codex model keeps the declared Codex account the cascade chose", () => {
    declareAccounts(CODEX_SECOND);
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto", model: "gpt-6.2-sol" };
    expect(peerInChild(input, ["codex"], { exhaustedCodexUsage: true })).toMatchObject({ client: "codex", account: "second", model: "gpt-6.2-sol" });
  });

  it("a Codex model forced back onto an exhausted Codex uses Codex's declared account, not a peer", () => {
    declareAccounts(CODEX_SECOND);
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto" };
    expect(peerInChild(input, both, { exhaustedCodexUsage: true }).client).toBe("claude");
    expect(peerInChild({ ...input, model: "gpt-6.2-sol" }, both, { exhaustedCodexUsage: true })).toMatchObject({ client: "codex", account: "second", model: "gpt-6.2-sol" });
  });

  it("a Codex model forced back onto an exhausted Codex with no declared account is refused", () => {
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto", model: "gpt-6.2-sol" };
    const refused = peerInChild(input, both, { exhaustedCodexUsage: true });
    expect(refused.error ?? "").toContain("exhausted");
    expect(refused.client).toBeUndefined();
  });

  it("an explicit Codex peer for a Codex model is refused when the default usage is exhausted", () => {
    const input = { source: "claude", role: "advisor", prompt: "Give an opinion", crossHarness: "auto", model: "gpt-6.2-sol" };
    expect(peerInChild(input, both, { exhaustedCodexUsage: true }).error ?? "").toContain("exhausted");
  });

  function discover(ids: Record<string, string[]>): void {
    const discovered = Object.fromEntries(Object.entries(ids).map(([client, list]) => [client, { ids: list }]));
    writeFileSync(join(configDir, "models.local.json"), JSON.stringify({ schemaVersion: 1, updatedAt: "2026-12-23T00:00:00.000Z", clients: {}, discovered }));
  }

  const everyone = ["claude", "codex", "antigravity"];

  it("a model the cascade's CLI can run keeps the cascade's pick, shared ids included", () => {
    expect(peerInChild(reviewer, everyone).client).toBe("antigravity");
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-5" }, everyone)).toEqual({ client: "antigravity", stageClient: "antigravity", model: "claude-opus-5-5", account: null });
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-5", effort: "high" }, everyone).client).toBe("antigravity");
  });

  it("a model the cascade's CLI can run keeps a pinned route", () => {
    writeFileSync(join(configDir, "routing.json"), JSON.stringify({ pins: { "claude.reviewer": { client: "antigravity", model: "claude-opus-5-5" } }, overrides: {} }));
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-5" }, everyone)).toMatchObject({ client: "antigravity", model: "claude-opus-5-5" });
  });

  it("a model the cascade's CLI can run still runs there when the source is exhausted", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-5" }, everyone)).toMatchObject({ client: "antigravity", model: "claude-opus-5-5" });
  });

  it("a gpt-oss id discovered on antigravity does not make gpt ids antigravity models", () => {
    discover({ antigravity: ["gpt-oss-120b-medium"] });
    const input = { ...reviewer, model: "gpt-6.3-sol" };
    expect(peerInChild({ ...input, source: "antigravity", role: "advisor" }, everyone)).toMatchObject({ client: "codex", model: "gpt-6.3-sol" });
    expect(peerInChild(input, everyone)).toMatchObject({ client: "codex", model: "gpt-6.3-sol" });
    expect(peerInChild({ ...input, role: "advisor" }, everyone)).toMatchObject({ client: "codex", model: "gpt-6.3-sol" });
  });

  it("an id only antigravity discovered is still a Claude model for a Claude source", () => {
    discover({ antigravity: ["claude-sonnet-4-6"] });
    const input = { ...reviewer, model: "claude-sonnet-4-6" };
    expect(peerInChild({ ...input, crossHarness: "disabled" }, everyone)).toMatchObject({ client: "claude", model: "claude-sonnet-4-6" });
    expect(peerInChild({ ...input, role: "advisor" }, everyone)).toMatchObject({ client: "claude", model: "claude-sonnet-4-6" });
    expect(peerInChild(input, both)).toMatchObject({ client: "claude", model: "claude-sonnet-4-6" });
  });

  it("a Codex model from a Claude source runs on Codex's declared account when its default is exhausted", () => {
    declareAccounts(CODEX_SECOND);
    const input = { source: "claude", role: "advisor", prompt: "Give an opinion", crossHarness: "auto", model: "gpt-6.2-sol" };
    expect(peerInChild(input, both, { exhaustedCodexUsage: true })).toEqual({ client: "codex", stageClient: "codex", model: "gpt-6.2-sol", account: "second" });
  });

  it("a Codex model whose default account is exhausted and that has no declared account is refused", () => {
    const input = { source: "claude", role: "advisor", prompt: "Give an opinion", crossHarness: "auto", model: "gpt-6.2-sol" };
    const refused = peerInChild(input, both, { exhaustedCodexUsage: true });
    expect(refused.error ?? "").toContain("quota exhausted");
    expect(refused.error ?? "").toContain("gpt-6.2-sol");
    expect(refused.error ?? "").not.toContain("\n");
  });

  it("a Kiro source stays on Kiro in disabled mode and is placed by the catalog when the cascade's CLI cannot run the id", () => {
    const input = { source: "kiro", role: "implementer", prompt: "Implement the change", crossHarness: "disabled", model: "claude-sonnet-4.5" };
    expect(peerInChild(input, ["kiro", "claude", "codex"])).toMatchObject({ client: "kiro", model: "claude-sonnet-4.5" });
    expect(peerInChild({ ...input, crossHarness: "auto" }, ["kiro", "claude", "codex"])).toMatchObject({ client: "claude", model: "claude-sonnet-4.5" });
    expect(peerInChild({ ...input, crossHarness: "auto", role: "advisor" }, ["kiro", "claude", "codex"]).error).toBeUndefined();
  });

  it("a Kiro or Cursor source does not pull the stage onto itself when the cascade's CLI can run the id", () => {
    for (const source of ["kiro", "cursor"]) {
      const input = { source, role: "advisor", prompt: "Give an opinion", crossHarness: "auto", model: "claude-sonnet-4.5" };
      const installed = [source, "claude", "codex"];
      expect(peerInChild({ ...input, model: undefined }, installed).client).toBe("claude");
      expect(peerInChild(input, installed)).toMatchObject({ client: "claude", stageClient: "claude", model: "claude-sonnet-4.5" });
    }
  });

  it("a Kiro or Cursor source stays on itself in disabled mode, where the cascade's pick is the source", () => {
    for (const source of ["kiro", "cursor"]) {
      const input = { source, role: "advisor", prompt: "Give an opinion", crossHarness: "disabled", model: "claude-sonnet-4.5" };
      const peer = peerInChild(input, [source, "claude", "codex"]);
      expect(peer.error).toBeUndefined();
      expect(peer).toMatchObject({ client: source, stageClient: source, model: "claude-sonnet-4.5" });
    }
  });

  it("a model only a CLI that is not installed can run is refused before launch", () => {
    const input = { ...reviewer, model: "gemini-4-neon" };
    const refused = peerInChild(input, both);
    expect(refused.client).toBeUndefined();
    expect(refused.error).toBe("Model gemini-4-neon needs antigravity, which is not installed");
    expect(peerInChild(input, everyone)).toMatchObject({ client: "antigravity", model: "gemini-4-neon" });
    expect(peerInChild({ ...input, role: "advisor" }, everyone)).toMatchObject({ client: "antigravity", model: "gemini-4-neon" });
  });

  it("an installed set that cannot be read is not treated as missing the CLI", () => {
    expect(peerInChild({ ...reviewer, role: "advisor", model: "gemini-4-neon" }, [])).toMatchObject({ client: "antigravity", model: "gemini-4-neon" });
  });

  it("several installed CLIs can run the model: the one named after its family wins", () => {
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto", model: "claude-opus-5-6" };
    expect(peerInChild(input, ["codex", "claude"])).toMatchObject({ client: "claude", model: "claude-opus-5-6" });
    expect(peerInChild(input, ["codex", "claude", "antigravity"])).toMatchObject({ client: "claude", model: "claude-opus-5-6" });
  });

  it("a Codex cascade never keeps a Claude id: it moves to Claude whether Antigravity is installed or not", () => {
    discover({ antigravity: ["claude-opus-4-6-thinking"] });
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto" };
    for (const model of ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "opus"]) {
      expect(peerInChild({ ...input, model }, ["codex"]).client).toBeUndefined();
      expect(peerInChild({ ...input, model }, ["codex", "claude"])).toMatchObject({ client: "claude", model });
      expect(peerInChild({ ...input, model }, everyone)).toMatchObject({ client: "claude", model });
    }
  });

  it("an id the cascade cannot run and no step could place is refused before launch, naming what can run it", () => {
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto", model: "claude-opus-5-6" };
    const refused = peerInChild(input, ["codex"]);
    expect(refused.client).toBeUndefined();
    expect(refused.error).toBe("Model claude-opus-5-6 cannot run on codex; CLIs that can run it: claude (not installed), antigravity (not installed)");
    expect(refused.error).not.toContain("\n");
  });

  it("an id several installed CLIs can run with none singled out by its family is refused", () => {
    const input = { source: "claude", role: "implementer", prompt: "Implement the change", crossHarness: "auto", model: "fast" };
    const refused = peerInChild(input, ["claude", "codex", "kimi", "opencode"]);
    expect(refused.client).toBeUndefined();
    expect(refused.error).toBe("Model fast cannot run on codex; CLIs that can run it: opencode, kimi");
    expect(peerInChild(input, ["claude", "codex", "kimi"])).toMatchObject({ client: "kimi", model: "fast" });
  });

  const HOST_IDS = ["bynara/gpt-6.2-sol", "amazon-bedrock/openai.gpt-6.2-sol", "bynara/claude-opus-5-6", "amazon-bedrock/us.anthropic.claude-opus-5-6"];
  const withHost = [...everyone, "opencode"];

  it("a Codex id the multi-vendor host only lists behind a provider runs on Codex, not refused as a tie", () => {
    discover({ opencode: HOST_IDS });
    expect(peerInChild(reviewer, withHost).client).toBe("antigravity");
    const peer = peerInChild({ ...reviewer, model: "gpt-6.2-sol" }, withHost);
    expect(peer.error).toBeUndefined();
    expect(peer).toEqual({ client: "codex", stageClient: "codex", model: "gpt-6.2-sol", account: null });
  });

  it("a Codex family id is not tied with a host that lists a bare id of the same family", () => {
    discover({ opencode: ["gpt-6.1-sol"] });
    const peer = peerInChild({ ...reviewer, model: "gpt-9-nova" }, withHost);
    expect(peer.error).toBeUndefined();
    expect(peer).toMatchObject({ client: "codex", model: "gpt-9-nova" });
  });

  it("a Claude family id from a Codex source runs on Claude with Antigravity and the host installed", () => {
    discover({ opencode: HOST_IDS });
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto" };
    for (const model of ["claude-opus-5-6", "claude-opus-5-5", "opus"]) {
      expect(peerInChild({ ...input, model }, ["codex", "claude", "antigravity", "opencode"])).toMatchObject({ client: "claude", model });
    }
  });

  it("an id only wrapped by the host's providers is refused without naming the host", () => {
    discover({ opencode: HOST_IDS });
    const input = { source: "codex", role: "implementer", prompt: "Implement the change", crossHarness: "auto", model: "claude-opus-5-6" };
    const refused = peerInChild(input, ["codex"]);
    expect(refused.client).toBeUndefined();
    expect(refused.error).toBe("Model claude-opus-5-6 cannot run on codex; CLIs that can run it: claude (not installed), antigravity (not installed)");
  });

  it("a host source does not pull an id its providers only wrap when the cascade's CLI can run it", () => {
    discover({ opencode: HOST_IDS });
    const input = { source: "opencode", role: "reviewer", prompt: "Review the change", crossHarness: "auto" };
    const installed = ["opencode", "claude", "codex"];
    expect(peerInChild(input, installed).client).toBe("claude");
    expect(peerInChild({ ...input, model: "claude-opus-5-6" }, installed)).toMatchObject({ client: "claude", stageClient: "claude", model: "claude-opus-5-6" });
  });

  it("an id no single-vendor CLI can run is placed on the host that lists it behind a provider", () => {
    discover({ opencode: ["opencode-go/glm-5.3-flash"] });
    expect(peerInChild(reviewer, [...both, "opencode"]).client).toBe("codex");
    expect(peerInChild({ ...reviewer, model: "glm-5.3-flash" }, [...both, "opencode"])).toMatchObject({ client: "opencode", stageClient: "opencode", model: "glm-5.3-flash" });
    const refused = peerInChild({ ...reviewer, model: "glm-5.3-flash" }, both);
    expect(refused.client).toBeUndefined();
    expect(refused.error).toBe("Model glm-5.3-flash needs opencode, which is not installed");
  });

  it("a host source keeps an id no single-vendor CLI can run although the cascade picks another CLI", () => {
    discover({ opencode: ["opencode-go/glm-5.3-flash"] });
    const input = { source: "opencode", role: "reviewer", prompt: "Review the change", crossHarness: "auto", model: "glm-5.3-flash" };
    expect(peerInChild(input, ["opencode", "claude", "codex"])).toMatchObject({ client: "opencode", stageClient: "opencode", model: "glm-5.3-flash" });
  });

  it("a host source keeps an id it lists as typed although the cascade picks another CLI", () => {
    discover({ opencode: HOST_IDS });
    const input = { source: "opencode", role: "reviewer", prompt: "Review the change", crossHarness: "auto" };
    const installed = ["opencode", "claude", "codex"];
    expect(peerInChild(input, installed).client).not.toBe("opencode");
    expect(peerInChild({ ...input, model: "bynara/gpt-6.2-sol" }, installed)).toMatchObject({ client: "opencode", model: "bynara/gpt-6.2-sol" });
    expect(peerInChild({ ...input, model: "opencode-go/gpt-6-luna" }, installed)).toMatchObject({ client: "opencode", model: "opencode-go/gpt-6-luna" });
  });

  it("an antigravity source does not pull a Claude family id onto itself when the cascade's CLI is Claude", () => {
    const input = { source: "antigravity", role: "advisor", prompt: "Give an opinion", crossHarness: "auto", model: "claude-opus-5-6" };
    expect(peerInChild(input, everyone)).toMatchObject({ client: "claude", stageClient: "claude", model: "claude-opus-5-6" });
    expect(peerInChild({ ...input, model: undefined }, everyone).client).toBe("claude");
  });

  it("an antigravity source still takes an id it lists exactly when the cascade's CLI cannot run it", () => {
    const input = { source: "antigravity", role: "implementer", prompt: "Implement the change", crossHarness: "auto", model: "claude-opus-5-5" };
    expect(peerInChild(input, everyone)).toMatchObject({ client: "antigravity", model: "claude-opus-5-5" });
    expect(peerInChild({ ...input, role: "advisor" }, everyone)).toMatchObject({ client: "claude", model: "claude-opus-5-5" });
  });

  it("a mapped route that names only an alias of the CLI still permits the CLI's model", () => {
    const env = { HERDR_JEV_ALLOW_ALIASES: "1", HERDR_JEV_ALIAS_MY_CODEX: "codex" };
    const input = { ...reviewer, role: "advisor", crossHarness: "claude:my-codex", model: "gpt-6.2-sol" };
    expect(peerInChild(input, both, { env })).toMatchObject({ client: "my-codex", stageClient: "my-codex", model: "gpt-6.2-sol" });
  });

  it("a mapped route that names neither the CLI nor an alias of it still refuses the CLI's model", () => {
    const env = { HERDR_JEV_ALLOW_ALIASES: "1", HERDR_JEV_ALIAS_MY_CODEX: "codex" };
    const input = { ...reviewer, role: "advisor", crossHarness: "claude:kimi", model: "gpt-6.2-sol" };
    expect(peerInChild(input, both, { env }).error ?? "").toContain("Peer target codex is disallowed by cross-harness configuration for claude");
  });

  it("an exact listing outranks a family match: the cascade's CLI is kept only when it lists the id", () => {
    expect(peerInChild(reviewer, everyone).client).toBe("antigravity");
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-6" }, everyone)).toMatchObject({ client: "claude", stageClient: "claude", model: "claude-opus-5-6" });
    discover({ antigravity: ["claude-opus-5-6"] });
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-6" }, everyone)).toMatchObject({ client: "antigravity", model: "claude-opus-5-6" });
  });

  it("an id the source lists exactly through a user override still goes to the source, not the cascade's family match", () => {
    writeFileSync(join(configDir, "routing.json"), JSON.stringify({ pins: {}, overrides: { "claude.reviewer": "claude-opus-5-6" } }));
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-6" }, everyone)).toMatchObject({ client: "claude", model: "claude-opus-5-6" });
  });

  it("an exhausted source with no declared account hands a family-matched id back to the cascade's CLI without a refusal", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    const peer = peerInChild({ ...reviewer, model: "claude-opus-5-6" }, everyone);
    expect(peer.error).toBeUndefined();
    expect(peer).toMatchObject({ client: "antigravity", model: "claude-opus-5-6" });
  });

  it("an exhausted source with a healthy declared account still uses that account ahead of the cascade", () => {
    declareAccounts(WORK);
    health.lock("claude/*", "quota", NOW + HOUR);
    expect(peerInChild({ ...reviewer, model: "claude-opus-5-6" }, everyone)).toEqual({ client: "claude", stageClient: "claude", model: "claude-opus-5-6", account: "work" });
  });

  it("an exhausted source moves the id to the one other installed CLI that can run it", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    const input = { ...reviewer, role: "implementer", model: "claude-opus-5-6" };
    expect(peerInChild(input, everyone)).toMatchObject({ client: "antigravity", model: "claude-opus-5-6", account: null });
  });

  it("the quota refusal only fires when no later step can place the model", () => {
    health.lock("claude/*", "quota", NOW + HOUR);
    const input = { ...reviewer, role: "implementer", model: "claude-opus-5-6" };
    expect(peerInChild(input, both).error).toBe("Model claude-opus-5-6 must run on claude, which is quota exhausted for role implementer");
    expect(peerInChild({ ...input, model: "gpt-6.2-sol", source: "claude", role: "advisor" }, both).error).toBeUndefined();
    expect(peerInChild({ ...input, model: "exact-agy-model" }, both).error).toBeUndefined();
  });

  it("a cascade CLI whose fit is unknown keeps its place for an id the source cannot run", () => {
    writeFileSync(join(configDir, "routing.json"), JSON.stringify({ pins: { "claude.reviewer": { client: "cursor", model: "cursor-fast" } }, overrides: {} }));
    expect(peerInChild({ ...reviewer, model: "gpt-5" }, [...everyone, "cursor"])).toMatchObject({ client: "cursor", model: "gpt-5" });
  });
});
