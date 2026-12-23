import { afterEach, beforeEach, describe, expect, it, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isModelExhausted, resolveActiveModel } from "../src/config/catalog.js";
import { clientTierHealthDetail, isHealthLocked } from "../src/config/quota-health.js";
import { main as healthMain } from "../src/failover/cli.js";
import { observeFailure, recordAttemptOutcome } from "../src/failover/failover.js";
import { Health } from "../src/failover/health.js";
import { runWorkerDetailed } from "../src/panes/worker-run.js";
import { makeFakes } from "./panes/fakes.js";

const NOW = 1_794_000_000_000;
const HOUR = 3_600_000;

let healthDir: string;
let health: Health;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  healthDir = mkdtempSync(join(tmpdir(), "jev-acct-health-"));
  health = new Health({ env: { HERDR_JEV_HEALTH_DIR: healthDir }, now: () => NOW });
  setEnv("HERDR_JEV_HEALTH_DIR", healthDir);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  rmSync(healthDir, { recursive: true, force: true });
});

describe("locks are per account", () => {
  it("a lock on claude@work/sonnet leaves the default account free and the reverse", () => {
    health.lock("claude@work/claude-sonnet-5-5", "quota", NOW + HOUR);
    expect(health.lockoutFor("claude", "claude-sonnet-5-5")).toBeUndefined();
    expect(health.lockoutFor("claude", "claude-sonnet-5-5", "default")).toBeUndefined();
    expect(health.lockoutFor("claude", "claude-sonnet-5-5", "work")?.reason).toBe("quota");
    expect(health.lockoutFor("claude", "claude-opus-5-5", "work")).toBeUndefined();

    health.lock("claude/claude-opus-5-5", "quota", NOW + HOUR);
    expect(health.lockoutFor("claude", "claude-opus-5-5")?.reason).toBe("quota");
    expect(health.lockoutFor("claude", "claude-opus-5-5", "work")).toBeUndefined();
  });

  it("claude@work/* covers every model of that account only", () => {
    health.lock("claude@work/*", "auth");
    expect(health.lockoutFor("claude", "anything", "work")?.reason).toBe("auth");
    expect(health.lockoutFor("claude", "anything-else", "work")?.reason).toBe("auth");
    expect(health.lockoutFor("claude", "anything")).toBeUndefined();
    expect(health.lockoutFor("claude", "anything", "other")).toBeUndefined();
  });

  it("the effort suffix is normalised inside an account too", () => {
    health.lock("claude@work/claude-sonnet-5-5", "quota", NOW + HOUR);
    expect(health.lockoutFor("claude", "claude-sonnet-5-5-high", "work")?.reason).toBe("quota");
  });

  it("breakers are per account", () => {
    for (let i = 0; i < 3; i += 1) health.failure("claude@work");
    expect(health.breakerUntil("claude", "work")).toBeGreaterThan(NOW);
    expect(health.breakerUntil("claude")).toBe(0);
  });

  it("the default account writes exactly today's keys", () => {
    const quota = { kind: "Quota" as const, why: "q", resetAt: NOW + HOUR };
    expect(recordAttemptOutcome(health, { cli: "claude", model: "claude-sonnet-5-5-high" }, quota, NOW)).toBe(true);
    expect(recordAttemptOutcome(health, { cli: "claude", model: "m", account: "default" }, { kind: "Auth", why: "a" }, NOW)).toBe(true);
    expect(Object.keys(health.read().lockouts).sort()).toEqual(["claude/*", "claude/claude-sonnet-5-5"]);
  });

  it("a named account writes cli@account keys", () => {
    const quota = { kind: "Quota" as const, why: "q", resetAt: NOW + HOUR };
    recordAttemptOutcome(health, { cli: "claude", model: "claude-sonnet-5-5-high", account: "work" }, quota, NOW);
    recordAttemptOutcome(health, { cli: "codex", model: "m", account: "second" }, quota, NOW, true);
    recordAttemptOutcome(health, { cli: "claude", model: "m", account: "work" }, { kind: "Auth", why: "a" }, NOW);
    expect(Object.keys(health.read().lockouts).sort()).toEqual(["claude@work/*", "claude@work/claude-sonnet-5-5", "codex@second/*"]);
  });

  it("observeFailure on a named account locks only that account", () => {
    const text = "Claude AI usage limit reached|1794003600";
    expect(observeFailure(health, { cli: "claude", model: "claude-sonnet-5-5", account: "work" }, text, NOW)).toBe(true);
    expect(health.lockoutFor("claude", "claude-sonnet-5-5", "work")).toBeDefined();
    expect(health.lockoutFor("claude", "claude-sonnet-5-5")).toBeUndefined();
  });
});

