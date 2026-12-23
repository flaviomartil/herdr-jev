import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeFailure, recordAttemptOutcome, runChain } from "../../src/failover/failover";
import { classify } from "../../src/failover/outcome";
import { Health, normalizeLockModel } from "../../src/failover/health";
import { main } from "../../src/failover/cli";
import { runWorkerDetailed, terminalLineTracker } from "../../src/panes/worker-run";
import { observeQuotaFailure } from "../../adapters/agy/herdr-jev-hook.js";
import { makeFakes } from "../panes/fakes";

const HOUR = 3_600_000;
const NOW = 1_794_000_000_000;
const AGY_QUOTA = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 164h59m27s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached.";
const AGY_TRUNCATED = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 164h59m27s.: RESOURCE_EXHAUSTED (code 429)";

const mk = () => {
  const env = { HERDR_JEV_HEALTH_DIR: mkdtempSync(join(tmpdir(), "jev-observe-")) };
  return { env, health: new Health({ env, now: () => NOW }) };
};

test("an agy quota failure on an effort-suffixed model locks the plain model for the parsed reset", () => {
  const { health } = mk();
  expect(observeFailure(health, { cli: "agy", model: "gemini-4-hydrogen-xhigh" }, AGY_QUOTA, NOW)).toBe(true);
  const lock = health.read().lockouts["agy/gemini-4-hydrogen"];
  expect(lock?.reason).toBe("quota");
  expect(lock!.until! - NOW).toBe(164 * HOUR + 59 * 60_000 + 27_000);
  expect(health.read().lockouts["agy/gemini-4-hydrogen-xhigh"]).toBeUndefined();
  expect(health.lockoutFor("agy", "gemini-4-hydrogen")?.reason).toBe("quota");
  expect(health.lockoutFor("agy", "gemini-4-hydrogen-xhigh")?.reason).toBe("quota");
  expect(health.lockoutFor("agy", "gemini-4-neon")).toBeUndefined();
});

test("the real agy message classifies as Quota with the parsed reset", () => {
  const outcome = classify("agy", { code: 1, output: AGY_QUOTA, now: NOW });
  expect(outcome.kind).toBe("Quota");
  expect(outcome.resetAt! - NOW).toBe(164 * HOUR + 59 * 60_000 + 27_000);
});

test("the message cut off after the code classifies as Transient and locks nothing", () => {
  const { health } = mk();
  expect(classify("agy", { code: 1, output: AGY_TRUNCATED, now: NOW }).kind).toBe("Transient");
  expect(observeFailure(health, { cli: "agy", model: "m" }, AGY_TRUNCATED, NOW)).toBe(false);
  expect(health.read().lockouts).toEqual({});
});

test("only a trailing effort suffix is stripped", () => {
  expect(normalizeLockModel("gemini-4-hydrogen-xhigh")).toBe("gemini-4-hydrogen");
  expect(normalizeLockModel("opus-high")).toBe("opus");
  expect(normalizeLockModel("kimi-code/kimi-for-coding-highspeed")).toBe("kimi-code/kimi-for-coding-highspeed");
  expect(normalizeLockModel("high")).toBe("high");
  expect(normalizeLockModel("gemini-4-neon")).toBe("gemini-4-neon");
});

test("a codex quota outcome locks the whole account and other models see it", () => {
  const { health } = mk();
  const text = "You've hit your usage limit. Upgrade or try again at Dec 30th, 2026 3:00 PM.";
  expect(observeFailure(health, { cli: "codex", model: "gpt-5-5" }, text, NOW)).toBe(true);
  expect(health.read().lockouts["codex/*"]?.reason).toBe("quota");
  expect(health.read().lockouts["codex/gpt-5-5"]).toBeUndefined();
  expect(health.lockoutFor("codex", "another-model")?.reason).toBe("quota");
});

