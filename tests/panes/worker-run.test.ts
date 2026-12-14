import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { filterTraceSpans } from "../../src/orchestration/trace";
import { createTestStateDir } from "../helpers";
import { readEvents, runDir, summarize } from "../../src/panes/events";
import { boundResult, buildInvocation, cleanAnswer, HARD_DEADLINE_MARGIN_MS, runWorker, runWorkerDetailed } from "../../src/panes/worker-run";
import { killProcessTree } from "../../src/herdr/process-tree";
import { buildLine } from "../../src/panes/manager";
import { main as panesMain } from "../../src/panes/cli";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const state = createTestStateDir();
const work = mkTmp("work");
const promptFile = join(work, "prompt.txt");
writeFileSync(promptFile, "do the thing");

afterAll(() => state.cleanup());

test("codex invocation uses a profile when its config exists, else --model, prompt on stdin", () => {
  const withProfile = buildInvocation({ cli: "codex", model: "luna", effort: "low", prompt: "p" }, { codexProfileExists: (n) => n === "luna" });
  expect(withProfile.argv).toEqual(["codex", "exec", "-p", "luna", "-c", 'model_reasoning_effort="low"', "--dangerously-bypass-approvals-and-sandbox", "-"]);
  expect(withProfile.stdin).toBe("p");
  const plain = buildInvocation({ cli: "codex", model: "gpt-5-5", prompt: "p" }, { codexProfileExists: () => false });
  expect(plain.argv).toEqual(["codex", "exec", "--model", "gpt-5-5", "--dangerously-bypass-approvals-and-sandbox", "-"]);
});

test("codex alias without a profile fails early, and models.local.yml maps aliases to profiles", () => {
  expect(() => buildInvocation({ cli: "codex", model: "terra", prompt: "p" }, { codexProfileExists: () => false })).toThrow("codex profile terra ausente");
  const mapped = buildInvocation({ cli: "codex", model: "terra", prompt: "p" }, { codexProfileExists: (n) => n === "px", codexMap: { terra: "px" } });
  expect(mapped.argv.slice(0, 4)).toEqual(["codex", "exec", "-p", "px"]);
  const explicit = buildInvocation({ cli: "codex", model: "terra", prompt: "p" }, { codexProfileExists: (n) => n === "eco", codexMap: { terra: "profile:eco" } });
  expect(explicit.argv.slice(2, 4)).toEqual(["-p", "eco"]);
  expect(() => buildInvocation({ cli: "codex", model: "sol", prompt: "p" }, { codexProfileExists: () => false, codexMap: { sol: "profile:nope" } })).toThrow("codex profile nope ausente");
  const plain = buildInvocation({ cli: "codex", model: "sol", prompt: "p" }, { codexProfileExists: () => false, codexMap: { sol: "gpt-5-5" } });
  expect(plain.argv.slice(2, 4)).toEqual(["--model", "gpt-5-5"]);
});

test("worker-run with a missing codex profile records a failed exit and never starts the CLI", async () => {
  const home = mkTmp("home");
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HOME: home });
  const lines: string[] = [];
  const code = await runWorker({ runId: "r-noprofile", cli: "codex", model: "terra", promptFile, cwd: work, env, echo: (l) => lines.push(l) });
  expect(code).toBe(2);
  expect(lines).toEqual(["codex profile terra ausente"]);
  const sum = summarize("r-noprofile", readEvents("r-noprofile", env));
  expect([sum.state, sum.tail]).toEqual(["failed", "codex profile terra ausente"]);
  expect(readFileSync(fakes.log, "utf8")).not.toContain("codex exec");
});

test("agy attaches the prompt with -p=, folds effort into the model, and skips permissions; claude uses -p with stdin", () => {
  const agy = buildInvocation({ cli: "agy", model: "gemini-flash", effort: "low", prompt: "-dash prompt" });
  expect(agy.argv).toEqual(["agy", "--model", "gemini-4-hydrogen-low", "--dangerously-skip-permissions", "-p=-dash prompt"]);
  expect(agy.argv).not.toContain("--effort");
  expect(agy.stdin).toBeUndefined();
  const xhigh = buildInvocation({ cli: "agy", model: "gemini-4-hydrogen", effort: "xhigh", prompt: "p" });
  expect(xhigh.argv).toEqual(["agy", "--model", "gemini-4-hydrogen-xhigh", "--dangerously-skip-permissions", "-p=p"]);
  expect(xhigh.argv).not.toContain("--effort");
  const claude = buildInvocation({ cli: "claude", model: "claude-haiku-5-5", effort: "low", prompt: "p" });
  expect(claude.argv).toEqual(["claude", "-p", "--model", "claude-haiku-5-5", "--effort", "low", "--dangerously-skip-permissions"]);
  expect(claude.stdin).toBe("p");
  const kimi = buildInvocation({ cli: "kimi", model: "kimi-code/kimi-for-coding", prompt: "p" });
  expect(kimi.argv).toEqual(["kimi", "-m", "kimi-code/kimi-for-coding", "-p", "p"]);
  const opencode = buildInvocation({ cli: "opencode", model: "opencode-go/gpt-6-luna", prompt: "p" });
  expect(opencode.argv).toEqual(["opencode", "run", "--model", "opencode-go/gpt-6-luna", "--auto", "p"]);
});

