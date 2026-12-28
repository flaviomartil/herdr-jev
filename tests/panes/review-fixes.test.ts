import { afterAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestStateDir } from "../helpers";
import { appendEvent, readEvents, runDir, summarize } from "../../src/panes/events";
import { processCmd } from "../../src/panes/host";
import * as manager from "../../src/panes/manager";
import { formatFailure, main } from "../../src/panes/cli";
import { buildDeclaredInvocation, parseCliSpec, SAFE_SESSION } from "../../src/panes/cli-spec";
import * as workerRun from "../../src/panes/worker-run";
import { makeFakes, mkTmp } from "./fakes";

const fakes = makeFakes();
const base = createTestStateDir();
const state = { stateDir: base.stateDir };
const work = mkTmp("review");
const env = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_BIN: "/opt/fake/herdr-jev", ...extra });
const log = () => readFileSync(fakes.log, "utf8").split("\n").filter(Boolean);
const hcRunLines = () => log().filter((l) => l.startsWith("hc run"));
const ctxFor = (e: NodeJS.ProcessEnv): manager.Ctx => ({ env: e, cmd: (argv, o) => processCmd(argv, o) });
const effectiveParent = (address: string) => readFileSync(join(fakes.dir, `hc.parent.${address}`), "utf8");
const alwaysSpec = { id: "meu-cli", command: "meu-cli", args: [], prompt: { mode: "stdin" }, resume: { args: ["--continue"] } };
let counter = 0;
const id = () => `jevtest-rev${++counter}`;
const hcInput = (extra: Partial<manager.StartInput> = {}): manager.StartInput => ({ runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc", ...extra });
const finish = (runId: string, e: NodeJS.ProcessEnv) => appendEvent(runId, { type: "exit", code: 0, outcome: "done", tail: "ok" }, e);

beforeEach(() => {
  writeFileSync(fakes.log, "");
  state.stateDir = mkTmp("review-state");
  process.env.HERDR_JEV_STATE_DIR = state.stateDir;
  process.env.PATH = fakes.env().PATH!;
  process.env.FAKE_LOG = fakes.log;
  process.env.FAKE_DIR = fakes.dir;
  delete process.env.HC_TERMINAL_ID;
});
afterAll(() => base.cleanup());

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const original = process.stdout.write.bind(process.stdout);
  let stdout = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await run(), stdout };
  } finally {
    process.stdout.write = original;
  }
}

const json = (out: { stdout: string }) => JSON.parse(out.stdout.trim());

test("a run without a parent is launched with --no-parent, so a pump inside a sibling's terminal does not adopt it", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const ids = [id(), id(), id(), id()];
  const results = [];
  for (const runId of ids) results.push(await manager.start(ctx, hcInput({ runId })));
  expect(results.map((r) => r.status)).toEqual(["started", "started", "started", "queued"]);
  for (const line of hcRunLines()) expect(line).toContain("--no-parent");
  finish(ids[0]!, e);
  process.env.HC_TERMINAL_ID = "t-sibling";
  try {
    expect(await manager.pump({ ...ctx, env: { ...e, HC_TERMINAL_ID: "t-sibling" } })).toEqual([ids[3]]);
  } finally {
    delete process.env.HC_TERMINAL_ID;
  }
  const address = manager.resolveEntry(ctx, ids[3]!)!.paneId!;
  expect(effectiveParent(address)).toBe("");
  expect(hcRunLines().at(-1)).toContain("--no-parent");
});

test("a run with a parent keeps --parent and never --no-parent", async () => {
  const e = env();
  const started = await manager.start(ctxFor(e), hcInput({ parent: "t4" }));
  expect(hcRunLines().at(-1)).toContain("--parent t4");
  expect(hcRunLines().at(-1)).not.toContain("--no-parent");
  expect(effectiveParent(started.paneId!)).toBe("t4");
});

