import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createTestStateDir } from "../helpers";
import { appendEvent, readEvents, runDir, summarize } from "../../src/panes/events";
import { resolveActiveModel } from "../../src/config/catalog";
import { processCmd } from "../../src/panes/host";
import * as manager from "../../src/panes/manager";
import { main } from "../../src/panes/cli";
import { runWorker } from "../../src/panes/worker-run";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const base = createTestStateDir();
const state = { stateDir: base.stateDir };
const work = mkTmp("amend");
const env = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_BIN: "/opt/fake/herdr-jev", ...extra });
const log = () => readFileSync(fakes.log, "utf8").split("\n").filter(Boolean);
const hcRunLines = () => log().filter((l) => l.startsWith("hc run"));
const ctxFor = (e: NodeJS.ProcessEnv): manager.Ctx => ({ env: e, cmd: (argv, o) => processCmd(argv, o) });
let counter = 0;
const id = () => `jevtest-amd${++counter}`;
const alwaysSpec = { id: "meu-cli", command: "meu-cli", args: [], prompt: { mode: "stdin" }, resume: { args: ["--continue"] } };

beforeEach(() => {
  writeFileSync(fakes.log, "");
  state.stateDir = mkTmp("amend-state");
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

const json = (out: { stdout: string }) => JSON.parse(out.stdout.trim());

test("panes start takes --prompt, --prompt-file, --cwd and --cli-spec values that begin with dashes", async () => {
  const e = env();
  const runId = id();
  const prompted = await capture(() => main(["panes", "start", "--run", runId, "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "--help explains X", "--cwd", work], e));
  expect(prompted.code).toBe(0);
  expect(json(prompted)).toMatchObject({ runId, status: "started" });
  expect(readFileSync(join(runDir(runId, e), "prompt.txt"), "utf8")).toBe("--help explains X");
  const second = id();
  const cwdOut = await capture(() => main(["panes", "start", "--run", second, "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "x", "--cwd", "--odd-dir"], e));
  expect(json(cwdOut).status).toBe("started");
  expect(hcRunLines().at(-1)).toContain(`--cwd ${resolve("--odd-dir")}`);
  const third = id();
  const fileOut = await capture(() => main(["panes", "start", "--run", third, "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt-file", "--odd-file.txt", "--cwd", work], e));
  expect(json(fileOut).status).toBe("started");
  expect(hcRunLines().at(-1)).toContain(`--prompt-file '${resolve("--odd-file.txt")}'`);
  const specOut = await capture(() => main(["panes", "start", "--run", id(), "--host", "hc", "--cli", "meu-cli", "--prompt", "x", "--cwd", work, "--cli-spec", "--not-json"], e));
  expect(specOut.code).toBe(1);
  expect(json(specOut)).toMatchObject({ status: "failed", reason: "spec_invalid" });
});

test("panes resume takes a --prompt that begins with dashes", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const original = id();
  await manager.start(ctx, { runId: original, cli: "meu-cli", cliSpecArg: JSON.stringify(alwaysSpec), model: "", prompt: "first", cwd: work, host: "hc" });
  appendEvent(original, { type: "start", pid: 0, pgid: 0, cli: "meu-cli", resume: "always" } as never, e);
  appendEvent(original, { type: "exit", code: 0, outcome: "done", tail: "ok" }, e);
  const out = await capture(() => main(["panes", "resume", original, "--prompt", "--help again", "--host", "hc"], e));
  expect(out.code).toBe(0);
  const result = json(out);
  expect(result).toMatchObject({ status: "started", continuedFrom: original });
  expect(readFileSync(join(runDir(result.runId, e), "prompt.txt"), "utf8")).toBe("--help again");
});

test("other flags still treat a following dashed item as a new flag", async () => {
  const e = env();
  const runId = id();
  const out = await capture(() => main(["panes", "start", "--run", runId, "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "x", "--cwd", work, "--yes", "--parent", "t3"], e));
  expect(json(out).status).toBe("started");
  expect(hcRunLines().at(-1)).toContain("--parent t3");
  expect(existsSync(runDir(runId, e))).toBe(true);
  expect(summarize(runId, readEvents(runId, e)).state).toBe("queued");
});

test("on the hc host a run without --parent takes HC_TERMINAL_ID as its parent for the terminal and for the cap", async () => {
  const e = env({ HC_TERMINAL_ID: "t5" });
  const ctx = ctxFor(e);
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await manager.start(ctx, { runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc" }));
  expect(results.map((r) => r.status)).toEqual(["started", "started", "started", "queued"]);
  expect(hcRunLines().length).toBe(3);
  for (const line of hcRunLines()) expect(line).toContain("--parent t5");
  expect(manager.resolveEntry(ctx, results[0]!.runId)!.parent).toBe("t5");
  const other = await manager.start(ctx, { runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc", parent: "t9" });
  expect(other.status).toBe("started");
  expect(hcRunLines().at(-1)).toContain("--parent t9");
  expect(hcRunLines().at(-1)).not.toContain("--parent t5");
});

test("without --parent and without HC_TERMINAL_ID the hc run has no --parent and shares the no-parent group; other hosts ignore HC_TERMINAL_ID", async () => {
  const bare = ctxFor(env());
  await manager.start(bare, { runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc" });
  expect(hcRunLines().at(-1)).not.toContain("--parent");
  const e = env({ HC_TERMINAL_ID: "t5", HERDR_PANE_ID: "p-origin" });
  const ctx = ctxFor(e);
  const runId = id();
  await manager.start(ctx, { runId, cli: "codex", model: "luna", prompt: "t", cwd: work, host: "herdr" });
  expect(manager.resolveEntry(ctx, runId)!.parent).toBeUndefined();
});

test("cli: panes start on hc reads the parent from HC_TERMINAL_ID", async () => {
  const e = env({ HC_TERMINAL_ID: "t6" });
  const out = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "x", "--cwd", work], e));
  expect(json(out).status).toBe("started");
  expect(hcRunLines().at(-1)).toContain("--parent t6");
});

const hcInput = (extra: Partial<manager.StartInput> = {}): manager.StartInput => ({ runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc", ...extra });
const statusOf = async (e: NodeJS.ProcessEnv, ...ids: string[]) => json(await capture(() => main(["panes", "status", "--runs", ids.join(",")], e))).runs;

test("panes status --runs reports the hc terminal address as paneId, null while queued and set once the pump launches it", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const first = await manager.start(ctx, hcInput({ parent: "t1", maxChildren: 1 }));
  const second = await manager.start(ctx, hcInput({ parent: "t1", maxChildren: 1 }));
  expect(first.paneId).toMatch(/^t\d+$/);
  expect(second.status).toBe("queued");
  const before = await statusOf(e, first.runId, second.runId);
  expect(before[0]).toMatchObject({ runId: first.runId, state: "queued", paneId: first.paneId });
  expect(before[1]).toMatchObject({ runId: second.runId, state: "queued", paneId: null });
  appendEvent(first.runId, { type: "exit", code: 0, outcome: "done", tail: "ok" }, e);
  expect(await manager.pump(ctx)).toEqual([second.runId]);
  const after = await statusOf(e, second.runId);
  expect(after[0].paneId).toBe(manager.resolveEntry(ctx, second.runId)!.paneId);
  expect(after[0].paneId).toMatch(/^t\d+$/);
});

test("the hc terminal address wins over a paneId the worker inherited, and other hosts record no pane event", async () => {
  const e = env({ HERDR_PANE_ID: "p-origin" });
  const ctx = ctxFor(e);
  const started = await manager.start(ctx, hcInput());
  appendEvent(started.runId, { type: "start", pid: 1, pgid: 1, cli: "codex", paneId: "p-origin" } as never, e);
  expect((await statusOf(e, started.runId))[0].paneId).toBe(started.paneId);
  const herdr = await manager.start(ctx, hcInput({ host: "herdr" }));
  expect(readEvents(herdr.runId, e).some((ev) => ev.type === "pane")).toBe(false);
  expect((await statusOf(e, herdr.runId))[0].paneId).toBeNull();
});

test("cli: --run accepts 1 to 64 lowercase letters, digits and dashes and refuses anything else before creating anything", async () => {
  const e = env();
  const args = (run: string | undefined) => ["panes", "start", ...(run === undefined ? ["--run"] : ["--run", run]), "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "x", "--cwd", work, "--max-children", "10"];
  for (const bad of ["Upper", "under_score", "dot.id", "has space", "a/b", "x".repeat(65), ""]) {
    const out = await capture(() => main(args(bad), e));
    expect(out.code).toBe(1);
    expect(json(out)).toMatchObject({ status: "failed", reason: "run_id_invalid" });
  }
  const bare = await capture(() => main(args(undefined), e));
  expect(json(bare)).toMatchObject({ status: "failed", reason: "run_id_invalid" });
  expect(hcRunLines()).toEqual([]);
  for (const good of ["a", "7", "-x", `jev-${"0".repeat(60)}`, "app-42-run"]) {
    const out = await capture(() => main(args(good), e));
    expect(out.code).toBe(0);
    expect(json(out)).toMatchObject({ runId: good, status: "started" });
  }
});

test("a repeated run id is refused as run_exists and leaves the first run untouched", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const runId = id();
  const first = await manager.start(ctx, hcInput({ runId, prompt: "original prompt" }));
  expect(first.status).toBe("started");
  const eventsBefore = readFileSync(join(runDir(runId, e), "events.jsonl"), "utf8");
  const registryBefore = readFileSync(join(state.stateDir, "panes", "registry.json"), "utf8");
  const runs = hcRunLines().length;
  const again = await manager.start(ctx, hcInput({ runId, prompt: "other prompt", name: "other" }));
  expect(again).toMatchObject({ runId, status: "failed", reason: "run_exists", paneId: null });
  expect(readFileSync(join(runDir(runId, e), "prompt.txt"), "utf8")).toBe("original prompt");
  expect(readFileSync(join(runDir(runId, e), "events.jsonl"), "utf8")).toBe(eventsBefore);
  expect(readFileSync(join(state.stateDir, "panes", "registry.json"), "utf8")).toBe(registryBefore);
  expect(hcRunLines().length).toBe(runs);
  const viaCli = await capture(() => main(["panes", "start", "--run", runId, "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "third", "--cwd", work], e));
  expect(viaCli.code).toBe(1);
  expect(json(viaCli)).toMatchObject({ runId, status: "failed", reason: "run_exists" });
  expect(readFileSync(join(runDir(runId, e), "prompt.txt"), "utf8")).toBe("original prompt");
  const spec = await manager.start(ctx, { runId, cli: "meu-cli", cliSpecArg: JSON.stringify(alwaysSpec), model: "", prompt: "x", cwd: work, host: "hc" });
  expect(spec.reason).toBe("run_exists");
  expect(existsSync(join(runDir(runId, e), "cli.json"))).toBe(false);
});

test("panes help documents --run and its format", async () => {
  const out = await capture(() => main(["panes", "--help"], env()));
  expect(out.stdout).toContain("[--run <id>]");
  expect(out.stdout).toContain("run_exists");
});

const noModel = (extra: Partial<manager.StartInput> = {}): manager.StartInput => ({ runId: id(), cli: "codex", model: "", prompt: "t", cwd: work, host: "hc", parent: `t${counter}`, ...extra });
const modelArg = (line: string) => /--model '?([^' ]+)'?/.exec(line)?.[1];

test("a native CLI without --model runs on the catalog model for the requested role, or for implementer by default", async () => {
  const e = env();
  const ctx = ctxFor(e);
  for (const cli of ["codex", "agy", "claude", "kimi", "opencode"] as const) {
    const started = await manager.start(ctx, noModel({ cli }));
    expect(started.status).toBe("started");
    const expected = resolveActiveModel(cli, "implementer", undefined).model;
    expect(manager.resolveEntry(ctx, started.runId)!.model).toBe(expected);
    expect(modelArg(hcRunLines().at(-1)!)).toBe(expected);
    expect(readEvents(started.runId, e).find((ev) => ev.type === "queued")!.model).toBe(expected);
  }
  const reviewer = await manager.start(ctx, noModel({ cli: "claude", role: "reviewer" }));
  expect(manager.resolveEntry(ctx, reviewer.runId)!.model).toBe(resolveActiveModel("claude", "reviewer", undefined).model);
  expect(resolveActiveModel("claude", "reviewer", undefined).model).not.toBe(resolveActiveModel("claude", "implementer", undefined).model);
});

test("an explicit --model wins over the catalog and an environment override of the catalog is honoured", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const explicit = await manager.start(ctx, noModel({ model: "luna" }));
  expect(manager.resolveEntry(ctx, explicit.runId)!.model).toBe("luna");
  process.env.HERDR_JEV_CODEX_IMPLEMENTER = "codex-pinned-model";
  try {
    const pinned = await manager.start(ctx, noModel());
    expect(manager.resolveEntry(ctx, pinned.runId)!.model).toBe("codex-pinned-model");
  } finally {
    delete process.env.HERDR_JEV_CODEX_IMPLEMENTER;
  }
});

test("when the catalog has no model for the CLI the run fails with model_unavailable and creates nothing", async () => {
  const e = env();
  const ctx: manager.Ctx = { ...ctxFor(e), resolveModel: () => { throw new Error("No configured model for codex/implementer"); } };
  const runId = id();
  const before = hcRunLines().length;
  const result = await manager.start(ctx, noModel({ runId }));
  expect(result).toMatchObject({ runId, status: "failed", reason: "model_unavailable", paneId: null });
  expect(result.message).toContain("codex");
  expect(result.message).toContain("--model");
  expect(hcRunLines().length).toBe(before);
  expect(existsSync(runDir(runId, e))).toBe(false);
  const empty: manager.Ctx = { ...ctxFor(e), resolveModel: () => "" };
  expect((await manager.start(empty, noModel())).reason).toBe("model_unavailable");
});

test("cli: panes start without --model starts a native CLI, and a declared CLI keeps --model optional", async () => {
  const e = env();
  const native = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "codex", "--prompt", "x", "--cwd", work, "--max-children", "9"], e));
  expect(native.code).toBe(0);
  expect(json(native).status).toBe("started");
  expect(modelArg(hcRunLines().at(-1)!)).toBe(resolveActiveModel("codex", "implementer", undefined).model);
  const role = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "claude", "--role", "reviewer", "--prompt", "x", "--cwd", work, "--max-children", "9"], e));
  expect(modelArg(hcRunLines().at(-1)!)).toBe(resolveActiveModel("claude", "reviewer", undefined).model);
  expect(json(role).status).toBe("started");
  const declared = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "meu-cli", "--cli-spec", JSON.stringify(alwaysSpec), "--prompt", "x", "--cwd", work, "--max-children", "9"], e));
  expect(json(declared).status).toBe("started");
  expect((await capture(() => main(["panes", "start", "--host", "hc", "--cli", "bogus", "--prompt", "x"], e))).code).toBe(2);
  expect((await capture(() => main(["panes", "start", "--host", "hc", "--prompt", "x"], e))).code).toBe(2);
});

test.skipIf(process.platform === "win32")("panes status --runs gives a distinct final state for done, failed, timeout and interrupted workers", async () => {
  const promptFile = join(work, "final-prompt.txt");
  writeFileSync(promptFile, "do the thing");
  const run = (runId: string, extra: Record<string, string>, options: { timeoutMs?: number } = {}) => {
    const e = env(extra);
    return { e, finished: runWorker({ runId, cli: "codex", model: "luna", promptFile, cwd: work, env: e, echo: () => undefined, timeoutMs: options.timeoutMs ?? 20_000, graceMs: 100 }) };
  };
  const done = id();
  const failed = id();
  const timedOut = id();
  const interrupted = id();
  const e = env();
  expect(await run(done, {}).finished).toBe(0);
  expect(await run(failed, { FAKE_EXIT: "3" }).finished).toBe(3);
  expect(await run(timedOut, { FAKE_SLEEP: "5" }, { timeoutMs: 300 }).finished).toBe(124);
  const live = run(interrupted, { FAKE_SLEEP: "5" });
  expect(await waitFor(() => summarize(interrupted, readEvents(interrupted, e)).pid !== null)).toBe(true);
  expect(summarize(interrupted, readEvents(interrupted, e)).state).toBe("running");
  process.emit("SIGTERM", "SIGTERM");
  expect(await live.finished).toBe(130);
  const runs = await statusOf(e, done, failed, timedOut, interrupted);
  expect(runs.map((r: { state: string }) => r.state)).toEqual(["done", "failed", "timeout", "interrupted"]);
  expect(runs.map((r: { exitCode: number }) => r.exitCode)).toEqual([0, 3, 124, 130]);
  expect(runs.map((r: { status: string | null }) => r.status)).toEqual(["idle", "error", "error", null]);
  expect(new Set(runs.map((r: { state: string }) => r.state)).size).toBe(4);
  const exits = [done, failed, timedOut, interrupted].map((runId) => readEvents(runId, e).find((ev) => ev.type === "exit")!.outcome);
  expect(exits).toEqual(["done", "failed", "timeout", "interrupted"]);
  const queued = id();
  await manager.start(ctxFor(e), hcInput({ runId: queued, parent: "t1", maxChildren: 1 }));
  expect((await statusOf(e, queued))[0].state).toBe("queued");
}, 60_000);
