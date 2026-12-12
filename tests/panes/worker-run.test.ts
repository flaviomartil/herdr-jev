import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestStateDir } from "../helpers";
import { readEvents, runDir, summarize } from "../../src/panes/events";
import { boundResult, buildInvocation, cleanAnswer, HARD_DEADLINE_MARGIN_MS, runWorker, runWorkerDetailed } from "../../src/panes/worker-run";
import { SLIM_PROMPT } from "../../src/panes/slim-prompt";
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
  expect(report.result).toBe("out from claude");
  const sum = summarize("r-result", readEvents("r-result", env));
  expect(sum.result).toBe("out from claude");
  expect(readFileSync(join(runDir("r-result", env), "result.txt"), "utf8").trim()).toBe("out from claude");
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

const slimDeps = (settings?: string, env: NodeJS.ProcessEnv = {}) => ({ env, readAccountSettings: () => settings });
const GUARD = [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }];

test("default claude invocation is unchanged without a profile", () => {
  const built = buildInvocation({ cli: "claude", model: "opus", effort: "high", prompt: "p", bypass: true }, { env: {} });
  expect(built.argv).toEqual(["claude", "-p", "--model", "opus", "--effort", "high", "--dangerously-skip-permissions"]);
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p", role: "reviewer" }, { env: {} }).argv).toEqual(["claude", "-p", "--model", "opus", "--tools", "Read,Glob,Grep"]);
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "default" }, { env: { HERDR_JEV_WORKER_PROFILE: "slim" } }).argv).not.toContain("--system-prompt");
});

test("slim profile adds the lean flags, copies PreToolUse verbatim and never uses --bare", () => {
  const settings = JSON.stringify({ model: "x", hooks: { PreToolUse: GUARD, PostToolUse: [{ matcher: "*" }] } });
  const built = buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "slim", bypass: true }, slimDeps(settings));
  const a = built.argv;
  expect(a.slice(0, 4)).toEqual(["claude", "-p", "--model", "opus"]);
  expect(a).toContain("--dangerously-skip-permissions");
  expect(a[a.indexOf("--tools") + 1]).toBe("Bash,Read,Edit");
  expect(a[a.indexOf("--system-prompt") + 1]).toBe(SLIM_PROMPT);
  expect(a).toContain("--strict-mcp-config");
  expect(a[a.indexOf("--setting-sources") + 1]).toBe("");
  expect(JSON.parse(a[a.indexOf("--settings") + 1]!)).toEqual({ hooks: { PreToolUse: GUARD } });
  expect(a).not.toContain("--bare");
  expect(built.stdin).toBe("p");
});

test("slim read-only roles keep Read,Glob,Grep and no bypass", () => {
  const a = buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "slim", role: "reviewer" }, slimDeps()).argv;
  expect(a[a.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
  expect(a).not.toContain("--dangerously-skip-permissions");
});

test("HERDR_JEV_WORKER_PROFILE selects slim and an explicit profile wins", () => {
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p" }, slimDeps(undefined, { HERDR_JEV_WORKER_PROFILE: "slim" })).argv).toContain("--system-prompt");
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "default" }, slimDeps(undefined, { HERDR_JEV_WORKER_PROFILE: "slim" })).argv).not.toContain("--system-prompt");
  expect(() => buildInvocation({ cli: "claude", model: "opus", prompt: "p" }, slimDeps(undefined, { HERDR_JEV_WORKER_PROFILE: "bogus" }))).toThrow("invalid worker profile");
});

test("slim brief is appended exactly and an oversized brief throws", () => {
  const brief = join(work, "brief.md");
  writeFileSync(brief, "Rule 1\nRule 2\n");
  const a = buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "slim", briefFile: brief }, slimDeps()).argv;
  expect(a[a.indexOf("--system-prompt") + 1]).toBe(`${SLIM_PROMPT}\n\nThe orchestrator who knows this project wrote the brief below. Follow it; it takes precedence over your defaults.\n\nRule 1\nRule 2\n`);
  const big = join(work, "big.md");
  writeFileSync(big, "x".repeat(64 * 1024 + 1));
  expect(() => buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "slim", briefFile: big }, slimDeps())).toThrow("too large");
});

test("slim passes empty settings when the account has none or no PreToolUse", () => {
  const settingsOf = (raw?: string) => { const a = buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "slim" }, slimDeps(raw)).argv; return a[a.indexOf("--settings") + 1]; };
  expect(settingsOf(undefined)).toBe("{}");
  expect(settingsOf("not json")).toBe("{}");
  expect(settingsOf(JSON.stringify({ hooks: {} }))).toBe("{}");
});

test("slim leaves other CLIs untouched", () => {
  const a = buildInvocation({ cli: "kimi", model: "k", prompt: "p", profile: "slim" }, slimDeps()).argv;
  expect(a).toEqual(["kimi", "-m", "k", "-p", "p"]);
});

test("worker-run and subagent CLIs accept the slim flags", async () => {
  const code = await panesMain(["worker-run", "--cli", "claude", "--model", "opus", "--prompt-file", promptFile, "--run-id", "slim-bad", "--worker-profile", "bogus"], fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1" }));
  expect(code).toBe(2);
  const help = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "subagent", "--help"], { env: { ...process.env, HERDR_JEV_TEST_GUARD: "1" } });
  const text = help.stdout.toString();
  expect(text).toContain("--worker-profile <profile>");
  expect(text).toContain("--brief-file <path>");
});