test("a codex quota inside the failover loop locks the single model as on main", async () => {
  const { health } = mk();
  const controller = new AbortController();
  await runChain([{ cli: "codex", model: "gpt-5-5" }], {
    health,
    now: () => NOW,
    sleep: async () => undefined,
    signal: controller.signal,
    runAttempt: async () => ({ code: 1, outcome: "failed", output: CODEX_QUOTA }),
  });
  expect(Object.keys(health.read().lockouts)).toEqual(["codex/gpt-5-5"]);
  expect(health.lockoutFor("codex", "another-model")).toBeUndefined();
});

test("a claude quota outcome stays per model", () => {
  const { health } = mk();
  recordAttemptOutcome(health, { cli: "claude", model: "opus" }, { kind: "Quota", why: "quota exhausted" }, NOW);
  expect(health.read().lockouts["claude/opus"]?.reason).toBe("quota");
  expect(health.lockoutFor("claude", "sonnet")).toBeUndefined();
});

test("outcomes that never lock write nothing", () => {
  const { health } = mk();
  for (const kind of ["Success", "Failed", "Timeout", "Transient"] as const) {
    expect(recordAttemptOutcome(health, { cli: "agy", model: "m" }, { kind, why: "x" }, NOW)).toBe(false);
  }
  expect(health.read().lockouts).toEqual({});
});

test("an auth verdict writes nothing through observe", () => {
  const { health } = mk();
  expect(observeFailure(health, { cli: "agy", model: "m" }, "401 Unauthorized", NOW)).toBe(false);
  expect(observeFailure(health, { cli: "claude", model: "m" }, "Please run /login", NOW)).toBe(false);
  expect(health.read().lockouts).toEqual({});
});

test("generic-classifier clis and ordinary output never lock through observe", () => {
  const { health } = mk();
  expect(observeFailure(health, { cli: "kimi", model: "m" }, "quota usage limit reached", NOW)).toBe(false);
  expect(observeFailure(health, { cli: "opencode", model: "m" }, "quota usage limit reached", NOW)).toBe(false);
  expect(observeFailure(health, { cli: "agy", model: "m" }, "refactored the quota module, all tests pass", NOW)).toBe(false);
  expect(health.read().lockouts).toEqual({});
});

test("only the last lines of the output count", () => {
  const { health } = mk();
  const text = `${AGY_QUOTA}\n${"working\n".repeat(30)}done`;
  expect(observeFailure(health, { cli: "agy", model: "m" }, text, NOW)).toBe(false);
  expect(health.read().lockouts).toEqual({});
});

test("health observe records through the same function and ignores non-quota text", () => {
  const { env, health } = mk();
  const out: string[] = [];
  const w = (l: string) => out.push(l);
  expect(main(["observe", "--cli", "agy", "--model", "gemini-4-hydrogen-xhigh", "--text", "all good, nothing failed"], env, w)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, locked: false });
  expect(health.read().lockouts).toEqual({});
  expect(main(["observe", "--cli", "agy", "--model", "gemini-4-hydrogen-xhigh", "--text", AGY_QUOTA], env, w)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({ ok: true, locked: true });
  expect(new Health({ env }).lockoutFor("agy", "gemini-4-hydrogen")?.reason).toBe("quota");
  expect(main(["observe", "--cli", "agy"], env, w)).toBe(2);
});

test("health clear removes the lock stored under the normalised key and reports it", () => {
  const { env, health } = mk();
  const out: string[] = [];
  const w = (l: string) => out.push(l);
  expect(main(["observe", "--cli", "agy", "--model", "gemini-4-hydrogen-xhigh", "--text", AGY_QUOTA], env, w)).toBe(0);
  expect(health.read().lockouts["agy/gemini-4-hydrogen"]).toBeDefined();
  expect(main(["clear", "--key", "agy/gemini-4-hydrogen-xhigh"], env, w)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, removed: ["agy/gemini-4-hydrogen"] });
  expect(health.read().lockouts).toEqual({});
  expect(main(["clear", "--key", "agy/gemini-4-hydrogen-xhigh"], env, w)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, removed: [] });
  health.lock("agy/foo-high", "quota", NOW + HOUR);
  main(["clear", "--key", "agy/foo-high"], env, w);
  expect(JSON.parse(out.at(-1)!)).toEqual({ ok: true, removed: ["agy/foo-high"] });
});

