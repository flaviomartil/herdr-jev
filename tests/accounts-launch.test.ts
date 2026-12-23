import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseChain } from "../src/failover/failover.js";
import { runWorkerFailover } from "../src/failover/worker.js";
import { launchExtraEnv, runAgentCaptured, runAgentInline } from "../src/herdr/launcher.js";
import { readEvents } from "../src/panes/events.js";
import { main as panesMain } from "../src/panes/cli.js";
import { buildLine } from "../src/panes/manager.js";
import { runWorker } from "../src/panes/worker-run.js";
import type { StageSpec } from "../src/types/index.js";
import { createTestStateDir } from "./helpers.js";
import { makeFakes, mkTmp } from "./panes/fakes.js";

const fakes = makeFakes();
const state = createTestStateDir();
const work = mkTmp("acct-launch");
const promptFile = join(work, "prompt.txt");
writeFileSync(promptFile, "task");
afterAll(() => state.cleanup());

const declared = (base: string): string[] => (base === "claude" ? ["default", "work"] : ["default"]);

function routingDir(accounts: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "jev-acct-cfg-"));
  writeFileSync(join(dir, "routing.json"), JSON.stringify(accounts === undefined ? {} : { accounts }));
  return dir;
}

const WORK_DIR = "/srv/claude-work-fixture";

function envWith(configDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = fakes.env({
    HERDR_JEV_STATE_DIR: state.stateDir,
    HERDR_JEV_HEALTH_DIR: mkdtempSync(join(tmpdir(), "jev-acct-h-")),
    HERDR_JEV_CONFIG_DIR: configDir,
    HERDR_JEV_NO_TELEMETRY: "1",
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    ...extra,
  });
  if (!env.CLAUDE_CONFIG_DIR) delete env.CLAUDE_CONFIG_DIR;
  if (!env.CODEX_HOME) delete env.CODEX_HOME;
  return env;
}

function fakeClaude(capture: string): void {
  writeFileSync(join(fakes.dir, "claude"), `#!/bin/sh\ncat >/dev/null\nprintf '%s' "\${CLAUDE_CONFIG_DIR-UNSET}" > ${JSON.stringify(capture)}\necho done\n`);
  chmodSync(join(fakes.dir, "claude"), 0o755);
}

function fakeCodex(capture: string): void {
  writeFileSync(join(fakes.dir, "codex"), `#!/bin/sh\ncat >/dev/null\nprintf '%s|%s' "\${CODEX_HOME-UNSET}" "$*" > ${JSON.stringify(capture)}\necho done\n`);
  chmodSync(join(fakes.dir, "codex"), 0o755);
}

describe("chain syntax cli@account/model", () => {
  test("parses the account and keeps plain chains unchanged", () => {
    expect(parseChain("claude@work/claude-sonnet-5-5", declared)).toEqual([{ cli: "claude", model: "claude-sonnet-5-5", account: "work" }]);
    expect(parseChain("agy/flash,claude/opus", declared)).toEqual([{ cli: "agy", model: "flash" }, { cli: "claude", model: "opus" }]);
    expect(parseChain("agy/flash,claude@default/opus", declared)).toEqual([{ cli: "agy", model: "flash" }, { cli: "claude", model: "opus" }]);
  });

  test("an undeclared account is rejected with a clear error", () => {
    expect(() => parseChain("claude@ghost/opus", declared)).toThrow('account "ghost" is not declared for claude (declared: work)');
    expect(() => parseChain("codex@work/gpt-5", declared)).toThrow('account "work" is not declared for codex');
  });

  test("a target with more than one account is rejected", () => {
    expect(() => parseChain("claude@work@other/opus", declared)).toThrow('invalid chain target "claude@work@other/opus"');
    expect(() => parseChain("agy/flash,claude@work@/opus", declared)).toThrow("invalid chain target");
    expect(() => parseChain("claude@@/opus", declared)).toThrow("invalid chain target");
  });

  test("entries without a slash or with an unknown cli are skipped as before even when they contain several @", () => {
    expect(parseChain("claude@work@other", declared)).toEqual([]);
    expect(parseChain("agy/flash,claude@a@b,codex/gpt-5", declared)).toEqual([{ cli: "agy", model: "flash" }, { cli: "codex", model: "gpt-5" }]);
    expect(parseChain("bogus@a@b/x,claude@work@/", declared)).toEqual([]);
  });

  test("the default lookup reads the routing config", () => {
    const dir = routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } });
    const prev = process.env.HERDR_JEV_CONFIG_DIR;
    process.env.HERDR_JEV_CONFIG_DIR = dir;
    try {
      expect(parseChain("claude@work/opus")).toEqual([{ cli: "claude", model: "opus", account: "work" }]);
      expect(() => parseChain("claude@other/opus")).toThrow("not declared");
    } finally {
      if (prev === undefined) delete process.env.HERDR_JEV_CONFIG_DIR;
      else process.env.HERDR_JEV_CONFIG_DIR = prev;
    }
  });
});

