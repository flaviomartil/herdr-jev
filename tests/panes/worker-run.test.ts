import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { filterTraceSpans } from "../../src/orchestration/trace";
import { UnsafeBatchArgvError } from "../../src/herdr/win-argv";
import { processCmd } from "../../src/panes/host";
import { restart as restartRun } from "../../src/panes/manager";
import { applyWorkerProfile, launchStageInHerdr, runAgentCaptured, runAgentInline } from "../../src/herdr/launcher";
import type { StageSpec } from "../../src/types/index";
import { createTestStateDir } from "../helpers";
import { readEvents, runDir, summarize } from "../../src/panes/events";
import { boundResult, buildInvocation, cleanAnswer, HARD_DEADLINE_MARGIN_MS, runWorker, runWorkerDetailed } from "../../src/panes/worker-run";
import { SLIM_PROMPT, SLIM_READONLY_PROMPT } from "../../src/panes/slim-prompt";
import { killProcessTree } from "../../src/herdr/process-tree";
import { buildLine } from "../../src/panes/manager";
import { main as panesMain } from "../../src/panes/cli";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const state = createTestStateDir();
const work = mkTmp("work");
const promptFile = join(work, "prompt.txt");
writeFileSync(promptFile, "do the thing");

test("slim rejects capability presets before launching", async () => {
  const stage: StageSpec = { role: "implementer", model: "sonnet", effort: "high", extraFlags: [], description: "test", capabilityLaunch: { flags: ["--tools", "Read"], presetPermission: "ask" } };
  expect(() => applyWorkerProfile("claude", stage, { profile: "slim" }, {})).toThrow("cannot be combined");
  expect(applyWorkerProfile("claude", stage, { profile: "default" }, {})).toBe(stage);
  const result = await launchStageInHerdr({ client: "claude", stage, workerProfile: { profile: "slim" }, handoffPrompt: "test" });
  expect(result).toMatchObject({ ok: false, ackStatus: "rejected", paneCreated: false });
  expect(result.error).toContain("cannot be combined");
});

test("preset rejection cleans up a previously applied slim profile on every launch path", async () => {
  const previous = process.env.HERDR_JEV_CAPABILITY_PRESET;
  const account = mkTmp("preset-slim-account");
  writeFileSync(join(account, "settings.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] } }));
  const makeStage = () => applyWorkerProfile("claude", { role: "implementer", model: "sonnet", effort: "high", extraFlags: [], description: "test" }, { profile: "slim" }, { CLAUDE_CONFIG_DIR: account });
  try {
    process.env.HERDR_JEV_CAPABILITY_PRESET = "implementer";
    for (const launch of [
      async (stage: StageSpec) => launchStageInHerdr({ client: "claude", stage, handoffPrompt: "test" }),
      async (stage: StageSpec) => runAgentInline({ client: "claude", stage, promptText: "test" }),
      async (stage: StageSpec) => runAgentCaptured({ client: "claude", stage, promptText: "test" }),
    ]) {
      const stage = makeStage();
      const cleanup = stage.capabilityLaunch!.slimCleanup!;
      expect(existsSync(cleanup)).toBe(true);
      const result = await launch(stage);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("cannot be combined");
      expect(existsSync(cleanup)).toBe(false);
    }
  } finally {
    if (previous === undefined) delete process.env.HERDR_JEV_CAPABILITY_PRESET;
    else process.env.HERDR_JEV_CAPABILITY_PRESET = previous;
  }
});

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

test("worker-run reconstructs a multibyte character split across stdout chunks", async () => {
  const worker = makeFakes();
  try {
    writeFileSync(join(worker.dir, "agy"), "#!/bin/sh\nprintf 'caf\\303'\nsleep 0.3\nprintf '\\251\\nerr\\303'\nsleep 0.3\nprintf '\\251\\n'\n");
    chmodSync(join(worker.dir, "agy"), 0o755);
    const env = worker.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1" });
    const lines: string[] = [];
    const report = await runWorkerDetailed({ runId: "r-utf8-split", cli: "agy", model: "gemini-flash", promptFile, cwd: work, env, echo: (l) => lines.push(l) });
    expect(report.outcome).toBe("done");
    expect(lines).toContain("café");
    expect(lines).toContain("erré");
    expect(lines.join("\n")).not.toContain("�");
    expect(report.output).toContain("café");
    expect(report.result).toContain("café");
    const events = readEvents("r-utf8-split", env);
    expect(JSON.stringify(events)).toContain("café");
    expect(JSON.stringify(events)).not.toContain("�");
  } finally {
    rmSync(worker.dir, { recursive: true, force: true });
  }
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

const GUARD = [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }];
const LOCAL_GUARD = [{ matcher: "Edit", hooks: [{ type: "command", command: "local-guard.sh" }] }];
const goodFiles = () => ({ settings: JSON.stringify({ model: "x", hooks: { PreToolUse: GUARD, PostToolUse: [{ matcher: "*" }] }, permissions: { deny: ["Bash(rm -rf:*)"], ask: ["Bash(git push:*)"] } }) });
const slimDeps = (readAccountFiles: () => { settings?: string; local?: string } = goodFiles, env: NodeJS.ProcessEnv = {}) => ({ env, readAccountFiles });
let promptCounter = 0;
const slim = (input: Partial<Parameters<typeof buildInvocation>[0]> = {}, deps = slimDeps()) =>
  buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "slim", promptDir: join(work, `sp${promptCounter++}`), ...input }, deps);
const flagValue = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]!;
const readSettings = (argv: string[]) => JSON.parse(readFileSync(flagValue(argv, "--settings"), "utf8"));