test("a session id never starts with a dash, for the summary, the declared CLIs, codex, claude and the worker flag", async () => {
  for (const bad of ["-x", "--last", "-", ".hidden", "_x", "", "a b", "x".repeat(129)]) expect(SAFE_SESSION.test(bad)).toBe(false);
  for (const good of ["a", "0", "abc-123", "A.b_c-d", "x".repeat(128)]) expect(SAFE_SESSION.test(good)).toBe(true);
  const ev = (type: string, extra: Record<string, unknown> = {}) => ({ t: 1, type, ...extra }) as never;
  expect(summarize("s", [ev("start", { resume: "session", sessionId: "--x" })])).toMatchObject({ sessionId: null, resumable: false });
  expect(summarize("s", [ev("start", { resume: "session" }), ev("session", { sessionId: "-abc" })])).toMatchObject({ sessionId: null, resumable: false });
  const spec = { id: "meu-cli", command: "meu-cli", args: [], prompt: { mode: "stdin" as const }, resume: { args: ["--resume", "{session}"], sessionPattern: "id: (\\S+)" } };
  expect(() => buildDeclaredInvocation(spec, { prompt: "p", resume: { sessionId: "--flag" } })).toThrow("session id");
  expect(buildDeclaredInvocation(spec, { prompt: "p", resume: { sessionId: "ok-1" } }).argv).toEqual(["meu-cli", "--resume", "ok-1"]);
  expect(() => workerRun.buildInvocation({ cli: "codex", model: "gpt-5-5", prompt: "p", resume: { sessionId: "--last" } }, { codexProfileExists: () => false })).toThrow("session id");
  expect(() => workerRun.buildInvocation({ cli: "claude", model: "m", prompt: "p", resume: { sessionId: "-x" } })).toThrow("session id");
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    expect(await main(["worker-run", "--cli", "codex", "--model", "luna", "--prompt-file", "p.txt", "--run-id", "x", "--resume", "--session-id", "-x"])).toBe(2);
  } finally {
    process.stderr.write = stderr;
  }
});