describe("worker child environment", () => {
  test("a named account adds its declared variable and records only its name in the start event", async () => {
    const capture = join(work, "env-work.txt");
    fakeClaude(capture);
    const env = envWith(routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } }));
    const code = await runWorker({ runId: "acct-env-work", cli: "claude", model: "claude-sonnet-5-5", account: "work", promptFile, cwd: work, env, echo: () => undefined });
    expect(code).toBe(0);
    expect(readFileSync(capture, "utf8")).toBe(WORK_DIR);
    const start = readEvents("acct-env-work", env).find((e) => e.type === "start") as Record<string, unknown>;
    expect(start.account).toBe("work");
    expect(JSON.stringify(start)).not.toContain(WORK_DIR);
  });

  test("the default account leaves the child environment and the start event as they were", async () => {
    const capture = join(work, "env-default.txt");
    fakeClaude(capture);
    const env = envWith(routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } }));
    const code = await runWorker({ runId: "acct-env-default", cli: "claude", model: "claude-sonnet-5-5", promptFile, cwd: work, env, echo: () => undefined });
    expect(code).toBe(0);
    expect(readFileSync(capture, "utf8")).toBe("UNSET");
    const start = readEvents("acct-env-default", env).find((e) => e.type === "start") as Record<string, unknown>;
    expect("account" in start).toBe(false);
  });

  test("an ambient CLAUDE_CONFIG_DIR that is a declared account directory is dropped for the default account and replaced for a named one", async () => {
    const capture = join(work, "env-ambient.txt");
    fakeClaude(capture);
    const env = envWith(routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } }), { CLAUDE_CONFIG_DIR: WORK_DIR });
    await runWorker({ runId: "acct-env-ambient-d", cli: "claude", model: "m", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8")).toBe("UNSET");
    await runWorker({ runId: "acct-env-ambient-w", cli: "claude", model: "m", account: "work", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8")).toBe(WORK_DIR);
  });

  test("an ambient CLAUDE_CONFIG_DIR that matches no declared account is kept for the default account", async () => {
    const capture = join(work, "env-ambient-personal.txt");
    fakeClaude(capture);
    const env = envWith(routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } }), { CLAUDE_CONFIG_DIR: "/home/u/.claude-personal" });
    await runWorker({ runId: "acct-env-personal", cli: "claude", model: "m", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8")).toBe("/home/u/.claude-personal");
  });

  test("a declared account directory is recognised with a trailing slash and with ~ expanded", async () => {
    const capture = join(work, "env-ambient-forms.txt");
    fakeClaude(capture);
    const dir = routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: "~/.claude-work" } } } });
    for (const [index, ambient] of [`${join(homedir(), ".claude-work")}/`, `${join(homedir(), ".claude-work")}//`, "~/.claude-work", ` ${join(homedir(), ".claude-work")} `].entries()) {
      await runWorker({ runId: `acct-env-forms-${index}`, cli: "claude", model: "m", promptFile, cwd: work, env: envWith(dir, { CLAUDE_CONFIG_DIR: ambient }), echo: () => undefined });
      expect(readFileSync(capture, "utf8")).toBe("UNSET");
    }
  });

  test("with no account declared an ambient CLAUDE_CONFIG_DIR passes through to the default account", async () => {
    const capture = join(work, "env-ambient-zero.txt");
    fakeClaude(capture);
    const env = envWith(routingDir(undefined), { CLAUDE_CONFIG_DIR: "/ambient/dir" });
    await runWorker({ runId: "acct-env-ambient-zero", cli: "claude", model: "m", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8")).toBe("/ambient/dir");
  });

  test("accounts declared for another CLI leave the ambient variable of this one alone", async () => {
    const capture = join(work, "env-ambient-other.txt");
    fakeClaude(capture);
    const env = envWith(routingDir({ codex: { second: { env: { CODEX_HOME: "/srv/codex-second-fixture" } } } }), { CLAUDE_CONFIG_DIR: "/ambient/dir" });
    await runWorker({ runId: "acct-env-ambient-other", cli: "claude", model: "m", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8")).toBe("/ambient/dir");
  });

  test("an ambient CODEX_HOME that matches no declared account is kept for the default codex account", async () => {
    const capture = join(work, "env-ambient-codex-keep.txt");
    fakeCodex(capture);
    const env = envWith(routingDir({ codex: { second: { env: { CODEX_HOME: "/srv/codex-second-fixture" } } } }), { CODEX_HOME: "/home/u/.codex-personal" });
    await runWorker({ runId: "acct-env-codex-keep", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8").split("|")[0]).toBe("/home/u/.codex-personal");
  });

  test("an ambient CODEX_HOME that is a declared account directory is dropped for the default codex account", async () => {
    const capture = join(work, "env-ambient-codex.txt");
    fakeCodex(capture);
    const configDir = routingDir({ codex: { second: { env: { CODEX_HOME: "/srv/codex-second-fixture" } } } });
    const env = envWith(configDir, { CODEX_HOME: "/srv/codex-second-fixture" });
    await runWorker({ runId: "acct-env-ambient-codex-d", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8").split("|")[0]).toBe("UNSET");
    await runWorker({ runId: "acct-env-ambient-codex-n", cli: "codex", model: "gpt-5-5", account: "second", promptFile, cwd: work, env, echo: () => undefined });
    expect(readFileSync(capture, "utf8").split("|")[0]).toBe("/srv/codex-second-fixture");
    const zero = envWith(routingDir(undefined), { CODEX_HOME: "/ambient/codex" });
    await runWorker({ runId: "acct-env-ambient-codex-z", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: zero, echo: () => undefined });
    expect(readFileSync(capture, "utf8").split("|")[0]).toBe("/ambient/codex");
  });

  test("a codex profile is looked up in the account's CODEX_HOME", async () => {
    const capture = join(work, "env-codex-profile.txt");
    fakeCodex(capture);
    const codexHome = mkdtempSync(join(tmpdir(), "jev-acct-codexhome-"));
    const home = mkdtempSync(join(tmpdir(), "jev-acct-home-"));
    writeFileSync(join(codexHome, "luna.config.toml"), "");
    const env = envWith(routingDir({ codex: { second: { env: { CODEX_HOME: codexHome } } } }), { HOME: home });
    const named = await runWorker({ runId: "acct-codex-profile-n", cli: "codex", model: "luna", account: "second", promptFile, cwd: work, env, echo: () => undefined });
    expect(named).toBe(0);
    expect(readFileSync(capture, "utf8")).toContain("exec -p luna");
    const lines: string[] = [];
    const plain = await runWorker({ runId: "acct-codex-profile-d", cli: "codex", model: "luna", promptFile, cwd: work, env, echo: (line) => { lines.push(line); } });
    expect(plain).toBe(2);
    expect(lines.join("\n")).toContain("codex profile luna ausente");
  });

  test("a failover chain target on another account runs with that account's variable", async () => {
    const capture = join(work, "env-chain.txt");
    writeFileSync(join(fakes.dir, "codex"), `#!/bin/sh\ncat >/dev/null\necho "You've hit your usage limit. Try again in 2 hours."\nexit 1\n`);
    chmodSync(join(fakes.dir, "codex"), 0o755);
    fakeClaude(capture);
    const env = envWith(routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } }));
    const code = await runWorkerFailover({
      runId: "acct-chain", cli: "codex", model: "gpt-5", promptFile, cwd: work, env, echo: () => undefined,
      chain: [{ cli: "claude", model: "claude-sonnet-5-5", account: "work" }],
    });
    expect(code).toBe(0);
    expect(readFileSync(capture, "utf8")).toBe(WORK_DIR);
    const events = readEvents("acct-chain", env);
    expect(events.find((e) => e.type === "failover")).toMatchObject({ from: "codex/gpt-5", to: "claude@work/claude-sonnet-5-5" });
    const starts = events.filter((e) => e.type === "start") as Array<Record<string, unknown>>;
    expect(starts.map((s) => s.account)).toEqual([undefined, "work"]);
  });
});

describe("worker-run --account", () => {
  test("an undeclared account is rejected before anything runs", async () => {
    const env = envWith(routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } }));
    const writes: string[] = [];
    const real = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      const code = await panesMain(["worker-run", "--cli", "claude", "--model", "m", "--prompt-file", promptFile, "--run-id", "acct-bad", "--account", "ghost"], env);
      expect(code).toBe(2);
    } finally {
      process.stderr.write = real;
    }
    expect(writes.join("")).toContain('account "ghost" is not declared for claude');
  });

  test("panes start rejects a chain that names an undeclared account before starting anything", async () => {
    const env = envWith(routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } }));
    const written: string[] = [];
    const realOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
    let code: number;
    try {
      code = await panesMain(["panes", "start", "--run", "acct-start-ghost", "--cli", "claude", "--model", "m", "--prompt-file", promptFile, "--cwd", work, "--host", "background", "--chain", "claude@ghost/x"], env);
    } finally {
      process.stdout.write = realOut;
    }
    expect(code).toBe(2);
    expect(written.join("")).toContain('account \\"ghost\\" is not declared for claude');
    expect(readEvents("acct-start-ghost", env)).toEqual([]);
    expect(fakes.calls("herdr")).toEqual([]);
  });

  test("the pane command line carries the account", () => {
    const entry = { runId: "r1", cli: "claude", model: "m", effort: null, cwd: "/w", promptFile: "/p", account: "work", lingerSec: 0, timeoutSec: null, inactivitySec: null } as unknown as Parameters<typeof buildLine>[1];
    const line = buildLine({ env: {}, cmd: (() => ({})) as never }, entry, false);
    expect(line).toContain("--account 'work'");
    const plain = buildLine({ env: {}, cmd: (() => ({})) as never }, { ...entry, account: undefined } as never, false);
    expect(plain).not.toContain("--account");
  });
});