test("invalid model or effort is refused", () => {
  expect(() => buildInvocation({ cli: "agy", model: "x; rm -rf", prompt: "p" })).toThrow();
  expect(() => buildInvocation({ cli: "agy", model: "ok", effort: "bogus", prompt: "p" })).toThrow();
});

test("worker-run records start with pid and pgid, output and exit, and passes args to the CLI", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir });
  const lines: string[] = [];
  const code = await runWorker({ runId: "r-ok", cli: "agy", model: "gemini-flash", effort: "low", promptFile, cwd: work, env, echo: (l) => lines.push(l) });
  expect(code).toBe(0);
  const events = readEvents("r-ok", env);
  expect(events[0]!.type).toBe("start");
  expect(typeof events[0]!.pid).toBe("number");
  expect(events[0]!.pgid).toBe(events[0]!.pid);
  expect(JSON.stringify(events[0]!.argv)).not.toContain("do the thing");
  expect(lines).toContain("out from agy");
  const sum = summarize("r-ok", events);
  expect([sum.state, sum.exitCode, sum.tail]).toEqual(["done", 0, "out from agy"]);
  expect(readFileSync(fakes.log, "utf8")).toContain("agy --model gemini-4-hydrogen-low --dangerously-skip-permissions -p=do the thing");
});

test("a failing worker ends failed with its exit code", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, FAKE_EXIT: "3" });
  const code = await runWorker({ runId: "r-fail", cli: "claude", model: "claude-haiku-5-5", promptFile, cwd: work, env, echo: () => undefined });
  expect(code).toBe(3);
  expect(summarize("r-fail", readEvents("r-fail", env)).state).toBe("failed");
});

// The fake records MSYS shell PIDs for its children, which are not Windows PIDs.
const posixGroups = process.platform !== "win32";

test.skipIf(!posixGroups)("absolute timeout kills the whole process group, children included", async () => {
  const pidFile = join(work, "child.pid");
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, FAKE_CHILD_PID_FILE: pidFile });
  const code = await runWorker({ runId: "r-abs", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env, echo: () => undefined, timeoutMs: 700, graceMs: 200 });
  expect(code).toBe(124);
  const sum = summarize("r-abs", readEvents("r-abs", env));
  expect(sum.state).toBe("timeout");
  const child = Number(readFileSync(pidFile, "utf8").trim());
  const dead = await waitFor(() => {
    try {
      process.kill(child, 0);
      return false;
    } catch {
      return true;
    }
  }, 3000);
  expect(dead).toBe(true);
});

test("inactivity timeout kills a silent worker", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, FAKE_SLEEP: "30" });
  const code = await runWorker({ runId: "r-idle", cli: "agy", model: "gemini-flash", promptFile, cwd: work, env, echo: () => undefined, inactivityMs: 500, graceMs: 200 });
  expect(code).toBe(124);
  const kinds = readEvents("r-idle", env).filter((e) => e.type === "timeout").map((e) => e.kind);
  expect(kinds).toEqual(["inactivity"]);
});

test.skipIf(!posixGroups)("grandchildren that ignore SIGTERM are SIGKILLed before the wrapper returns", async () => {
  const pidFile = join(work, "stubborn.pid");
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, FAKE_STUBBORN_PID_FILE: pidFile });
  const code = await runWorker({ runId: "r-stubborn", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env, echo: () => undefined, timeoutMs: 600, graceMs: 100 });
  expect(code).toBe(124);
  const child = Number(readFileSync(pidFile, "utf8").trim());
  expect(await waitFor(() => { try { process.kill(child, 0); return false; } catch { return true; } }, 3000)).toBe(true);
});

test("a worker that survives the kill still ends with the timeout code instead of staying running", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, FAKE_SLEEP: "30" });
  const signals: string[] = [];
  const started = Date.now();
  try {
    const report = await runWorkerDetailed({
      runId: "r-unkillable", cli: "agy", model: "gemini-flash", promptFile, cwd: work, env, echo: () => undefined,
      timeoutMs: 300, graceMs: 100, killTree: (_pid, signal) => { signals.push(signal); return true; },
    });
    expect([report.code, report.outcome]).toEqual([124, "timeout"]);
    expect(Date.now() - started).toBeLessThan(300 + 100 + HARD_DEADLINE_MARGIN_MS + 5000);
    expect(signals.slice(0, 2)).toEqual(["SIGTERM", "SIGKILL"]);
    const sum = summarize("r-unkillable", readEvents("r-unkillable", env));
    expect([sum.state, sum.exitCode]).toEqual(["timeout", 124]);
  } finally {
    const pid = readEvents("r-unkillable", env)[0]?.pid;
    if (typeof pid === "number") killProcessTree(pid, "SIGKILL");
  }
});