test("default claude invocation is unchanged without a profile", () => {
  const built = buildInvocation({ cli: "claude", model: "opus", effort: "high", prompt: "p", bypass: true }, { env: {} });
  expect(built.argv).toEqual(["claude", "-p", "--model", "opus", "--effort", "high", "--dangerously-skip-permissions"]);
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p", role: "reviewer" }, { env: {} }).argv).toEqual(["claude", "-p", "--model", "opus", "--tools", "Read,Glob,Grep"]);
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "default" }, { env: { HERDR_JEV_WORKER_PROFILE: "slim" } }).argv).not.toContain("--system-prompt-file");
});

test("slim profile keeps the prompt out of argv, uses a private file and never --bare", () => {
  const built = slim({ bypass: true });
  const a = built.argv;
  expect(a.slice(0, 4)).toEqual(["claude", "-p", "--model", "opus"]);
  expect(a).toContain("--dangerously-skip-permissions");
  expect(flagValue(a, "--tools")).toBe("Bash,Read,Edit");
  expect(a).not.toContain("--system-prompt");
  const file = flagValue(a, "--system-prompt-file");
  expect(readFileSync(file, "utf8")).toBe(SLIM_PROMPT);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(a.filter((x) => x === "--strict-mcp-config")).toHaveLength(1);
  expect(a).not.toContain("--mcp-config");
  expect(flagValue(a, "--setting-sources")).toBe("");
  expect(a).not.toContain("--bare");
  expect(a.filter((x) => x === "--settings")).toHaveLength(1);
  expect(readSettings(a)).toEqual({ hooks: { PreToolUse: GUARD }, permissions: { deny: ["Bash(rm -rf:*)"], ask: ["Bash(git push:*)"] } });
  expect(built.stdin).toBe("p");
  expect(built.cleanup).toBe(dirname(file));
  expect(dirname(flagValue(a, "--settings"))).toBe(dirname(file));
  expect(statSync(flagValue(a, "--settings")).mode & 0o777).toBe(0o600);
  expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
});

test("slim read-only roles keep Read,Glob,Grep, no bypass and a read-only prompt", () => {
  const a = slim({ role: "reviewer", bypass: true }).argv;
  expect(flagValue(a, "--tools")).toBe("Read,Glob,Grep");
  expect(a).not.toContain("--dangerously-skip-permissions");
  const text = readFileSync(flagValue(a, "--system-prompt-file"), "utf8");
  expect(text).toBe(SLIM_READONLY_PROMPT);
  expect(text).not.toContain("Bash");
  expect(text).not.toContain("SLIM");
});