describe("health cli --account", () => {
  let configDir: string;
  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "jev-acct-cfg-"));
    writeFileSync(join(configDir, "routing.json"), JSON.stringify({ accounts: { claude: { work: { env: { CLAUDE_CONFIG_DIR: "/srv/claude-work-fixture" } } } } }));
  });
  afterEach(() => rmSync(configDir, { recursive: true, force: true }));
  const run = (argv: string[]) => {
    const out: string[] = [];
    const code = healthMain(argv, { HERDR_JEV_HEALTH_DIR: healthDir, HERDR_JEV_CONFIG_DIR: configDir }, (l) => out.push(l));
    return { code, last: out.length ? JSON.parse(out.at(-1)!) : undefined };
  };
  const lockouts = () => Object.keys(new Health({ env: { HERDR_JEV_HEALTH_DIR: healthDir } }).read().lockouts);

  it("an undeclared account is refused by every subcommand that takes --account and writes nothing", () => {
    const until = String(Date.now() + HOUR);
    const attempts = [
      ["lock", "--key", "claude/claude-opus-5-5", "--account", "wrok", "--until", until],
      ["check", "--key", "claude/claude-opus-5-5", "--account", "wrok"],
      ["clear", "--key", "claude/claude-opus-5-5", "--account", "wrok"],
      ["observe", "--cli", "claude", "--model", "claude-sonnet-5-5", "--account", "wrok", "--text", "Claude AI usage limit reached|1794003600"],
    ];
    for (const argv of attempts) {
      const result = run(argv);
      expect(result.code).toBe(2);
      expect(result.last.error).toContain('account "wrok" is not declared for claude');
      expect(result.last.error).toContain("work");
    }
    expect(lockouts()).toEqual([]);
  });

  it("an account declared for another CLI does not count for this one", () => {
    const result = run(["lock", "--key", "codex/gpt-5-5", "--account", "work"]);
    expect(result.code).toBe(2);
    expect(result.last.error).toContain('account "work" is not declared for codex');
    expect(lockouts()).toEqual([]);
  });

  it("the default account and no account stay as they are", () => {
    const until = String(Date.now() + HOUR);
    expect(run(["lock", "--key", "codex/gpt-5-5", "--account", "default", "--until", until]).code).toBe(0);
    expect(run(["lock", "--key", "codex/gpt-5-4", "--until", until]).code).toBe(0);
    expect(lockouts().sort()).toEqual(["codex/gpt-5-4", "codex/gpt-5-5"]);
  });

  it("lock, check and clear address the account key", () => {
    expect(run(["lock", "--key", "claude/claude-opus-5-5", "--account", "work", "--until", String(Date.now() + HOUR)]).code).toBe(0);
    expect(Object.keys(new Health({ env: { HERDR_JEV_HEALTH_DIR: healthDir } }).read().lockouts)).toEqual(["claude@work/claude-opus-5-5"]);
    expect(run(["check", "--key", "claude/claude-opus-5-5", "--account", "work"]).last).toMatchObject({ locked: true, reason: "quota" });
    expect(run(["check", "--key", "claude/claude-opus-5-5"]).last).toEqual({ locked: false });
    run(["lock", "--key", "claude/claude-opus-5-5", "--until", String(Date.now() + HOUR)]);
    expect(run(["clear", "--key", "claude/claude-opus-5-5", "--account", "work"]).last).toEqual({ ok: true, removed: ["claude@work/claude-opus-5-5"] });
    expect(run(["check", "--key", "claude/claude-opus-5-5"]).last).toMatchObject({ locked: true });
    expect(run(["clear", "--key", "claude/claude-opus-5-5"]).last).toEqual({ ok: true, removed: ["claude/claude-opus-5-5"] });
  });

  it("observe --account locks the account key and rejects a bad account name", () => {
    const text = "Claude AI usage limit reached|1794003600";
    expect(run(["observe", "--cli", "claude", "--model", "claude-sonnet-5-5", "--account", "work", "--text", text]).last).toMatchObject({ ok: true, locked: true });
    expect(Object.keys(new Health({ env: { HERDR_JEV_HEALTH_DIR: healthDir } }).read().lockouts)).toEqual(["claude@work/claude-sonnet-5-5"]);
    expect(run(["lock", "--key", "claude/x", "--account", "Bad Name"]).code).toBe(2);
  });

  it("a key that already names the account works without the flag", () => {
    run(["lock", "--key", "claude@work/claude-opus-5-5", "--until", String(Date.now() + HOUR)]);
    expect(run(["check", "--key", "claude/claude-opus-5-5", "--account", "work"]).last).toMatchObject({ locked: true });
  });
});