const scripted = (body: string, cli = "agy") => {
  const fakes = makeFakes();
  writeFileSync(join(fakes.dir, cli), `#!/bin/sh\n${body}\n`);
  chmodSync(join(fakes.dir, cli), 0o755);
  const state = mkdtempSync(join(tmpdir(), "jev-observe-state-"));
  const health = mkdtempSync(join(tmpdir(), "jev-observe-health-"));
  const promptFile = join(state, "prompt.txt");
  writeFileSync(promptFile, "go");
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state, HERDR_JEV_HEALTH_DIR: health, HERDR_JEV_NO_TELEMETRY: "1" });
  return { env, promptFile, state, health: new Health({ env }) };
};

const CODEX_QUOTA = "ERROR: You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 30th, 2099 4:45 AM.";
const CODEX_SENTENCE = "You\u2019ve hit your usage limit. Upgrade or try again at Dec 30th, 2099 3:00 PM.";

const runCodex = async (body: string, id: string) => {
  const s = scripted(body, "codex");
  const report = await runWorkerDetailed({ runId: id, cli: "codex", model: "gpt-5-5", promptFile: s.promptFile, cwd: s.state, env: s.env, echo: () => undefined });
  return { report, health: s.health };
};

test("a codex worker whose terminal error is the usage-limit message locks the whole account", async () => {
  const { report, health } = await runCodex(`echo 'hook: Use'\necho '${CODEX_QUOTA}' >&2\necho '${CODEX_QUOTA}' >&2\nexit 1`, "r-cx-real");
  expect(report.outcome).toBe("failed");
  expect(health.read().lockouts["codex/*"]?.reason).toBe("quota");
  expect(health.read().lockouts["codex/gpt-5-5"]).toBeUndefined();
  expect(health.lockoutFor("codex", "another-model")?.reason).toBe("quota");
});

test("a codex worker that printed the usage-limit sentence as tool output and then failed otherwise writes no lock", async () => {
  const { report, health } = await runCodex(`echo '${CODEX_SENTENCE}'\necho 'ERROR: ${CODEX_SENTENCE}'\necho 'ERROR: stream disconnected before completion' >&2\nexit 1`, "r-cx-tool");
  expect(report.outcome).toBe("failed");
  expect(health.read().lockouts).toEqual({});
});

test("the terminal error is the codex error stream's last line even when stderr was delivered before stdout", async () => {
  const { report, health } = await runCodex(`echo 'ERROR: stream disconnected before completion' >&2\nsleep 0.4\necho '${CODEX_SENTENCE}'\necho 'ERROR: ${CODEX_SENTENCE}'\nexit 1`, "r-cx-order-err-first");
  expect(report.outcome).toBe("failed");
  expect(health.read().lockouts).toEqual({});
});

test("the terminal error is the codex error stream's last line even when stdout was delivered before stderr", async () => {
  const { report, health } = await runCodex(`echo '${CODEX_SENTENCE}'\necho 'ERROR: ${CODEX_SENTENCE}'\nsleep 0.4\necho 'ERROR: stream disconnected before completion' >&2\nexit 1`, "r-cx-order-out-first");
  expect(report.outcome).toBe("failed");
  expect(health.read().lockouts).toEqual({});
});

test("a quota error on stderr still locks when stdout printed later lines", async () => {
  const { report, health } = await runCodex(`echo '${CODEX_QUOTA}' >&2\nsleep 0.4\necho 'final message'\nexit 1`, "r-cx-quota-then-out");
  expect(report.outcome).toBe("failed");
  expect(health.read().lockouts["codex/*"]?.reason).toBe("quota");
});

test("a quota error printed only on stdout still decides when stderr is silent", async () => {
  const { report, health } = await runCodex(`echo '${CODEX_QUOTA}'\nexit 1`, "r-cx-quota-stdout-only");
  expect(report.outcome).toBe("failed");
  expect(health.read().lockouts["codex/*"]?.reason).toBe("quota");
});