const jevBin = join(process.cwd(), "bin", "herdr-jev.js");
function workerRunWith(runId: string, outputLines: string[], pattern: string, timeoutMs = 20_000) {
  const dir = mkTmp("capture");
  const script = join(dir, "meu-cli.sh");
  writeFileSync(script, `#!/bin/sh\ncat >/dev/null\n${outputLines.map((l) => `printf '%s\\n' '${l}'`).join("\n")}\nexit 0\n`);
  chmodSync(script, 0o755);
  const spec = { id: "meu-cli", command: script, args: [], prompt: { mode: "stdin" }, resume: { args: ["--resume", "{session}"], sessionPattern: pattern } };
  const prompt = join(dir, "prompt.txt");
  writeFileSync(prompt, "task");
  const e = env();
  const started = Date.now();
  const result = spawnSync(process.execPath, [jevBin, "worker-run", "--cli", "meu-cli", "--cli-spec", JSON.stringify(spec), "--prompt-file", prompt, "--run-id", runId, "--cwd", dir], { env: e, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
  return { result, elapsed: Date.now() - started, summary: summarize(runId, readEvents(runId, e)) };
}

test("a catastrophic session pattern cannot stall the worker: the capture is abandoned after one slow line and the run still ends", () => {
  const out = workerRunWith(id(), [...Array.from({ length: 100 }, () => "a".repeat(40) + "!"), "session id: late-1"], "^(a+)+$");
  expect(out.result.signal).toBeNull();
  expect(out.result.status).toBe(0);
  expect(out.summary).toMatchObject({ state: "done", sessionId: null, resumable: false });
  expect(out.elapsed).toBeLessThan(15_000);
}, 40_000);

test("the capture only reads the first 200 lines and the first 256 characters of each line", () => {
  const noise = Array.from({ length: 200 }, (_, i) => `noise ${i}`);
  const late = workerRunWith(id(), [...noise, "session id: too-late"], "session id: (\\S+)");
  expect(late.summary).toMatchObject({ state: "done", sessionId: null, resumable: false });
  const wide = workerRunWith(id(), ["x".repeat(260) + " session id: too-wide"], "session id: (\\S+)");
  expect(wide.summary.sessionId).toBeNull();
  const early = workerRunWith(id(), [...noise.slice(0, 199), "session id: in-time"], "session id: (\\S+)");
  expect(early.summary).toMatchObject({ sessionId: "in-time", resumable: true });
}, 60_000);

test("prompt.separator goes before the request in arg and flag modes and is refused for stdin or when malformed", () => {
  const base = { id: "meu-cli", command: "meu-cli", args: ["--base"] };
  const parse = (prompt: Record<string, unknown>) => parseCliSpec({ ...base, prompt });
  expect(parse({ mode: "arg", separator: "--" }).prompt).toEqual({ mode: "arg", separator: "--" });
  expect(buildDeclaredInvocation(parse({ mode: "arg", separator: "--" }), { prompt: "-dash request" }).argv).toEqual(["meu-cli", "--base", "--", "-dash request"]);
  expect(buildDeclaredInvocation(parse({ mode: "flag", flag: "--msg", separator: "--" }), { prompt: "-x" }).argv).toEqual(["meu-cli", "--base", "--msg", "--", "-x"]);
  expect(buildDeclaredInvocation(parse({ mode: "arg" }), { prompt: "-x" }).argv).toEqual(["meu-cli", "--base", "-x"]);
  expect(buildDeclaredInvocation(parse({ mode: "flag", flag: "--msg" }), { prompt: "hi" }).argv).toEqual(["meu-cli", "--base", "--msg", "hi"]);
  expect(() => parse({ mode: "stdin", separator: "--" })).toThrow("prompt.separator");
  expect(() => parse({ mode: "arg", separator: "" })).toThrow("prompt.separator");
  expect(() => parse({ mode: "arg", separator: 5 })).toThrow("prompt.separator");
  expect(() => parse({ mode: "arg", separator: "a\0b" })).toThrow("prompt.separator");
});

async function finishedRun(ctx: manager.Ctx, e: NodeJS.ProcessEnv, events: Record<string, unknown>[], extra: Partial<manager.StartInput> = {}): Promise<string> {
  const runId = id();
  await manager.start(ctx, hcInput({ runId, ...extra }));
  for (const ev of events) appendEvent(runId, ev as never, e);
  return runId;
}
const codexStart = (extra: Record<string, unknown> = {}) => ({ type: "start", pid: 0, pgid: 0, cli: "codex", resume: "session", sessionId: "019abc", ...extra });
const exitOk = { type: "exit", code: 0, outcome: "done", tail: "ok" };

test("a run that finished on another CLI after a failover is not resumable, and a plain run still is", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const plain = await finishedRun(ctx, e, [codexStart(), { type: "out", line: "x" }, exitOk]);
  expect(summarize(plain, readEvents(plain, e))).toMatchObject({ resumable: true, sessionId: "019abc" });
  const moved = await finishedRun(ctx, e, [codexStart(), { type: "failover", from: "codex", to: "claude", outcome: "quota" }, codexStart({ cli: "claude", sessionId: "11111111-2222" }), { type: "out", line: "x" }, exitOk]);
  expect(summarize(moved, readEvents(moved, e)).resumable).toBe(false);
  const refused = await manager.resume(ctx, { runId: moved, prompt: "next", host: "hc" });
  expect(refused).toMatchObject({ status: "failed", reason: "not_resumable", continuedFrom: moved });
  const sameCli = await finishedRun(ctx, e, [codexStart(), { type: "attempt", target: "codex", outcome: "retry", why: "x", attempt: 1 }, codexStart(), { type: "out", line: "x" }, exitOk]);
  expect(summarize(sameCli, readEvents(sameCli, e)).resumable).toBe(true);
  const endedAlone = await finishedRun(ctx, e, [codexStart(), { type: "failover", from: "codex", to: null, outcome: "quota" }, { type: "out", line: "x" }, exitOk]);
  expect(summarize(endedAlone, readEvents(endedAlone, e)).resumable).toBe(true);
  const mixed = await finishedRun(ctx, e, [codexStart(), codexStart({ cli: "agy" }), { type: "out", line: "x" }, exitOk]);
  expect(summarize(mixed, readEvents(mixed, e)).resumable).toBe(false);
});

const osc = (state: string, app: string) => `\x1b]7501;state=${state}:app=${app}\x1b\\`;
const sinkOf = () => {
  const written: string[] = [];
  return { written, isTTY: true, write: (text: string) => void written.push(text) };
};

test("a missing prompt file still ends the run with an exit event and the error status, never a bare working", async () => {
  const e = env({ HC_TERMINAL_ID: "t1" });
  const runId = id();
  const status = sinkOf();
  const code = await workerRun.runWorker({ runId, cli: "codex", model: "luna", promptFile: join(work, "missing-prompt.txt"), cwd: work, env: e, echo: () => undefined, agentStatus: status });
  expect(code).toBe(2);
  expect(summarize(runId, readEvents(runId, e))).toMatchObject({ state: "failed", exitCode: 2 });
  expect(summarize(runId, readEvents(runId, e)).tail).toContain("missing-prompt.txt");
  expect(status.written).toEqual([osc("working", "codex"), osc("error", "codex")]);
});

test("worker-run refusals that return 2 write an exit event and the error status", async () => {
  const e = env({ HC_TERMINAL_ID: "t1" });
  const stderr = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  const unreadable = id();
  const badSession = id();
  try {
    expect(await main(["worker-run", "--cli", "meu-cli", "--cli-spec", `@${join(work, "no-such-spec.json")}`, "--prompt-file", "p.txt", "--run-id", unreadable], e)).toBe(2);
    expect(await main(["worker-run", "--cli", "codex", "--model", "luna", "--prompt-file", "p.txt", "--run-id", badSession, "--resume", "--session-id", "-x"], e)).toBe(2);
  } finally {
    process.stderr.write = stderr;
  }
  for (const runId of [unreadable, badSession]) {
    expect(summarize(runId, readEvents(runId, e))).toMatchObject({ state: "failed", exitCode: 2 });
  }
  expect(summarize(unreadable, readEvents(unreadable, e)).tail).toContain("cli-spec");
  const status = sinkOf();
  workerRun.failEarly(id(), "claude", e, "boom", status);
  expect(status.written).toEqual([osc("error", "claude-code")]);
  const silent = sinkOf();
  workerRun.failEarly(id(), "claude", env(), "boom", silent);
  expect(silent.written).toEqual([]);
});

test("panes resume answers unknown_run for any invalid id instead of throwing", async () => {
  const e = env();
  const ctx = ctxFor(e);
  for (const bad of ["..", ".", "a/b", "", "x".repeat(65), "has space", "a\nb"]) {
    expect(await manager.resume(ctx, { runId: bad, prompt: "x", host: "hc" })).toMatchObject({ status: "failed", reason: "unknown_run" });
  }
  for (const bad of ["..", "."]) {
    const out = await capture(() => main(["panes", "resume", bad, "--prompt", "x"], e));
    expect(out.code).toBe(1);
    expect(json(out)).toMatchObject({ status: "failed", reason: "unknown_run", continuedFrom: bad });
  }
});

test("relative --cwd and --prompt-file are made absolute before the run is registered", async () => {
  const e = env();
  const dir = mkTmp("relative");
  writeFileSync(join(dir, "task.txt"), "from a relative file");
  const previous = process.cwd();
  process.chdir(dir);
  try {
    const out = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt-file", "task.txt", "--cwd", ".", "--max-children", "9"], e));
    expect(out.code).toBe(0);
    const entry = manager.resolveEntry(ctxFor(e), json(out).runId)!;
    expect(entry.promptFile).toBe(join(process.cwd(), "task.txt"));
    expect(entry.cwd).toBe(process.cwd());
    expect(hcRunLines().at(-1)).toContain(`--cwd ${process.cwd()}`);
    expect(hcRunLines().at(-1)).toContain(`--prompt-file '${join(process.cwd(), "task.txt")}'`);
    const original = json(out).runId as string;
    appendEvent(original, { type: "start", pid: 0, pgid: 0, cli: "codex", resume: "session", sessionId: "abc" } as never, e);
    appendEvent(original, { type: "out", line: "x" }, e);
    finish(original, e);
    const resumed = await capture(() => main(["panes", "resume", original, "--prompt-file", "task.txt", "--host", "hc", "--max-children", "9"], e));
    expect(json(resumed).status).toBe("started");
    expect(manager.resolveEntry(ctxFor(e), json(resumed).runId)!.promptFile).toBe(join(process.cwd(), "task.txt"));
  } finally {
    process.chdir(previous);
  }
});

test("every failure of panes start and panes resume uses the contract shape and a non-zero exit code", async () => {
  const e = env();
  const base = ["--host", "hc", "--cwd", work];
  const cases: { argv: string[]; reason?: string }[] = [
    { argv: ["start", ...base, "--model", "m", "--prompt", "x"] },
    { argv: ["start", ...base, "--cli", "bogus", "--prompt", "x"] },
    { argv: ["start", ...base, "--cli", "codex"] },
    { argv: ["start", ...base, "--cli", "codex", "--prompt", "x", "--role", "wizard"] },
    { argv: ["start", ...base, "--cli", "codex", "--prompt", "x", "--worker-profile", "huge"] },
    { argv: ["start", ...base, "--cli", "codex", "--prompt", "x", "--account", "not-declared"] },
    { argv: ["start", ...base, "--cli", "codex", "--prompt", "x", "--chain", "codex@a@b/luna"] },
    { argv: ["start", ...base, "--cli", "codex", "--prompt", "x", "--max-depth", "z"] },
    { argv: ["start", ...base, "--cli", "meu-cli", "--prompt", "x", "--cli-spec"], reason: "spec_invalid" },
    { argv: ["start", ...base, "--cli", "meu-cli", "--prompt", "x", "--cli-spec", JSON.stringify(alwaysSpec), "--account", "work"] },
    { argv: ["start", ...base, "--cli", "codex", "--prompt", "x", "--run", "Bad_Id"], reason: "run_id_invalid" },
    { argv: ["start", ...base, "--cli", "claude", "--prompt", "x", "--brief-file", join(work, "no-such-brief.md")] },
    { argv: ["resume", "--prompt", "x"] },
    { argv: ["resume", "some-run"] },
    { argv: ["resume", "some-run", "--prompt", "x", "--max-depth", "z"] },
  ];
  for (const item of cases) {
    const out = await capture(() => main(["panes", ...item.argv], e));
    expect(out.code).not.toBe(0);
    const body = json(out);
    expect(body).toMatchObject({ status: "failed", paneId: null });
    expect(typeof body.reason).toBe("string");
    expect(body.reason.length).toBeGreaterThan(0);
    expect(typeof body.error).toBe("string");
    if (item.reason) expect(body.reason).toBe(item.reason);
  }
  expect(hcRunLines()).toEqual([]);
});

const deadPid = () => Number(spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim());
const markFinished = (address: string) => writeFileSync(join(fakes.dir, `hc.finished.${address}`), "");
const workerStart = (extra: Record<string, unknown> = {}) => ({ type: "start", pid: process.pid, pgid: process.pid, wrapperPid: process.pid, cli: "codex", ...extra });
const exitOf = (runId: string, e: NodeJS.ProcessEnv) => readEvents(runId, e).filter((ev) => ev.type === "exit");

test("a worker whose terminal ended without an exit event is recorded as lost and frees its parent's slot", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await manager.start(ctx, hcInput({ parent: "t1" })));
  expect(runs.map((r) => r.status)).toEqual(["started", "started", "started", "queued"]);
  for (const r of runs.slice(0, 3)) appendEvent(r.runId, workerStart() as never, e);
  markFinished(runs[0]!.paneId!);
  expect(await manager.pump(ctx)).toEqual([runs[3]!.runId]);
  expect(exitOf(runs[0]!.runId, e)).toMatchObject([{ code: 1, outcome: "failed", lost: true }]);
  expect(summarize(runs[0]!.runId, readEvents(runs[0]!.runId, e))).toMatchObject({ state: "failed", exitCode: 1 });
  for (const r of runs.slice(1, 3)) expect(summarize(r.runId, readEvents(r.runId, e)).state).toBe("running");
  expect(hcRunLines().length).toBe(4);
});