describe("direct pane launches", () => {
  const stage = (extra: Partial<StageSpec> = {}): StageSpec => ({ role: "implementer", model: "sonnet", effort: "high", extraFlags: [], description: "t", ...extra });

  test("the stage account adds its variables to the launch environment", () => {
    const dir = routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } });
    expect(launchExtraEnv("claude", stage({ account: "work" }), dir)).toEqual({ CLAUDE_CONFIG_DIR: WORK_DIR });
    expect(launchExtraEnv("claude", stage({ account: "work", capabilityLaunch: { flags: [], env: { A: "1" } } }), dir)).toEqual({ A: "1", CLAUDE_CONFIG_DIR: WORK_DIR });
  });

  test("without an account the launch environment is untouched", () => {
    const dir = routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } });
    expect(launchExtraEnv("claude", stage(), dir)).toBeUndefined();
    const cap = { flags: [], env: { A: "1" } };
    expect(launchExtraEnv("claude", stage({ capabilityLaunch: cap }), dir)).toBe(cap.env);
    expect(launchExtraEnv("claude", stage({ account: "default" }), dir)).toBeUndefined();
  });
});

describe("direct spawns keep the default account on the default account", () => {
  const stage = (extra: Partial<StageSpec> = {}): StageSpec => ({ role: "implementer", model: "sonnet", effort: "high", extraFlags: [], description: "t", ...extra });
  const KEYS = ["CLAUDE_CONFIG_DIR", "HERDR_JEV_CONFIG_DIR", "HERDR_JEV_ALLOW_ALIASES", "HERDR_JEV_BIN_CLAUDE"] as const;

  function withProcessEnv(values: Record<string, string | undefined>, body: () => void): void {
    const saved: Record<string, string | undefined> = {};
    for (const key of KEYS) saved[key] = process.env[key];
    try {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      body();
    } finally {
      for (const key of KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  }

  function bin(capture: string): string {
    const path = join(mkdtempSync(join(tmpdir(), "jev-acct-bin-")), "claude-fake");
    writeFileSync(path, `#!/bin/sh\nprintf '%s' "\${CLAUDE_CONFIG_DIR-UNSET}" > ${JSON.stringify(capture)}\necho recorded\n`);
    chmodSync(path, 0o755);
    return path;
  }

  const runs: Array<[string, (stage: StageSpec) => void]> = [
    ["captured", (s) => { expect(runAgentCaptured({ client: "claude", stage: s, promptText: "task", cwd: work }).ok).toBe(true); }],
    ["inline", (s) => { expect(runAgentInline({ client: "claude", stage: s, promptText: "task", cwd: work }).ok).toBe(true); }],
  ];

  for (const [label, run] of runs) {
    test(`${label}: an ambient CLAUDE_CONFIG_DIR that is a declared account directory is dropped for the default account`, () => {
      const capture = join(work, `direct-${label}-declared.txt`);
      const dir = routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } });
      withProcessEnv({ CLAUDE_CONFIG_DIR: WORK_DIR, HERDR_JEV_CONFIG_DIR: dir, HERDR_JEV_ALLOW_ALIASES: "1", HERDR_JEV_BIN_CLAUDE: bin(capture) }, () => {
        run(stage());
        expect(readFileSync(capture, "utf8")).toBe("UNSET");
        run(stage({ account: "default" }));
        expect(readFileSync(capture, "utf8")).toBe("UNSET");
        run(stage({ account: "work" }));
        expect(readFileSync(capture, "utf8")).toBe(WORK_DIR);
      });
    });

    test(`${label}: an ambient variable that matches no declared account is kept for the default account`, () => {
      const capture = join(work, `direct-${label}-personal.txt`);
      const dir = routingDir({ claude: { work: { env: { CLAUDE_CONFIG_DIR: WORK_DIR } } } });
      withProcessEnv({ CLAUDE_CONFIG_DIR: "/home/u/.claude-personal", HERDR_JEV_CONFIG_DIR: dir, HERDR_JEV_ALLOW_ALIASES: "1", HERDR_JEV_BIN_CLAUDE: bin(capture) }, () => {
        run(stage());
        expect(readFileSync(capture, "utf8")).toBe("/home/u/.claude-personal");
        run(stage({ account: "work" }));
        expect(readFileSync(capture, "utf8")).toBe(WORK_DIR);
      });
    });

    test(`${label}: with no account declared the ambient variable passes through`, () => {
      const capture = join(work, `direct-${label}-zero.txt`);
      const dir = routingDir(undefined);
      withProcessEnv({ CLAUDE_CONFIG_DIR: "/ambient/dir", HERDR_JEV_CONFIG_DIR: dir, HERDR_JEV_ALLOW_ALIASES: "1", HERDR_JEV_BIN_CLAUDE: bin(capture) }, () => {
        run(stage());
        expect(readFileSync(capture, "utf8")).toBe("/ambient/dir");
      });
    });
  }
});
