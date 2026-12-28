import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createTestStateDir } from "../helpers";
import * as cliSpec from "../../src/panes/cli-spec";
import { appendEvent, readEvents, runDir, summarize } from "../../src/panes/events";
import type { RunEvent } from "../../src/panes/events";
import { processCmd } from "../../src/panes/host";
import * as manager from "../../src/panes/manager";
import { main } from "../../src/panes/cli";
import * as workerRun from "../../src/panes/worker-run";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const base = createTestStateDir();
const state = { stateDir: base.stateDir };
const work = mkTmp("resume");
const bin = mkTmp("resume-bin");
const promptFile = join(work, "prompt.txt");
writeFileSync(promptFile, "first task");
const script = join(bin, "meu-cli.sh");
writeFileSync(script, `#!/bin/sh
printf 'meu-cli %s\\n' "$*" >> "$FAKE_LOG"
if [ ! -t 0 ]; then in=$(cat); printf 'STDIN:%s\\n' "$in" >> "$FAKE_LOG"; fi
echo "session id: abc-123"
echo "session id: second-one"
exit 0
`);
chmodSync(script, 0o755);
writeFileSync(join(bin, "codex"), `#!/bin/sh
printf 'codex %s\\n' "$*" >> "$FAKE_LOG"
cat >/dev/null
echo "OpenAI Codex" >&2
echo "session id: 019b7c9e-6f3a-7d21-9c44-0a1b2c3d4e5f" >&2
echo "session id: 019zzzzz-later" >&2
echo "out from codex"
exit 0
`);
chmodSync(join(bin, "codex"), 0o755);
const env = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_BIN: "/opt/fake/herdr-jev", ...extra });
const log = () => readFileSync(fakes.log, "utf8").split("\n").filter(Boolean);
const ctxFor = (e: NodeJS.ProcessEnv): manager.Ctx => ({ env: e, cmd: (argv, o) => processCmd(argv, o) });
let counter = 0;
const id = () => `jevtest-res${++counter}`;
const spec = (extra: Record<string, unknown> = {}) => ({ id: "meu-cli", command: script, args: [], prompt: { mode: "stdin" }, ...extra });
const sessionSpec = () => spec({ resume: { args: ["--resume", "{session}"], sessionPattern: "session id: (\\S+)" } });
const resume = (ctx: manager.Ctx, input: manager.ResumeInput) => manager.resume(ctx, { host: "hc", ...input });
const alwaysSpec = () => spec({ resume: { args: ["--continue"] } });