test("only an explicit finished answer from hc get marks a run lost; not_found, errors, timeouts and unreadable output never do, nor a dead worker pid", async () => {
  const e = env();
  const base = ctxFor(e);
  const runs = [];
  for (let i = 0; i < 6; i++) {
    const r = await manager.start(base, hcInput({ parent: `t${10 + i}` }));
    appendEvent(r.runId, workerStart({ wrapperPid: i === 5 ? deadPid() : process.pid }) as never, e);
    runs.push(r);
  }
  const fresh = await manager.start(base, hcInput({ parent: "t30" }));
  const asked = (answer: { ok: boolean; stdout: string; stderr: string }): manager.Ctx => ({ ...base, cmd: async (argv, o) => (argv[0] === "hc" && argv[1] === "get" ? answer : processCmd(argv, o)) });
  const noneLost = () => runs.every((r) => exitOf(r.runId, e).length === 0) && exitOf(fresh.runId, e).length === 0;
  process.env.FAKE_PANE_GONE = "1";
  try {
    await manager.pump(base);
  } finally {
    delete process.env.FAKE_PANE_GONE;
  }
  expect(noneLost()).toBe(true);
  await manager.pump(asked({ ok: false, stdout: "", stderr: "boom" }));
  await manager.pump(asked({ ok: false, stdout: "", stderr: "timed out" }));
  await manager.pump(asked({ ok: true, stdout: "not json at all", stderr: "" }));
  await manager.pump(asked({ ok: true, stdout: JSON.stringify({ state: "unknown" }), stderr: "" }));
  await manager.pump(asked({ ok: true, stdout: JSON.stringify({ address: "t1" }), stderr: "" }));
  expect(noneLost()).toBe(true);
  await manager.pump(base);
  expect(noneLost()).toBe(true);
  expect(summarize(fresh.runId, readEvents(fresh.runId, e)).state).toBe("queued");
  markFinished(runs[2]!.paneId!);
  await manager.pump(base);
  expect(exitOf(runs[2]!.runId, e)).toMatchObject([{ outcome: "failed", lost: true }]);
  expect(runs.filter((r) => exitOf(r.runId, e).length > 0).length).toBe(1);
  expect(exitOf(fresh.runId, e)).toEqual([]);
});