describe("routing helpers see the account", () => {
  it("isModelExhausted and resolveActiveModel are per account", () => {
    const until = Date.now() + HOUR;
    new Health({ env: { HERDR_JEV_HEALTH_DIR: healthDir } }).lock("claude@work/claude-sonnet-5-5", "quota", until);
    expect(isModelExhausted("claude", "claude-sonnet-5-5")).toBe(false);
    expect(isModelExhausted("claude", "claude-sonnet-5-5", undefined, "work")).toBe(true);
    expect(isModelExhausted("claude", "claude-sonnet-5-5", undefined, "other")).toBe(false);
    const free = resolveActiveModel("claude", "implementer");
    const onWork = resolveActiveModel("claude", "implementer", undefined, "work");
    expect(free.model).toBe("claude-sonnet-5-5");
    expect(onWork.usedFallback).toBe(true);
    expect(onWork.model).not.toBe("claude-sonnet-5-5");
  });

  it("isHealthLocked and clientTierHealthDetail are per account", () => {
    const until = Date.now() + HOUR;
    const h = new Health({ env: { HERDR_JEV_HEALTH_DIR: healthDir } });
    h.lock("claude@work/*", "quota", until);
    const opts = { health: h, configDir: healthDir };
    expect(isHealthLocked("claude", "claude-sonnet-5-5", opts)).toBe(false);
    expect(isHealthLocked("claude", "claude-sonnet-5-5", { ...opts, account: "work" })).toBe(true);
    expect(clientTierHealthDetail("claude", "implementer", opts).status).toBe("healthy");
    const work = clientTierHealthDetail("claude", "implementer", { ...opts, account: "work" });
    expect(work.status).toBe("exhausted");
    expect(work.resetAt).toBe(until);
  });
});

const scripted = (cli: string, body: string) => {
  const fakes = makeFakes();
  writeFileSync(join(fakes.dir, cli), `#!/bin/sh\n${body}\n`);
  chmodSync(join(fakes.dir, cli), 0o755);
  const state = mkdtempSync(join(tmpdir(), "jev-acct-state-"));
  const hdir = mkdtempSync(join(tmpdir(), "jev-acct-wh-"));
  const promptFile = join(state, "prompt.txt");
  writeFileSync(promptFile, "go");
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state, HERDR_JEV_HEALTH_DIR: hdir, HERDR_JEV_NO_TELEMETRY: "1" });
  return { env, promptFile, state, health: new Health({ env }) };
};

test("a failed worker on a named account locks that account, not the default one", async () => {
  const quota = "ERROR: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 30th, 2099 4:45 AM.";
  const s = scripted("codex", `echo '${quota}' >&2\nexit 1`);
  const report = await runWorkerDetailed({ runId: "r-acct-lock", cli: "codex", model: "gpt-5-5", account: "second", promptFile: s.promptFile, cwd: s.state, env: s.env, echo: () => undefined });
  expect(report.outcome).toBe("failed");
  expect(Object.keys(s.health.read().lockouts)).toEqual(["codex@second/*"]);
  expect(s.health.lockoutFor("codex", "x")).toBeUndefined();
});