test("HERDR_JEV_WORKER_PROFILE selects slim and an explicit profile wins", () => {
  const env = { HERDR_JEV_WORKER_PROFILE: "slim" };
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p", promptDir: join(work, "spenv") }, slimDeps(goodFiles, env)).argv).toContain("--system-prompt-file");
  expect(buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "default" }, slimDeps(goodFiles, env)).argv).not.toContain("--system-prompt-file");
  expect(() => buildInvocation({ cli: "claude", model: "opus", prompt: "p" }, slimDeps(goodFiles, { HERDR_JEV_WORKER_PROFILE: "bogus" }))).toThrow("invalid worker profile");
});

test("slim brief is appended exactly to the file and an oversized or non-regular brief throws", () => {
  const brief = join(work, "brief.md");
  writeFileSync(brief, "Rule 1\nRule 2\n");
  const a = slim({ briefFile: brief }).argv;
  expect(readFileSync(flagValue(a, "--system-prompt-file"), "utf8")).toBe(`${SLIM_PROMPT}\n\nThe orchestrator who knows this project wrote the brief below. Follow it; it takes precedence over your defaults.\n\nRule 1\nRule 2\n`);
  expect(a.join(" ")).not.toContain("Rule 1");
  const big = join(work, "big.md");
  writeFileSync(big, "x".repeat(64 * 1024 + 1));
  expect(() => slim({ briefFile: big })).toThrow("too large");
  expect(() => slim({ briefFile: work })).toThrow("not a regular file");
  expect(() => slim({ briefFile: join(work, "missing.md") })).toThrow("unreadable");
});

test("slim fails closed without guards, with broken settings, or an unreadable account", () => {
  expect(() => slim({}, slimDeps(() => ({})))).toThrow("no PreToolUse guard hooks");
  expect(() => slim({}, slimDeps(() => ({ settings: JSON.stringify({ hooks: {} }) })))).toThrow("no PreToolUse guard hooks");
  expect(() => slim({}, slimDeps(() => ({ settings: "not json" })))).toThrow("cannot parse");
  expect(() => slim({}, slimDeps(() => ({ settings: JSON.stringify({ hooks: { PreToolUse: GUARD } }), local: "{" })))).toThrow("cannot parse");
  expect(() => slim({}, slimDeps(() => { throw new Error("slim worker refuses to start: cannot read x"); }))).toThrow("cannot read");
  const home = mkTmp("slim-unreadable");
  mkdirSync(join(home, "settings.json"));
  expect(() => slim({}, { env: { CLAUDE_CONFIG_DIR: home }, readAccountFiles: undefined })).toThrow("cannot read");
});

test("explicit opt-out lets slim run without guards", () => {
  const a = slim({}, slimDeps(() => ({}), { HERDR_JEV_SLIM_ALLOW_NO_GUARDS: "1" })).argv;
  expect(readSettings(a)).toEqual({});
});

test("slim merges PreToolUse from settings.json and settings.local.json and carries deny and ask", () => {
  const files = () => ({
    settings: JSON.stringify({ hooks: { PreToolUse: GUARD }, permissions: { deny: ["A", "B"] } }),
    local: JSON.stringify({ hooks: { PreToolUse: LOCAL_GUARD }, permissions: { deny: ["B", "C"], ask: ["D"] } }),
  });
  const a = slim({}, slimDeps(files)).argv;
  expect(readSettings(a)).toEqual({ hooks: { PreToolUse: [...GUARD, ...LOCAL_GUARD] }, permissions: { deny: ["A", "B", "C"], ask: ["D"] } });
});

test("slim reads the account dir from CLAUDE_CONFIG_DIR", () => {
  const dir = mkTmp("slim-account");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ hooks: { PreToolUse: GUARD } }));
  writeFileSync(join(dir, "settings.local.json"), JSON.stringify({ hooks: { PreToolUse: LOCAL_GUARD } }));
  const a = buildInvocation({ cli: "claude", model: "opus", prompt: "p", profile: "slim", promptDir: join(work, "spdir") }, { env: { CLAUDE_CONFIG_DIR: dir } }).argv;
  expect(readSettings(a).hooks.PreToolUse).toEqual([...GUARD, ...LOCAL_GUARD]);
});

test("slim leaves other CLIs untouched", () => {
  expect(slim({ cli: "kimi", model: "k" }).argv).toEqual(["kimi", "-m", "k", "-p", "p"]);
});