test("a tmux or background run whose pane state is gone is never marked lost", async () => {
  const e = env({ TMUX: "/tmp/tmux-fake,1,0", TMUX_PANE: "%0" });
  const ctx = ctxFor(e);
  const tmuxRuns = [];
  for (let i = 0; i < 2; i++) {
    const r = await manager.start(ctx, hcInput({ host: "tmux" }));
    appendEvent(r.runId, workerStart() as never, e);
    tmuxRuns.push(r);
  }
  const noop = join(mkTmp("noop-bin"), "noop.sh");
  writeFileSync(noop, "#!/bin/sh\nexit 0\n");
  chmodSync(noop, 0o755);
  const bgEnv = { ...e, HERDR_JEV_BIN: noop };
  const background = await manager.start(ctxFor(bgEnv), hcInput({ host: "background" }));
  appendEvent(background.runId, workerStart() as never, e);
  await new Promise((r) => setTimeout(r, 300));
  await manager.pump(ctx);
  await manager.pump(ctxFor(bgEnv));
  for (const r of [...tmuxRuns, background]) expect(exitOf(r.runId, e)).toEqual([]);
  expect(summarize(background.runId, readEvents(background.runId, e)).state).toBe("running");
});

test("an exit that arrives after a lost one is the final state of the run", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const run = await manager.start(ctx, hcInput({ cli: "claude", model: "claude-haiku-5-5" }));
  appendEvent(run.runId, workerStart({ cli: "claude", resume: "session", sessionId: "33333333-cccc" }) as never, e);
  markFinished(run.paneId!);
  await manager.pump(ctx);
  expect(summarize(run.runId, readEvents(run.runId, e))).toMatchObject({ state: "failed", exitCode: 1 });
  appendEvent(run.runId, { type: "out", line: "late" }, e);
  appendEvent(run.runId, { type: "exit", code: 0, outcome: "done", tail: "late", result: "answer" }, e);
  expect(summarize(run.runId, readEvents(run.runId, e))).toMatchObject({ state: "done", exitCode: 0, result: "answer" });
});