beforeEach(() => {
  writeFileSync(fakes.log, "");
  state.stateDir = mkTmp("resume-state");
  process.env.HERDR_JEV_STATE_DIR = state.stateDir;
  process.env.PATH = fakes.env().PATH!;
  process.env.FAKE_LOG = fakes.log;
  process.env.FAKE_DIR = fakes.dir;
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

const ev = (type: string, extra: Record<string, unknown> = {}): RunEvent => ({ t: 1, type, ...extra }) as RunEvent;
const summary = (events: RunEvent[]) => summarize("r", events);

async function finished(ctx: manager.Ctx, e: NodeJS.ProcessEnv, start: Record<string, unknown>, extra: Partial<manager.StartInput> = {}): Promise<string> {
  const runId = id();
  await manager.start(ctx, { runId, name: runId, cli: "claude", model: "claude-haiku-5-5", prompt: "first task", cwd: work, host: "hc", ...extra });
  appendEvent(runId, { type: "start", pid: 0, pgid: 0, cli: extra.cli ?? "claude", ...start } as never, e);
  appendEvent(runId, { type: "exit", code: 0, outcome: "done", tail: "ok" }, e);
  return runId;
}

test("the summary reports sessionId, resumable, continuedFrom and continuedBy from the events", () => {
  expect(summary([ev("start", { cli: "x" })])).toMatchObject({ sessionId: null, resumable: false, continuedFrom: null, continuedBy: null });
  expect(summary([ev("start", { resume: "session", sessionId: "abc-1" }), ev("out", { line: "hi" })])).toMatchObject({ sessionId: "abc-1", resumable: true });
  expect(summary([ev("start", { resume: "session" })])).toMatchObject({ sessionId: null, resumable: false });
  expect(summary([ev("start", { resume: "session" }), ev("session", { sessionId: "late.id_2" })])).toMatchObject({ sessionId: "late.id_2", resumable: true });
  expect(summary([ev("start", { resume: "always" })])).toMatchObject({ sessionId: null, resumable: true });
  expect(summary([ev("start", { resume: "session" }), ev("session", { sessionId: "has space" })])).toMatchObject({ sessionId: null, resumable: false });
  expect(summary([ev("start", { sessionId: "abc" })]).resumable).toBe(false);
  expect(summary([ev("start", { resume: "session", sessionId: "old" }), ev("start", { resume: "session" })])).toMatchObject({ sessionId: null, resumable: false });
  expect(summary([ev("queued", { continuedFrom: "run-a" }), ev("start", {})]).continuedFrom).toBe("run-a");
  expect(summary([ev("start", {}), ev("exit", { code: 0 }), ev("continued", { by: "run-b" })]).continuedBy).toBe("run-b");
});

test("claude gets a worker generated --session-id, records it in the start event and is resumable", async () => {
  const e = env();
  const code = await workerRun.runWorker({ runId: "res-claude", cli: "claude", model: "claude-haiku-5-5", promptFile, cwd: work, env: e, echo: () => undefined });
  expect(code).toBe(0);
  const events = readEvents("res-claude", e);
  const start = events.find((x) => x.type === "start")!;
  expect(start.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  expect(start.resume).toBe("session");
  expect(log()[0]).toBe(`claude -p --session-id ${start.sessionId} --model claude-haiku-5-5 --dangerously-skip-permissions`);
  expect(summarize("res-claude", events)).toMatchObject({ sessionId: start.sessionId, resumable: true });
});

test("claude resume runs --resume with the original id and no new --session-id, for the default, slim and read-only forms", () => {
  const resumed = workerRun.buildInvocation({ cli: "claude", model: "claude-haiku-5-5", prompt: "p", resume: { sessionId: "abc-123" } });
  expect(resumed.argv).toEqual(["claude", "-p", "--resume", "abc-123", "--model", "claude-haiku-5-5", "--dangerously-skip-permissions"]);
  expect(resumed).toMatchObject({ stdin: "p", sessionId: "abc-123", resume: "session" });
  const readOnly = workerRun.buildInvocation({ cli: "claude", model: "m", prompt: "p", role: "reviewer", resume: { sessionId: "abc-123" } });
  expect(readOnly.argv).toEqual(["claude", "-p", "--resume", "abc-123", "--model", "m", "--tools", "Read,Glob,Grep"]);
  const slim = workerRun.buildInvocation({ cli: "claude", model: "m", prompt: "p", profile: "slim", resume: { sessionId: "abc-123" }, promptDir: mkTmp("slim") }, { env: { CLAUDE_CONFIG_DIR: mkTmp("slim-account"), HERDR_JEV_SLIM_ALLOW_NO_GUARDS: "1" } });
  expect(slim.argv.slice(0, 4)).toEqual(["claude", "-p", "--resume", "abc-123"]);
  expect(() => workerRun.buildInvocation({ cli: "claude", model: "m", prompt: "p", resume: {} })).toThrow("valid session id");
  expect(() => workerRun.buildInvocation({ cli: "claude", model: "m", prompt: "p", resume: { sessionId: "a b" } })).toThrow("valid session id");
  expect(workerRun.buildInvocation({ cli: "claude", model: "m", prompt: "p", sessionId: "fresh-1" }).argv.slice(0, 4)).toEqual(["claude", "-p", "--session-id", "fresh-1"]);
  expect(workerRun.buildInvocation({ cli: "claude", model: "m", prompt: "p" }).argv).not.toContain("--session-id");
});

test("codex reads the session id from the first session id line of its output and is resumable once it is known", async () => {
  const e = env({ PATH: `${bin}${delimiter}${fakes.env().PATH}` });
  const lines: string[] = [];
  const code = await workerRun.runWorker({ runId: "res-codex", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: e, echo: (l) => lines.push(l) });
  expect(code).toBe(0);
  const events = readEvents("res-codex", e);
  expect(events.find((x) => x.type === "start")).toMatchObject({ resume: "session" });
  expect(events.filter((x) => x.type === "session")).toEqual([expect.objectContaining({ sessionId: "019b7c9e-6f3a-7d21-9c44-0a1b2c3d4e5f" })]);
  expect(summarize("res-codex", events)).toMatchObject({ sessionId: "019b7c9e-6f3a-7d21-9c44-0a1b2c3d4e5f", resumable: true });
  expect(lines).toContain("session id: [REDACTED]");
});

test("codex resume uses exec resume with the plain model, and a profile or a read-only role has no confirmed resume form", async () => {
  const resumed = workerRun.buildInvocation({ cli: "codex", model: "gpt-5-5", effort: "low", prompt: "p", resultFile: "/tmp/out.txt", resume: { sessionId: "019a" } }, { codexProfileExists: () => false });
  expect(resumed.argv).toEqual(["codex", "exec", "resume", "-m", "gpt-5-5", "-c", 'model_reasoning_effort="low"', "--dangerously-bypass-approvals-and-sandbox", "--output-last-message", "/tmp/out.txt", "019a", "-"]);
  expect(resumed).toMatchObject({ stdin: "p", sessionId: "019a", resume: "session" });
  const noProfile = { codexProfileExists: () => false };
  expect(() => workerRun.buildInvocation({ cli: "codex", model: "gpt-5-5", prompt: "p", resume: {} }, noProfile)).toThrow("valid session id");
  expect(() => workerRun.buildInvocation({ cli: "codex", model: "luna", prompt: "p", resume: { sessionId: "019a" } }, { codexProfileExists: (n) => n === "luna" })).toThrow("profile or a read-only");
  expect(() => workerRun.buildInvocation({ cli: "codex", model: "gpt-5-5", role: "reviewer", prompt: "p", resume: { sessionId: "019a" } }, noProfile)).toThrow("profile or a read-only");
  expect(workerRun.buildInvocation({ cli: "codex", model: "luna", prompt: "p" }, { codexProfileExists: (n) => n === "luna" }).resume).toBeUndefined();
  expect(workerRun.buildInvocation({ cli: "codex", model: "gpt-5-5", role: "reader", prompt: "p" }, noProfile).resume).toBeUndefined();
  expect(workerRun.buildInvocation({ cli: "codex", model: "gpt-5-5", prompt: "p" }, noProfile).resume).toBe("session");
});

test("agy, kimi and opencode have no confirmed way to learn the session id, so they are never resumable", async () => {
  for (const cli of ["agy", "kimi", "opencode"]) {
    expect(workerRun.buildInvocation({ cli, model: "gemini-flash", prompt: "p" }).resume).toBeUndefined();
    expect(() => workerRun.buildInvocation({ cli, model: "gemini-flash", prompt: "p", resume: { sessionId: "abc" } })).toThrow(`resume is not supported for ${cli}`);
  }
  const e = env();
  await workerRun.runWorker({ runId: "res-agy", cli: "agy", model: "gemini-flash", promptFile, cwd: work, env: e, echo: () => undefined });
  expect(summarize("res-agy", readEvents("res-agy", e))).toMatchObject({ sessionId: null, resumable: false });
});

test("a declared CLI resumes always with plain resume args, or after capture when they use {session}", async () => {
  const e = env();
  await workerRun.runWorker({ runId: "res-always", cli: "meu-cli", cliSpec: cliSpec.parseCliSpec(alwaysSpec()), model: "", promptFile, cwd: work, env: e, echo: () => undefined });
  const always = readEvents("res-always", e);
  expect(always.find((x) => x.type === "start")).toMatchObject({ resume: "always" });
  expect(summarize("res-always", always)).toMatchObject({ resumable: true, sessionId: null });
  await workerRun.runWorker({ runId: "res-captured", cli: "meu-cli", cliSpec: cliSpec.parseCliSpec(sessionSpec()), model: "", promptFile, cwd: work, env: e, echo: () => undefined });
  const captured = readEvents("res-captured", e);
  expect(captured.find((x) => x.type === "start")).toMatchObject({ resume: "session" });
  expect(captured.filter((x) => x.type === "session").map((x) => x.sessionId)).toEqual(["abc-123"]);
  expect(summarize("res-captured", captured)).toMatchObject({ sessionId: "abc-123", resumable: true });
  await workerRun.runWorker({ runId: "res-none", cli: "meu-cli", cliSpec: cliSpec.parseCliSpec(spec()), model: "", promptFile, cwd: work, env: e, echo: () => undefined });
  expect(summarize("res-none", readEvents("res-none", e)).resumable).toBe(false);
  await workerRun.runWorker({ runId: "res-bad", cli: "meu-cli", cliSpec: cliSpec.parseCliSpec(spec({ resume: { args: ["--resume", "{session}"], sessionPattern: "(id: \\S+)" } })), model: "", promptFile, cwd: work, env: e, echo: () => undefined });
  expect(summarize("res-bad", readEvents("res-bad", e))).toMatchObject({ sessionId: null, resumable: false });
});

test("the declared resume argv is the normal argv plus resume.args with {session} replaced, before the prompt", () => {
  const parsed = cliSpec.parseCliSpec(spec({ args: ["run"], prompt: { mode: "arg" }, resume: { args: ["--resume", "{session}"], sessionPattern: "id (\\S+)" } }));
  expect(cliSpec.buildDeclaredInvocation(parsed, { prompt: "next", resume: { sessionId: "abc-123" } })).toMatchObject({ argv: [script, "run", "--resume", "abc-123", "next"], sessionId: "abc-123", resume: "session" });
  expect(() => cliSpec.buildDeclaredInvocation(parsed, { prompt: "next", resume: {} })).toThrow("session id");
  expect(() => cliSpec.buildDeclaredInvocation(parsed, { prompt: "next", resume: { sessionId: "a b" } })).toThrow("session id");
  expect(() => cliSpec.buildDeclaredInvocation(cliSpec.parseCliSpec(spec()), { prompt: "next", resume: {} })).toThrow("not declared");
  const plain = cliSpec.parseCliSpec(alwaysSpec());
  expect(cliSpec.buildDeclaredInvocation(plain, { prompt: "next", resume: {} }).argv).toEqual([script, "--continue"]);
});

test("resume refuses an unknown run, a running one, one without a resume form and one already continued, creating nothing", async () => {
  const e = env();
  const ctx = ctxFor(e);
  expect(await resume(ctx, { runId: "jevtest-nope", prompt: "x" })).toEqual({ status: "failed", reason: "unknown_run", continuedFrom: "jevtest-nope" });
  expect(await resume(ctx, { runId: "../etc", prompt: "x" })).toMatchObject({ reason: "unknown_run" });
  const running = id();
  await manager.start(ctx, { runId: running, cli: "claude", model: "m", prompt: "t", cwd: work, host: "hc" });
  appendEvent(running, { type: "start", pid: 0, pgid: 0, resume: "session", sessionId: "abc" }, e);
  expect(await resume(ctx, { runId: running, prompt: "x" })).toMatchObject({ status: "failed", reason: "still_running" });
  const queued = id();
  await manager.start(ctx, { runId: queued, cli: "claude", model: "m", prompt: "t", cwd: work, host: "hc", parent: "t1", maxChildren: 1 });
  const waiting = id();
  await manager.start(ctx, { runId: waiting, cli: "claude", model: "m", prompt: "t", cwd: work, host: "hc", parent: "t1", maxChildren: 1 });
  expect(await resume(ctx, { runId: waiting, prompt: "x" })).toMatchObject({ reason: "still_running" });
  const plain = await finished(ctx, e, {}, { cli: "agy", model: "gemini-flash" });
  expect(await resume(ctx, { runId: plain, prompt: "x" })).toMatchObject({ reason: "not_resumable" });
  const known = await finished(ctx, e, { resume: "session", sessionId: "abc-123" });
  const before = manager.list(ctx).length;
  const first = await resume(ctx, { runId: known, prompt: "again" });
  expect(first.status).toBe("started");
  const second = await resume(ctx, { runId: known, prompt: "again" });
  expect(second).toEqual({ status: "failed", reason: "already_continued", continuedFrom: known, continuedBy: (first as { runId: string }).runId });
  expect(manager.list(ctx).length).toBe(before + 1);
  const unfinishedSession = await finished(ctx, e, { resume: "session" });
  expect(await resume(ctx, { runId: unfinishedSession, prompt: "x" })).toMatchObject({ reason: "not_resumable" });
});

test("resume creates a new run with the same cli, model, effort, role, account, folder and spec, resumed on the original session", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const original = id();
  await manager.start(ctx, { runId: original, name: "orig", cli: "meu-cli", cliSpecArg: JSON.stringify(sessionSpec()), model: "m1", effort: "high", role: "reviewer", prompt: "first", cwd: work, host: "hc", timeoutSec: 99 });
  appendEvent(original, { type: "start", pid: 0, pgid: 0, cli: "meu-cli", resume: "session" }, e);
  appendEvent(original, { type: "session", sessionId: "abc-123" }, e);
  appendEvent(original, { type: "exit", code: 0, outcome: "done", tail: "" }, e);
  const result = await resume(ctx, { runId: original, prompt: "second task", parent: "t3" });
  expect(result).toMatchObject({ status: "started", host: "hc", continuedFrom: original, depth: 1 });
  const resumed = result as manager.StartResult & { continuedFrom: string };
  expect(resumed.runId).not.toBe(original);
  expect(resumed.paneId).toMatch(/^t\d+$/);
  const entry = manager.resolveEntry(ctx, resumed.runId)!;
  expect(entry).toMatchObject({ cli: "meu-cli", model: "m1", effort: "high", role: "reviewer", cwd: work, timeoutSec: 99, parent: "t3", resume: { sessionId: "abc-123", from: original } });
  expect(readFileSync(entry.promptFile, "utf8")).toBe("second task");
  expect(JSON.parse(readFileSync(entry.cliSpecFile!, "utf8"))).toEqual(sessionSpec());
  expect(entry.cliSpecFile).not.toBe(manager.resolveEntry(ctx, original)!.cliSpecFile);
  expect(manager.buildLine(ctx, entry, false)).toMatch(/--resume --session-id 'abc-123'/);
  expect(log().filter((l) => l.startsWith("hc run")).at(-1)).toContain("--resume --session-id 'abc-123'");
  expect(summarize(resumed.runId, readEvents(resumed.runId, e)).continuedFrom).toBe(original);
  expect(summarize(original, readEvents(original, e)).continuedBy).toBe(resumed.runId);
  expect(readEvents(original, e).filter((x) => x.type === "continued")).toEqual([expect.objectContaining({ by: resumed.runId })]);
  expect(readFileSync(manager.resolveEntry(ctx, original)!.promptFile, "utf8")).toBe("first");
});

test("two concurrent resumes of one run create exactly one continuation", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const original = await finished(ctx, e, { resume: "session", sessionId: "abc-123" });
  const results = await Promise.all([resume(ctx, { runId: original, prompt: "a" }), resume(ctx, { runId: original, prompt: "b" })]);
  expect(results.map((r) => r.status).sort()).toEqual(["failed", "started"]);
  expect(results.find((r) => r.status === "failed")).toMatchObject({ reason: "already_continued" });
  expect(readEvents(original, e).filter((x) => x.type === "continued").length).toBe(1);
});

test("the depth and children ceilings apply to resume, and a refused resume leaves the run resumable", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const original = await finished(ctx, e, { resume: "session", sessionId: "abc-123" });
  const before = manager.list(ctx).length;
  const refused = await resume(ctx, { runId: original, prompt: "x", parentDepth: 2 });
  expect(refused).toMatchObject({ status: "failed", reason: "depth", limit: 2, depth: 3, continuedFrom: original, paneId: null });
  expect(manager.list(ctx).length).toBe(before);
  expect(summarize(original, readEvents(original, e)).continuedBy).toBeNull();
  const holder = id();
  await manager.start(ctx, { runId: holder, cli: "codex", model: "m", prompt: "t", cwd: work, host: "hc", parent: "t8", maxChildren: 1 });
  const queued = await resume(ctx, { runId: original, prompt: "x", parent: "t8", maxChildren: 1 });
  expect(queued).toMatchObject({ status: "queued", paneId: null, continuedFrom: original });
  expect(summarize(original, readEvents(original, e)).continuedBy).toBe((queued as { runId: string }).runId);
  const missingHc = await resume({ env: e, cmd: async (argv) => (argv[0] === "hc" ? { ok: false, stdout: "", stderr: "spawn hc ENOENT" } : { ok: true, stdout: "", stderr: "" }) }, { runId: await finished(ctx, e, { resume: "session", sessionId: "zzz" }), prompt: "x" });
  expect(missingHc).toMatchObject({ status: "failed", reason: "hc_missing" });
});