test("codex gets --output-last-message when a result file is given", () => {
  const inv = buildInvocation({ cli: "codex", model: "gpt-5-5", prompt: "p", resultFile: "/r/result.txt" }, { codexProfileExists: () => false });
  expect(inv.argv).toEqual(["codex", "exec", "--model", "gpt-5-5", "--dangerously-bypass-approvals-and-sandbox", "--output-last-message", "/r/result.txt", "-"]);
});

test("cleanAnswer drops hook lines and the token footer", () => {
  expect(cleanAnswer(["hook: Stop", "the answer", "line 2", "", "hook: Stop Completed", "tokens used", "20,404"])).toBe("the answer\nline 2");
  expect(cleanAnswer(["only", "Tokens: 12"])).toBe("only");
  expect(cleanAnswer(["hook: x"])).toBe("");
  expect(boundResult("x".repeat(9000)).length).toBe(8000);
});

test("a successful worker carries its answer in the exit event and result.txt", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir });
  const report = await runWorkerDetailed({ runId: "r-result", cli: "claude", model: "claude-haiku-5-5", promptFile, cwd: work, env, echo: () => undefined });
  const spans = filterTraceSpans({ subagent: "r-result" }, state.stateDir);
  expect(spans).toHaveLength(1);
  expect(spans[0].status).toBe("ok");
  expect(JSON.stringify(spans)).not.toContain("do the thing");
  expect(report.result).toBe("out from claude");
  const sum = summarize("r-result", readEvents("r-result", env));
  expect(sum.result).toBe("out from claude");
  expect(readFileSync(join(runDir("r-result", env), "result.txt"), "utf8").trim()).toBe("out from claude");
});

test("opt-in turn diff captures the full redacted worker changes under its span", async () => {
  const repo = mkTmp("diff-repo");
  const worker = makeFakes();
  const payload = join(worker.dir, "content.txt");
  const home = mkTmp("diff-home");
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, HOME: home } });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(repo, "tracked.txt"), "before\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "initial");
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const keyBody = pem.trim().split("\n").slice(1, -1);
  writeFileSync(payload, `${"ordinary content for a long diff\n".repeat(500)}password=secret-value-123\n${pem}end-marker\n`);
  writeFileSync(join(worker.dir, "agy"), '#!/bin/sh\ncp "$DIFF_CONTENT" tracked.txt\necho done\n');
  chmodSync(join(worker.dir, "agy"), 0o755);
  const env = worker.env({ HOME: home, HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_TURN_DIFF: "1", DIFF_CONTENT: payload });
  const report = await runWorkerDetailed({ runId: "r-diff", cli: "agy", model: "gemini-flash", promptFile, cwd: repo, env, echo: () => undefined });
  expect(report.outcome).toBe("done");
  const spans = filterTraceSpans({ subagent: "r-diff" }, state.stateDir);
  expect(spans).toHaveLength(1);
  const diff = readFileSync(join(runDir("r-diff", env), `${spans[0]!.id}.diff`), "utf8");
  expect(diff).toContain("+end-marker");
  expect(diff).toContain("[REDACTED]");
  expect(diff).not.toContain("secret-value-123");
  expect(keyBody.length).toBeGreaterThan(0);
  for (const line of keyBody) expect(diff).not.toContain(line);
  expect(diff).not.toContain("[TRUNCATED]");
});

test("telemetryOwned suppresses worker-run telemetry emission and --telemetry-owned parses without swallowing adjacent flags", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir });
  const report = await runWorkerDetailed({ runId: "r-owned", cli: "claude", model: "claude-haiku-5-5", promptFile, cwd: work, env, echo: () => undefined, telemetryOwned: true });
  expect(report.outcome).toBe("done");
  const line = buildLine({ env, cmd: async () => ({ code: 0, stdout: "", stderr: "" }), bin: "/tmp/herdr-jev" }, {
    runId: "r-owned", name: "n", cli: "codex", model: "luna", effort: null, cwd: work, promptFile,
    host: "background", paneId: null, tab: null, status: "queued", session: null, createdAt: 1,
    lingerSec: 30, timeoutSec: null, inactivitySec: null, telemetryOwned: true, generation: 1,
  }, false);
  expect(line).toContain("--telemetry-owned");
  const cliEnv = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1", FAKE_EXIT: "0" });
  const code = await panesMain(["panes", "start", "--run", "r-cli-owned", "--cli", "codex", "--model", "gpt-5-5", "--prompt-file", promptFile, "--cwd", work, "--host", "background", "--telemetry-owned", "--session", "s-owned"], cliEnv);
  expect(code).toBe(0);
});