test("panes status and panes resume reap a lost run instead of reporting running forever", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const lost = await manager.start(ctx, hcInput({ cli: "claude", model: "claude-haiku-5-5" }));
  appendEvent(lost.runId, workerStart({ cli: "claude", resume: "session", sessionId: "11111111-aaaa" }) as never, e);
  appendEvent(lost.runId, { type: "out", line: "partial" }, e);
  expect(summarize(lost.runId, readEvents(lost.runId, e)).state).toBe("running");
  markFinished(lost.paneId!);
  const status = json(await capture(() => main(["panes", "status", "--runs", lost.runId], e))).runs[0];
  expect(status).toMatchObject({ runId: lost.runId, state: "failed", exitCode: 1 });
  const stuck = await manager.start(ctx, hcInput({ cli: "claude", model: "claude-haiku-5-5" }));
  appendEvent(stuck.runId, workerStart({ cli: "claude", resume: "session", sessionId: "22222222-bbbb" }) as never, e);
  appendEvent(stuck.runId, { type: "out", line: "partial" }, e);
  markFinished(stuck.paneId!);
  const resumed = await manager.resume(ctx, { runId: stuck.runId, prompt: "go on", host: "hc", maxChildren: 9 });
  expect(resumed).toMatchObject({ status: "started", continuedFrom: stuck.runId });
  expect(exitOf(stuck.runId, e)).toMatchObject([{ lost: true }]);
  const running = await manager.start(ctx, hcInput({ cli: "claude", model: "claude-haiku-5-5" }));
  appendEvent(running.runId, workerStart({ cli: "claude" }) as never, e);
  expect((await manager.resume(ctx, { runId: running.runId, prompt: "x", host: "hc" })).reason).toBe("still_running");
  expect(json(await capture(() => main(["panes", "status", "--runs", running.runId], e))).runs[0].state).toBe("running");
});