test("cli: panes resume prints the start output plus continuedFrom, refuses with exit 1 and validates its input", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const original = await finished(ctx, e, { resume: "session", sessionId: "abc-123" });
  const out = await capture(() => main(["panes", "resume", original, "--prompt", "next", "--host", "hc", "--parent", "t2", "--max-children", "2"], e));
  expect(out.code).toBe(0);
  const json = JSON.parse(out.stdout.trim());
  expect(json).toMatchObject({ status: "started", host: "hc", continuedFrom: original, depth: 1 });
  expect(json.runId).toContain(original);
  expect(json.eventsFile).toContain(json.runId);
  expect(log().filter((l) => l.startsWith("hc run")).at(-1)).toContain("--parent t2");
  const again = await capture(() => main(["panes", "resume", original, "--prompt-file", promptFile], e));
  expect(again.code).toBe(1);
  expect(JSON.parse(again.stdout.trim())).toMatchObject({ status: "failed", reason: "already_continued", paneId: null, continuedFrom: original, continuedBy: json.runId });
  const unknown = await capture(() => main(["panes", "resume", "jevtest-missing", "--prompt", "x"], e));
  expect(unknown.code).toBe(1);
  expect(JSON.parse(unknown.stdout.trim()).reason).toBe("unknown_run");
  expect((await capture(() => main(["panes", "resume", original], e))).code).toBe(2);
  expect((await capture(() => main(["panes", "resume", "--prompt", "x"], e))).code).toBe(2);
  expect((await capture(() => main(["panes", "resume", original, "--prompt", "x", "--max-depth", "z"], e))).code).toBe(2);
  const status = await capture(() => main(["panes", "status", "--runs", `${original},${json.runId}`], e));
  const runs = JSON.parse(status.stdout.trim()).runs;
  expect(runs[0]).toMatchObject({ runId: original, sessionId: "abc-123", resumable: true, continuedBy: json.runId, continuedFrom: null });
  expect(runs[1]).toMatchObject({ runId: json.runId, continuedFrom: original, continuedBy: null });
});