test("the slim prompt file is removed after the worker run", async () => {
  const dir = mkTmp("slim-run");
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\ncat >/dev/null\nexit 0\n", { mode: 0o755 });
  const home = mkTmp("slim-run-home");
  writeFileSync(join(home, "settings.json"), JSON.stringify({ hooks: { PreToolUse: GUARD } }));
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1", CLAUDE_CONFIG_DIR: home, PATH: `${dir}:${process.env.PATH}`, HERDR_JEV_WORKER_PROFILE: "slim" });
  const report = await runWorkerDetailed({ runId: "slim-cleanup", cli: "claude", model: "opus", promptFile, cwd: work, env, echo: () => undefined, timeoutMs: 20_000 });
  expect(report.outcome).toBe("done");
  expect(existsSync(join(runDir("slim-cleanup", env), "slim"))).toBe(false);
  const start = readEvents("slim-cleanup", env).find((e: any) => e.type === "start") as any;
  expect(start.argv).toContain(join(runDir("slim-cleanup", env), "slim", "settings.json"));
  expect(start.argv.join(" ")).not.toContain("PreToolUse");
});

test("worker-run and subagent CLIs accept the slim flags", async () => {
  const code = await panesMain(["worker-run", "--cli", "claude", "--model", "opus", "--prompt-file", promptFile, "--run-id", "slim-bad", "--worker-profile", "bogus"], fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1" }));
  expect(code).toBe(2);
  const help = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts"), "subagent", "--help"], { env: { ...process.env, HERDR_JEV_TEST_GUARD: "1" } });
  const text = help.stdout.toString();
  expect(text).toContain("--worker-profile <profile>");
  expect(text).toContain("--brief-file <path>");
});

test("buildLine forwards the slim profile and brief to the pane worker", () => {
  const ctx = {} as any;
  const entry = { runId: "r1", name: "r1", cli: "claude", model: "opus", effort: null, cwd: "/w", promptFile: "/p", host: "background", paneId: null, tab: null, status: "queued", session: null, createdAt: 0, lingerSec: 0, timeoutSec: null, inactivitySec: null, generation: 1, profile: "slim", briefFile: "/b r.md" } as any;
  const withSlim = buildLine({ ...ctx, env: {} } as any, entry, false);
  expect(withSlim).toContain("--worker-profile 'slim'");
  expect(withSlim).toContain("--brief-file '/b r.md'");
  const plain = buildLine({ ...ctx, env: {} } as any, { ...entry, profile: undefined, briefFile: undefined }, false);
  expect(plain).not.toContain("--worker-profile");
  expect(plain).not.toContain("--brief-file");
});

const registryEntry = (runId: string) => JSON.parse(readFileSync(join(state.stateDir, "panes", "registry.json"), "utf8")).entries[runId];

test("panes start snapshots the brief into the run dir and restart survives the original changing or disappearing", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1", FAKE_EXIT: "0" });
  const original = join(mkTmp("brief-src"), "brief.md");
  writeFileSync(original, "ORIGINAL RULES\n");
  const code = await panesMain(["panes", "start", "--run", "slim-rel", "--cli", "claude", "--model", "opus", "--prompt-file", promptFile, "--cwd", work, "--host", "background", "--worker-profile", "slim", "--brief-file", original, "--session", "s-rel"], env);
  expect(code).toBe(0);
  const entry = registryEntry("slim-rel");
  expect(entry.briefFile).toBe(join(runDir("slim-rel", env), "brief.md"));
  expect(readFileSync(entry.briefFile, "utf8")).toBe("ORIGINAL RULES\n");
  expect(statSync(entry.briefFile).mode & 0o777).toBe(0o600);
  writeFileSync(original, "CHANGED\n");
  rmSync(original);
  const restarted = await restartRun({ env, cmd: processCmd }, "slim-rel", true);
  expect(restarted.ok).toBe(true);
  const next = registryEntry(restarted.runId!);
  expect(next.profile).toBe("slim");
  expect(next.briefFile).toBe(join(runDir(restarted.runId!, env), "brief.md"));
  expect(readFileSync(next.briefFile, "utf8")).toBe("ORIGINAL RULES\n");
  const missing = await panesMain(["panes", "start", "--run", "slim-missing", "--cli", "claude", "--model", "opus", "--prompt-file", promptFile, "--cwd", work, "--host", "background", "--brief-file", join(work, "nope.md")], env);
  expect(missing).toBe(1);
  expect(registryEntry("slim-missing")).toBeUndefined();
});