test("a session id known up front only makes a run resumable once the CLI produced output or exited 0", () => {
  const ev = (type: string, extra: Record<string, unknown> = {}) => ({ t: 1, type, ...extra }) as never;
  const start = ev("start", { cli: "claude", resume: "session", sessionId: "11111111-aaaa" });
  expect(summarize("c", [start])).toMatchObject({ sessionId: "11111111-aaaa", resumable: false });
  expect(summarize("c", [start, ev("exit", { code: 137, outcome: "failed" })])).toMatchObject({ resumable: false });
  expect(summarize("c", [start, ev("exit", { code: 1, outcome: "failed", lost: true })])).toMatchObject({ resumable: false });
  expect(summarize("c", [start, ev("out", { line: "hello" })])).toMatchObject({ resumable: true });
  expect(summarize("c", [start, ev("exit", { code: 1, outcome: "failed" }), ev("out", { line: "x" })])).toMatchObject({ resumable: true });
  expect(summarize("c", [start, ev("exit", { code: 0, outcome: "done" })])).toMatchObject({ resumable: true });
  expect(summarize("c", [ev("start", { cli: "codex", resume: "session" }), ev("session", { sessionId: "019abc" })])).toMatchObject({ sessionId: "019abc", resumable: true });
  expect(summarize("c", [ev("start", { cli: "meu-cli", resume: "always" }), ev("exit", { code: 137, outcome: "failed" })])).toMatchObject({ resumable: true });
});

const expectFailure = (body: Record<string, unknown>, reason: string) => {
  expect(body).toMatchObject({ status: "failed", reason, paneId: null });
  expect(typeof body.message).toBe("string");
  expect((body.message as string).length).toBeGreaterThan(0);
  expect(body.error).toBe(body.message);
};

test("every refusal of the manager and of the arguments prints one failure shape with a fixed reason code", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const startArgs = (runId: string, extra: string[] = []) => ["panes", "start", "--run", runId, "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "x", "--cwd", work, "--max-children", "9", ...extra];
  const run = async (argv: string[]) => {
    const out = await capture(() => main(argv, e));
    expect(out.code).not.toBe(0);
    return json(out);
  };
  const depth = await run(startArgs(id(), ["--parent-depth", "2"]));
  expectFailure(depth, "depth");
  expect(depth).toMatchObject({ limit: 2, depth: 3, host: "hc" });
  const first = id();
  expect((await capture(() => main(startArgs(first), e))).code).toBe(0);
  const exists = await run(startArgs(first));
  expectFailure(exists, "run_exists");
  expect(exists.runId).toBe(first);
  expectFailure(await run(startArgs(id(), ["--cli-spec", "{}"])), "spec_invalid");
  expectFailure(await run(startArgs("Bad_Id")), "run_id_invalid");
  expectFailure(await run(["panes", "start", "--host", "hc", "--prompt", "x"]), "usage");
  expectFailure(await run(["panes", "start", "--host", "hc", "--cli", "codex", "--prompt", "x", "--max-depth", "z"]), "usage");
  expectFailure(await run(["panes", "resume", "--prompt", "x"]), "usage");
  const original = id();
  await manager.start(ctx, hcInput({ runId: original, parent: "t7" }));
  appendEvent(original, workerStart({ resume: "session", sessionId: "44444444-dddd" }) as never, e);
  expectFailure(await run(["panes", "resume", original, "--prompt", "x", "--host", "hc"]), "still_running");
  expectFailure(await run(["panes", "resume", "jevtest-no-such-run", "--prompt", "x"]), "unknown_run");
  const plain = id();
  await manager.start(ctx, hcInput({ runId: plain, parent: "t7" }));
  appendEvent(plain, { type: "start", pid: 0, pgid: 0, cli: "codex" } as never, e);
  finish(plain, e);
  expectFailure(await run(["panes", "resume", plain, "--prompt", "x", "--host", "hc"]), "not_resumable");
  appendEvent(original, { type: "out", line: "x" }, e);
  finish(original, e);
  const resumed = json(await capture(() => main(["panes", "resume", original, "--prompt", "x", "--host", "hc", "--max-children", "9"], e)));
  expect(resumed.status).toBe("started");
  const again = await run(["panes", "resume", original, "--prompt", "x", "--host", "hc"]);
  expectFailure(again, "already_continued");
  expect(again).toMatchObject({ continuedBy: resumed.runId, continuedFrom: original });
  const originalPath = process.env.PATH;
  process.env.PATH = mkTmp("no-hc-bin");
  try {
    expectFailure(await run(startArgs(id())), "hc_missing");
  } finally {
    process.env.PATH = originalPath;
  }
  const help = await capture(() => main(["panes", "--help"], e));
  for (const code of ["usage", "run_id_invalid", "depth", "hc_missing", "run_exists", "spec_invalid", "model_unavailable", "host_failed", "unknown_run", "still_running", "not_resumable", "already_continued"]) expect(help.stdout).toContain(code);
  const noModel: manager.Ctx = { ...ctx, resolveModel: () => { throw new Error("No configured model"); } };
  const missingModel = await manager.start(noModel, hcInput({ model: "" }));
  expectFailure(formatFailure(missingModel as never), "model_unavailable");
  const broken: manager.Ctx = { ...ctx, cmd: async (argv, o) => (argv[0] === "hc" && argv[1] === "run" ? { ok: false, stdout: "", stderr: "boom" } : processCmd(argv, o)) };
  const hostFailed = await manager.start(broken, hcInput());
  expectFailure(formatFailure(hostFailed as never), "host_failed");
});