test("cli: worker-run --resume applies the resume form and validates --session-id and its combinations", async () => {
  const e = env();
  const file = join(work, "resume-spec.json");
  writeFileSync(file, JSON.stringify(sessionSpec()));
  const flags = ["worker-run", "--cli", "meu-cli", "--cli-spec", `@${file}`, "--prompt-file", promptFile, "--cwd", work];
  expect(await main([...flags, "--run-id", "res-w1", "--resume", "--session-id", "abc-123"], e)).toBe(0);
  expect(log()[0]).toBe("meu-cli --resume abc-123");
  expect(readEvents("res-w1", e).find((x) => x.type === "start")).toMatchObject({ sessionId: "abc-123", resume: "session" });
  expect(await main([...flags, "--run-id", "res-w2", "--resume", "--session-id", "bad id"], e)).toBe(2);
  expect(await main([...flags, "--run-id", "res-w3", "--resume"], e)).toBe(2);
  expect(await main(["worker-run", "--cli", "claude", "--model", "m", "--prompt-file", promptFile, "--run-id", "res-w4", "--resume", "--session-id", "abc", "--failover"], e)).toBe(2);
});

test.skipIf(process.platform === "win32")("end to end: a declared CLI is started, captured and resumed through the hc terminal with the resume argv in the start event", async () => {
  const e = env({ HERDR_JEV_BIN: join(process.cwd(), "bin", "herdr-jev.js") });
  process.env.FAKE_HC_EXEC = "1";
  try {
    const ctx = ctxFor(e);
    const first = id();
    expect((await manager.start(ctx, { runId: first, cli: "meu-cli", cliSpecArg: JSON.stringify(sessionSpec()), model: "", prompt: "first", cwd: work, host: "hc" })).status).toBe("started");
    expect(await waitFor(() => summarize(first, readEvents(first, e)).state === "done")).toBe(true);
    expect(summarize(first, readEvents(first, e))).toMatchObject({ sessionId: "abc-123", resumable: true });
    const resumed = (await resume(ctx, { runId: first, prompt: "second" })) as manager.StartResult;
    expect(resumed.status).toBe("started");
    expect(await waitFor(() => summarize(resumed.runId, readEvents(resumed.runId, e)).state === "done")).toBe(true);
    const start = readEvents(resumed.runId, e).find((x) => x.type === "start")!;
    expect(start.argv).toEqual([script, "--resume", "abc-123"]);
    expect(start.sessionId).toBe("abc-123");
    expect(log()).toContain("meu-cli --resume abc-123");
    expect(log()).toContain("STDIN:second");
    expect(summarize(first, readEvents(first, e)).continuedBy).toBe(resumed.runId);
    expect(existsSync(join(runDir(resumed.runId, e), "cli.json"))).toBe(true);
  } finally {
    delete process.env.FAKE_HC_EXEC;
  }
});

test.skipIf(process.platform === "win32")("end to end: a claude run is resumed on its generated session id", async () => {
  const e = env({ HERDR_JEV_BIN: join(process.cwd(), "bin", "herdr-jev.js") });
  process.env.FAKE_HC_EXEC = "1";
  try {
    const ctx = ctxFor(e);
    const first = id();
    await manager.start(ctx, { runId: first, cli: "claude", model: "claude-haiku-5-5", prompt: "first", cwd: work, host: "hc" });
    expect(await waitFor(() => summarize(first, readEvents(first, e)).state === "done")).toBe(true);
    const sessionId = summarize(first, readEvents(first, e)).sessionId!;
    const resumed = (await resume(ctx, { runId: first, prompt: "second" })) as manager.StartResult;
    expect(await waitFor(() => summarize(resumed.runId, readEvents(resumed.runId, e)).state === "done")).toBe(true);
    expect(log()).toContain(`claude -p --resume ${sessionId} --model claude-haiku-5-5 --dangerously-skip-permissions`);
    expect(summarize(resumed.runId, readEvents(resumed.runId, e))).toMatchObject({ sessionId, resumable: true, continuedFrom: first });
  } finally {
    delete process.env.FAKE_HC_EXEC;
  }
});