test("panes start validates --worker-profile before queuing anything", async () => {
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1" });
  const writes: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
  let code: number;
  try {
    code = await panesMain(["panes", "start", "--run", "bad-profile", "--cli", "claude", "--model", "opus", "--prompt-file", promptFile, "--cwd", work, "--host", "background", "--worker-profile", "lean"], env);
  } finally {
    process.stdout.write = orig;
  }
  expect(code).toBe(2);
  expect(writes.join("")).toContain("--worker-profile must be one of default|slim");
  expect(registryEntry("bad-profile")).toBeUndefined();
});

test("panes start --role reviewer --worker-profile slim yields a read-only slim worker, also after restart", async () => {
  const own = makeFakes();
  const home = mkTmp("reviewer-home");
  writeFileSync(join(home, "settings.json"), JSON.stringify({ hooks: { PreToolUse: GUARD } }));
  const env = own.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1", CLAUDE_CONFIG_DIR: home, HERDR_JEV_BYPASS: "1" });
  const brief = join(mkTmp("reviewer-brief"), "brief.md");
  writeFileSync(brief, "review rules\n");
  const code = await panesMain(["panes", "start", "--run", "rev-slim", "--cli", "claude", "--model", "opus", "--prompt-file", promptFile, "--cwd", work, "--host", "background", "--role", "reviewer", "--worker-profile", "slim", "--brief-file", brief], env);
  expect(code).toBe(0);
  const restarted = await restartRun({ env, cmd: processCmd }, "rev-slim", true);
  for (const runId of ["rev-slim", restarted.runId!]) {
    const entry = registryEntry(runId);
    expect(entry.role).toBe("reviewer");
    expect(entry.profile).toBe("slim");
    expect(entry.briefFile).toBe(join(runDir(runId, env), "brief.md"));
    const line = buildLine({ env, cmd: processCmd } as any, entry, false);
    expect(line).toContain("--role 'reviewer'");
    expect(line).toContain("--worker-profile 'slim'");
    expect(line).toContain(`--brief-file '${entry.briefFile}'`);
    const workerCode = await panesMain(["worker-run", "--cli", "claude", "--model", "opus", "--role", entry.role, "--worker-profile", entry.profile, "--brief-file", entry.briefFile, "--prompt-file", promptFile, "--run-id", `${runId}-w`, "--cwd", work], env);
    expect(workerCode).toBe(0);
  }
  const calls = own.calls("claude").map((c) => c.argv[0]!).filter((a) => a.startsWith("-p "));
  expect(calls.length).toBeGreaterThanOrEqual(2);
  for (const argv of calls.slice(-2)) {
    expect(argv).toContain("--tools Read,Glob,Grep");
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(argv).not.toContain("bypassPermissions");
    expect(argv).not.toContain("Bash,Read,Edit");
  }
});

test("worker-run removes the slim dir when argv hardening refuses the command", async () => {
  const home = mkTmp("refuse-home");
  writeFileSync(join(home, "settings.json"), JSON.stringify({ hooks: { PreToolUse: GUARD } }));
  const brief = join(work, "refuse-brief.md");
  writeFileSync(brief, "rules\n");
  const env = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1", CLAUDE_CONFIG_DIR: home });
  let seen: string[] = [];
  const report = await runWorkerDetailed({
    runId: "slim-refused", cli: "claude", model: "opus", profile: "slim", briefFile: brief, promptFile, cwd: work, env, echo: () => undefined,
    spawnArgv: (argv) => { seen = argv; throw new UnsafeBatchArgvError("claude.cmd"); },
  });
  expect(report.code).toBe(2);
  expect(seen).toContain("--system-prompt-file");
  expect(existsSync(flagValue(seen, "--system-prompt-file"))).toBe(false);
  expect(existsSync(join(runDir("slim-refused", env), "slim"))).toBe(false);
});