test("the terminal line tracker decides by stream, not by arrival order", () => {
  const sequence = (events: Array<[string, boolean]>) => {
    const tracker = terminalLineTracker();
    for (const [text, fromStdout] of events) tracker.note(text, fromStdout);
    return tracker.get();
  };
  const err: [string, boolean] = ["ERROR: stream disconnected before completion", false];
  const out: [string, boolean] = [`ERROR: ${CODEX_SENTENCE}`, true];
  expect(sequence([err, out])).toBe(err[0]);
  expect(sequence([out, err])).toBe(err[0]);
  expect(sequence([out])).toBe(out[0]);
  expect(sequence([err, ["   ", false], ["", true]])).toBe(err[0]);
  expect(sequence([])).toBe("");
});

test("a codex worker whose output merely ends in tool output with the sentence writes no lock", async () => {
  const { report, health } = await runCodex(`echo '${CODEX_SENTENCE}'\necho 'insufficient_quota'\nexit 1`, "r-cx-tool2");
  expect(report.outcome).toBe("failed");
  expect(health.read().lockouts).toEqual({});
});

test("agy and claude workers never lock on the worker-run path", async () => {
  for (const [cli, model, text] of [["agy", "gemini-4-hydrogen", AGY_QUOTA], ["claude", "opus", "Claude AI usage limit reached|1794000000"]] as const) {
    const s = scripted(`echo '${text}' >&2\nexit 1`, cli);
    const report = await runWorkerDetailed({ runId: `r-none-${cli}`, cli, model, promptFile: s.promptFile, cwd: s.state, env: s.env, echo: () => undefined });
    expect(report.outcome).toBe("failed");
    expect(s.health.read().lockouts).toEqual({});
  }
});

test("a worker that exits 0 with quota in its output writes no lock", async () => {
  const s = scripted(`echo 'quota usage limit reached RESOURCE_EXHAUSTED 429 quota exceeded'\nexit 0`);
  const report = await runWorkerDetailed({ runId: "r-obs-ok", cli: "agy", model: "gemini-4-hydrogen", promptFile: s.promptFile, cwd: s.state, env: s.env, echo: () => undefined });
  expect(report.outcome).toBe("done");
  expect(s.health.read().lockouts).toEqual({});
});

test("a worker that fails without a quota verdict writes no lock", async () => {
  const s = scripted(`echo 'edited quota code, usage limit tests broke'\nexit 1`);
  const report = await runWorkerDetailed({ runId: "r-obs-plain", cli: "agy", model: "gemini-4-hydrogen", promptFile: s.promptFile, cwd: s.state, env: s.env, echo: () => undefined });
  expect(report.outcome).toBe("failed");
  expect(s.health.read().lockouts).toEqual({});
});

test("a worker that fails with 401 Unauthorized writes no lock on the non-failover path", async () => {
  const s = scripted(`echo 'request failed: 401 Unauthorized' >&2\nexit 1`);
  const report = await runWorkerDetailed({ runId: "r-obs-401", cli: "agy", model: "gemini-4-hydrogen", promptFile: s.promptFile, cwd: s.state, env: s.env, echo: () => undefined });
  expect(report.outcome).toBe("failed");
  expect(s.health.read().lockouts).toEqual({});
});

test("the failover loop still locks the whole cli on an auth outcome", async () => {
  const { health } = mk();
  const controller = new AbortController();
  await runChain([{ cli: "agy", model: "m" }], {
    health,
    now: () => NOW,
    sleep: async () => undefined,
    signal: controller.signal,
    runAttempt: async () => ({ code: 1, outcome: "failed", output: "401 Unauthorized" }),
  });
  expect(health.read().lockouts["agy/*"]?.reason).toBe("auth");
});