test("the capture gives up once its total match time passes the budget, however short each attempt is", () => {
  const exec = (n: number) => {
    const began = performance.now();
    /^(?:a+)+$/.exec("a".repeat(n) + "!");
    return performance.now() - began;
  };
  let n = 14;
  while (n < 40 && exec(n) < 20) n += 1;
  expect(exec(n)).toBeLessThan(90);
  const slow = "a".repeat(n) + "!";
  const lines = [...Array.from({ length: 150 }, () => slow), "session id: too-late"];
  const out = workerRunWith(id(), lines, "^(?:a+)+$|session id: (\\S+)");
  expect(out.result.signal).toBeNull();
  expect(out.summary).toMatchObject({ state: "done", sessionId: null, resumable: false });
  expect(out.elapsed).toBeLessThan(15_000);
}, 60_000);

test("a capture that ends exactly at the 256 character cut is discarded, other captures near the cut are kept", () => {
  const filler = "f ".repeat(72);
  const atCut = workerRunWith(id(), [`${filler}session id: ${"a".repeat(100)}bcd`], "session id: (\\S+)");
  expect(atCut.summary).toMatchObject({ sessionId: null, resumable: false });
  const before = workerRunWith(id(), [`${filler}session id: ${"a".repeat(60)} ${"z".repeat(100)}`], "session id: (\\S+)");
  expect(before.summary).toMatchObject({ sessionId: "a".repeat(60), resumable: true });
  const whole = workerRunWith(id(), [`${filler}session id: ${"a".repeat(100)}`], "session id: (\\S+)");
  expect(whole.summary).toMatchObject({ sessionId: "a".repeat(100), resumable: true });
}, 60_000);

test("for a session known up front, stderr lines do not make the run resumable and the worker flags them", () => {
  const ev = (type: string, extra: Record<string, unknown> = {}) => ({ t: 1, type, ...extra }) as never;
  const start = ev("start", { cli: "claude", resume: "session", sessionId: "55555555-eeee" });
  expect(summarize("e", [start, ev("out", { line: "oops", stderr: true })])).toMatchObject({ resumable: false });
  expect(summarize("e", [start, ev("out", { line: "oops", stderr: true }), ev("exit", { code: 1, outcome: "failed" })])).toMatchObject({ resumable: false });
  expect(summarize("e", [start, ev("out", { line: "oops", stderr: true }), ev("out", { line: "answer" })])).toMatchObject({ resumable: true });
  expect(summarize("e", [start, ev("out", { line: "legacy line" })])).toMatchObject({ resumable: true });
  expect(summarize("e", [start, ev("out", { line: "oops", stderr: true }), ev("exit", { code: 0, outcome: "done" })])).toMatchObject({ resumable: true });
  const dir = mkTmp("streams");
  const script = join(dir, "meu-cli.sh");
  writeFileSync(script, "#!/bin/sh\ncat >/dev/null\necho from-stdout\necho from-stderr >&2\nexit 0\n");
  chmodSync(script, 0o755);
  const prompt = join(dir, "prompt.txt");
  writeFileSync(prompt, "task");
  const e = env();
  const runId = id();
  const spec = { id: "meu-cli", command: script, args: [], prompt: { mode: "stdin" } };
  const ran = spawnSync(process.execPath, [jevBin, "worker-run", "--cli", "meu-cli", "--cli-spec", JSON.stringify(spec), "--prompt-file", prompt, "--run-id", runId, "--cwd", dir], { env: e, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
  expect(ran.status).toBe(0);
  const outs = readEvents(runId, e).filter((x) => x.type === "out");
  expect(outs.find((x) => x.line === "from-stdout")?.stderr).toBeUndefined();
  expect(outs.find((x) => x.line === "from-stderr")?.stderr).toBe(true);
}, 40_000);