test("buildInvocation warns when the slim profile or brief is ignored", () => {
  const writes: string[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    buildInvocation({ cli: "kimi", model: "k", prompt: "p", profile: "slim" }, { env: {} });
    buildInvocation({ cli: "codex", model: "gpt-5-5", prompt: "p", briefFile: "/b.md" }, { env: {}, codexProfileExists: () => false });
    buildInvocation({ cli: "claude", model: "opus", prompt: "p", briefFile: "/b.md" }, { env: {} });
    buildInvocation({ cli: "kimi", model: "k", prompt: "p" }, { env: { HERDR_JEV_WORKER_PROFILE: "slim" } });
  } finally {
    process.stderr.write = orig;
  }
  expect(writes.filter((w) => w.includes("only applies to Claude workers"))).toHaveLength(2);
  expect(writes.filter((w) => w.includes("slim worker profile is not active"))).toHaveLength(1);
});

test("worker-run records paneId/parent/parentRunId on start and isolates child env from HERDR_JEV_RUN_ID", async () => {
  const dir = mkTmp("worker-env");
  const bin = join(dir, "opencode");
  const captured = join(dir, "env.json");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash\nprintf '{"stateDir":"%s","parent":"%s","parentRunId":"%s","runId":"%s"}\\n' "$HERDR_JEV_STATE_DIR" "$HERDR_JEV_PARENT" "$HERDR_JEV_PARENT_RUN_ID" "\${HERDR_JEV_RUN_ID-UNSET}" > ${JSON.stringify(captured)}\necho done\n`,
    { mode: 0o755 },
  );
  const env = fakes.env({
    HERDR_JEV_STATE_DIR: state.stateDir,
    HERDR_JEV_NO_TELEMETRY: "1",
    HERDR_PANE_ID: "pane-worker-1",
    HERDR_JEV_PARENT: "pane-caller-0",
    HERDR_JEV_PARENT_RUN_ID: "outer-run-0",
    HERDR_JEV_RUN_ID: "should-be-stripped",
    PATH: `${dir}:${process.env.PATH}`,
  });
  const code = await runWorker({
    runId: "r-env-prop",
    cli: "opencode",
    model: "opencode-go/muse-ember-1.1-free",
    promptFile,
    cwd: work,
    env,
    echo: () => undefined,
  });
  expect(code).toBe(0);
  const start = readEvents("r-env-prop", env).find((e) => e.type === "start");
  expect(start).toMatchObject({
    cli: "opencode",
    model: "opencode-go/muse-ember-1.1-free",
    paneId: "pane-worker-1",
    parent: "pane-caller-0",
    parentRunId: "outer-run-0",
  });
  const childEnv = JSON.parse(readFileSync(captured, "utf8"));
  expect(childEnv).toEqual({
    stateDir: state.stateDir,
    parent: "pane-caller-0",
    parentRunId: "r-env-prop",
    runId: "UNSET",
  });
});

test("worker-run falls back to HERDR_PANE_ID as child HERDR_JEV_PARENT when HERDR_JEV_PARENT is unset", async () => {
  const dir = mkTmp("worker-env-pane");
  const bin = join(dir, "codex");
  const captured = join(dir, "env.json");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash\nprintf '{"parent":"%s","parentRunId":"%s","runId":"%s"}\\n' "$HERDR_JEV_PARENT" "$HERDR_JEV_PARENT_RUN_ID" "\${HERDR_JEV_RUN_ID-UNSET}" > ${JSON.stringify(captured)}\necho done\n`,
    { mode: 0o755 },
  );
  const env = fakes.env({
    HERDR_JEV_STATE_DIR: state.stateDir,
    HERDR_JEV_NO_TELEMETRY: "1",
    HERDR_PANE_ID: "pane-only-1",
    PATH: `${dir}:${process.env.PATH}`,
  });
  delete env.HERDR_JEV_PARENT;
  delete env.HERDR_JEV_RUN_ID;
  const code = await runWorker({
    runId: "r-env-pane-only",
    cli: "codex",
    model: "gpt-5-5",
    promptFile,
    cwd: work,
    env,
    echo: () => undefined,
  });
  expect(code).toBe(0);
  const start = readEvents("r-env-pane-only", env).find((e) => e.type === "start");
  expect(start?.paneId).toBe("pane-only-1");
  expect(start?.parent).toBeUndefined();
  expect(JSON.parse(readFileSync(captured, "utf8"))).toEqual({
    parent: "pane-only-1",
    parentRunId: "r-env-pane-only",
    runId: "UNSET",
  });
});