test("a failover attempt (finalExit false) does not record from worker-run", async () => {
  const s = scripted(`echo '${CODEX_QUOTA}' >&2\nexit 1`, "codex");
  await runWorkerDetailed({ runId: "r-obs-fo", cli: "codex", model: "gpt-5-5", promptFile: s.promptFile, cwd: s.state, env: s.env, echo: () => undefined, finalExit: false });
  expect(s.health.read().lockouts).toEqual({});
});

test("the agy hook launches observe for a quota stop and stays silent otherwise", () => {
  const calls: string[][] = [];
  const observe = (args: string[]) => calls.push(args);
  const stop = { hookEventName: "Stop", modelName: "gemini-4-hydrogen-xhigh", error: AGY_QUOTA };
  expect(observeQuotaFailure(stop, { observe })).toBe(true);
  expect(calls[0]).toEqual(["health", "observe", "--cli", "agy", "--model", "gemini-4-hydrogen-xhigh", "--text", AGY_QUOTA]);
  expect(observeQuotaFailure({ ...stop, error: "tool crashed" }, { observe })).toBe(false);
  expect(observeQuotaFailure({ ...stop, hookEventName: "PostToolUse" }, { observe })).toBe(false);
  expect(observeQuotaFailure({ ...stop, modelName: undefined }, { observe })).toBe(false);
  expect(calls).toHaveLength(1);
});

function withHerdrJevBin(value: string | undefined, run: () => void) {
  const prev = process.env.HERDR_JEV_BIN;
  if (value === undefined) delete process.env.HERDR_JEV_BIN;
  else process.env.HERDR_JEV_BIN = value;
  try {
    run();
  } finally {
    if (prev === undefined) delete process.env.HERDR_JEV_BIN;
    else process.env.HERDR_JEV_BIN = prev;
  }
}

function recordingSpawn() {
  const launched: Array<{ command: string; args: string[] }> = [];
  const spawn = (command: string, args: string[]) => {
    launched.push({ command, args });
    return { on: () => undefined, unref: () => undefined };
  };
  return { launched, spawn };
}

test("the agy hook launches the binary named by HERDR_JEV_BIN, trimmed, read at call time", () => {
  const stop = { hookEventName: "Stop", modelName: "gemini-4-hydrogen-xhigh", error: AGY_QUOTA };
  const first = recordingSpawn();
  withHerdrJevBin("  /opt/jev/bin/herdr-jev-custom  ", () => {
    expect(observeQuotaFailure(stop, { spawn: first.spawn })).toBe(true);
  });
  expect(first.launched).toHaveLength(1);
  expect(first.launched[0].command).toBe("/opt/jev/bin/herdr-jev-custom");
  expect(first.launched[0].args.slice(0, 4)).toEqual(["health", "observe", "--cli", "agy"]);
  const second = recordingSpawn();
  withHerdrJevBin("/opt/jev/bin/other", () => {
    expect(observeQuotaFailure(stop, { spawn: second.spawn })).toBe(true);
  });
  expect(second.launched[0].command).toBe("/opt/jev/bin/other");
});

test("the agy hook falls back to herdr-jev when HERDR_JEV_BIN is unset or blank", () => {
  const stop = { hookEventName: "Stop", modelName: "gemini-4-hydrogen-xhigh", error: AGY_QUOTA };
  for (const value of [undefined, "", "   "]) {
    const rec = recordingSpawn();
    withHerdrJevBin(value, () => {
      expect(observeQuotaFailure(stop, { spawn: rec.spawn })).toBe(true);
    });
    expect(rec.launched).toHaveLength(1);
    expect(rec.launched[0].command).toBe("herdr-jev");
  }
});

test("the agy hook never throws when launching fails or the binary is missing", () => {
  const stop = { hookEventName: "Stop", modelName: "m", error: AGY_QUOTA };
  expect(observeQuotaFailure(stop, { observe: () => { throw new Error("boom"); } })).toBe(false);
  const prev = process.env.PATH;
  process.env.PATH = mkdtempSync(join(tmpdir(), "jev-empty-path-"));
  try {
    expect(() => observeQuotaFailure(stop)).not.toThrow();
  } finally {
    process.env.PATH = prev;
  }
});
