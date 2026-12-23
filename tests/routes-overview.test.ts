import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { QuotaHealthSignal, ResolvedTierTarget } from "../src/config/quota-health.js";
import { buildRoutesOverview, renderRoutesText, type RoutesInputs } from "../src/routing/routes-overview.js";

const NOW = 1_794_000_000_000;
const HOUR = 3_600_000;
const REPO_DIR = resolve(import.meta.dir, "..");
const WORK_PATH = "/srv/claude-work-fixture";
const SECRET_EMAIL = "someone@example.invalid";

const healthy: QuotaHealthSignal = { status: "healthy" };

function target(role: string, extra: Partial<ResolvedTierTarget>): ResolvedTierTarget {
  return {
    sourceClient: "claude",
    client: "claude",
    tier: role as ResolvedTierTarget["tier"],
    role: role as ResolvedTierTarget["role"],
    model: "claude-sonnet-5-5",
    effort: "high",
    delegated: false,
    pinned: false,
    health: "healthy",
    ...extra,
  };
}

function inputs(extra: Partial<RoutesInputs> = {}): RoutesInputs {
  return {
    source: "claude",
    now: NOW,
    harnesses: [
      { client: "claude", installed: true },
      { client: "codex", installed: false },
      { client: "kimi", installed: false },
    ],
    accounts: { claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_PATH } } } },
    lockouts: { "claude@work/*": { reason: "quota", at: NOW - HOUR, until: NOW + 2 * HOUR }, "claude/old": { reason: "quota", at: NOW - 5 * HOUR, until: NOW - HOUR } },
    quotaRecords: [{ client: "kimi", model: "k3", exhaustedAt: new Date(NOW).toISOString(), expiresAt: new Date(NOW + HOUR).toISOString() }],
    usage: (client, account) => {
      if (client === "claude" && !account) return { status: "tight", percentUsed: 93, resetAt: NOW + HOUR, reason: `owner ${SECRET_EMAIL}` };
      if (client === "claude" && account === "work") return { status: "healthy", percentUsed: 12 };
      return healthy;
    },
    resolveRole: (role) =>
      role === "advisor"
        ? target(role, { account: "work", fallbackReason: "claude_tight(claude seven_day 93%) -> claude@work/claude-sonnet-5-5 (no other CLI available, same CLI on account work)" })
        : target(role, {}),
    cliModel: (_client, model) => `cli:${model}`,
    ...extra,
  };
}

describe("routes overview", () => {
  test("lists providers with their declared accounts, usage and active locks", () => {
    const overview = buildRoutesOverview(inputs());
    expect(overview.providers.map((p) => `${p.cli}:${p.installed}`)).toEqual(["claude:true", "codex:false", "kimi:false"]);
    const claude = overview.providers[0]!;
    expect(claude.accounts.map((a) => a.name)).toEqual(["default", "work"]);
    expect(claude.accounts[0]!.usage).toEqual({ status: "tight", percentUsed: 93, resetAt: NOW + HOUR });
    expect(claude.accounts[0]!.locks).toEqual([]);
    expect(claude.accounts[1]!.usage).toEqual({ status: "healthy", percentUsed: 12 });
    expect(claude.accounts[1]!.locks).toEqual([{ key: "claude@work/*", reason: "quota", until: NOW + 2 * HOUR }]);
    expect(overview.providers[2]!.accounts[0]!.locks).toEqual([{ key: "kimi/k3", reason: "quota", until: NOW + HOUR }]);
  });

  test("the role table shows the actual target and the fallback reason only when it is not the first choice", () => {
    const overview = buildRoutesOverview(inputs());
    expect(overview.roles.map((r) => r.role)).toEqual(["advisor", "implementer", "reviewer", "researcher"]);
    const advisor = overview.roles[0]!;
    expect(advisor).toMatchObject({ cli: "claude", account: "work", model: "claude-sonnet-5-5", cliModel: "cli:claude-sonnet-5-5", effort: "high" });
    expect(advisor.fallbackReason).toContain("claude@work");
    expect(overview.roles[1]!.account).toBe("default");
    expect(overview.roles[1]!.fallbackReason).toBeUndefined();
  });

  test("text output names the account, the locks and the fallback, without paths, env values or reasons from usage readers", () => {
    const text = renderRoutesText(buildRoutesOverview(inputs()), { color: false });
    expect(text).toContain("Providers");
    expect(text).toContain("Roles");
    expect(text).toMatch(/claude\s+work\s+yes/);
    expect(text).toContain("claude@work/*");
    expect(text).toMatch(/advisor\s+claude\s+work\s+claude-sonnet-5-5/);
    expect(text).toContain("fallback: claude_tight");
    expect(text).toContain("93%");
    expect(text).not.toContain(WORK_PATH);
    expect(text).not.toContain("CLAUDE_CONFIG_DIR");
    expect(text).not.toContain(SECRET_EMAIL);
    expect(text).not.toContain("\x1b[");
  });

  test("json carries the same data", () => {
    const overview = buildRoutesOverview(inputs());
    const parsed = JSON.parse(JSON.stringify(overview));
    expect(parsed.providers[0].accounts.map((a: { name: string }) => a.name)).toEqual(["default", "work"]);
    expect(parsed.roles[0]).toMatchObject({ role: "advisor", cli: "claude", account: "work" });
    expect(parsed.roles[0].fallbackReason).toContain("claude@work");
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain(WORK_PATH);
    expect(serialized).not.toContain(SECRET_EMAIL);
    expect(serialized).not.toContain("CLAUDE_CONFIG_DIR");
  });

  test("with no accounts declared only default appears and no account is shown for roles beyond default", () => {
    const overview = buildRoutesOverview(inputs({ accounts: undefined, lockouts: {}, quotaRecords: [], resolveRole: (role) => target(role, {}) }));
    expect(overview.providers.every((p) => p.accounts.map((a) => a.name).join() === "default")).toBe(true);
    expect(overview.roles.every((r) => r.account === "default" && r.fallbackReason === undefined)).toBe(true);
  });

  test("color is used only when asked for", () => {
    const text = renderRoutesText(buildRoutesOverview(inputs()), { color: true });
    expect(text).toContain("\x1b[");
  });

  test("exhausted roles show the earliest reset", () => {
    const overview = buildRoutesOverview(inputs({ resolveRole: (role) => target(role, { health: "exhausted", allExhausted: true, earliestReset: NOW + HOUR, fallbackReason: "no_healthy_peer_available(claude_exhausted)" }) }));
    expect(overview.roles[0]).toMatchObject({ health: "exhausted", earliestReset: NOW + HOUR });
    expect(renderRoutesText(overview, { color: false })).toContain("exhausted until 2026-");
  });
});

describe("herdr-jev routes", () => {
  function run(args: string[]) {
    const root = mkdtempSync(join(tmpdir(), "jev-routes-"));
    const bin = join(root, "bin");
    const config = join(root, "config");
    const state = join(root, "state");
    for (const dir of [bin, config, state]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho claude 1.0\n");
    chmodSync(join(bin, "claude"), 0o755);
    writeFileSync(join(config, "routing.json"), JSON.stringify({ accounts: { claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_PATH } } } } }));
    const result = spawnSync(process.execPath, ["run", "src/cli.ts", "routes", ...args], {
      cwd: REPO_DIR,
      encoding: "utf8",
      env: { PATH: bin, HOME: join(root, "home"), HERDR_JEV_CONFIG_DIR: config, HERDR_JEV_STATE_DIR: state, HERDR_JEV_TEST_GUARD: "1", AI_HARNESS_TEST_GUARD: "1", NO_COLOR: "1" },
    });
    rmSync(root, { recursive: true, force: true });
    return result;
  }

  test("prints both tables with the declared account and nothing private", () => {
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Providers");
    expect(result.stdout).toMatch(/claude\s+work/);
    expect(result.stdout).toMatch(/advisor\s+claude/);
    expect(result.stdout).not.toContain(WORK_PATH);
    expect(result.stdout).not.toContain("\x1b[");
  });

  test("--json prints the same structure", () => {
    const result = run(["--json"]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.providers.find((p: { cli: string }) => p.cli === "claude").accounts.map((a: { name: string }) => a.name)).toEqual(["default", "work"]);
    expect(parsed.roles.map((r: { role: string }) => r.role)).toEqual(["advisor", "implementer", "reviewer", "researcher"]);
    expect(result.stdout).not.toContain(WORK_PATH);
  });
});
