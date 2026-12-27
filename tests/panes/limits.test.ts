import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createTestStateDir } from "../helpers";
import { appendEvent, eventsFile, readEvents, runDir, stateRoot, summarize } from "../../src/panes/events";
import { processCmd } from "../../src/panes/host";
import * as manager from "../../src/panes/manager";
import { main } from "../../src/panes/cli";
import * as workerRun from "../../src/panes/worker-run";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const base = createTestStateDir();
const state = { stateDir: base.stateDir };
const work = mkTmp("limits");
const env = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_BIN: "/opt/fake/herdr-jev", ...extra });
const log = () => readFileSync(fakes.log, "utf8").split("\n").filter(Boolean);
const hcRuns = () => log().filter((l) => l.startsWith("hc run")).length;
const ctxFor = (e: NodeJS.ProcessEnv): manager.Ctx => ({ env: e, cmd: (argv, o) => processCmd(argv, o) });
let counter = 0;
const id = () => `jevtest-lim${++counter}`;
const input = (extra: Partial<manager.StartInput> = {}): manager.StartInput => ({ runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc", ...extra });
const finish = (runId: string, e: NodeJS.ProcessEnv) => appendEvent(runId, { type: "exit", code: 0, outcome: "done", tail: "ok" }, e);
const registry = (e: NodeJS.ProcessEnv) => JSON.parse(readFileSync(join(stateRoot(e), "panes", "registry.json"), "utf8"));

beforeEach(() => {
  writeFileSync(fakes.log, "");
  state.stateDir = mkTmp("limits-state");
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

test("hc children of one parent are capped at 3 by default; the 4th is queued with no pane and starts when a sibling ends", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const ids = [id(), id(), id(), id()];
  const results = [];
  for (const runId of ids) results.push(await manager.start(ctx, input({ runId, parent: "t1" })));
  expect(results.map((r) => r.status)).toEqual(["started", "started", "started", "queued"]);
  expect(results[3]!.paneId).toBeNull();
  expect(hcRuns()).toBe(3);
  finish(ids[0]!, e);
  expect(await manager.pump(ctx)).toEqual([ids[3]]);
  expect(hcRuns()).toBe(4);
  expect(manager.resolveEntry(ctx, ids[3]!)!.paneId).toMatch(/^t\d+$/);
});

test("the cap is per parent, runs without a parent share their own group, and --max-children changes it", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const started = async (extra: Partial<manager.StartInput>) => (await manager.start(ctx, input(extra))).status;
  expect([await started({ parent: "t1", maxChildren: 1 }), await started({ parent: "t1", maxChildren: 1 })]).toEqual(["started", "queued"]);
  expect(await started({ parent: "t2", maxChildren: 1 })).toBe("started");
  expect([await started({ maxChildren: 2 }), await started({ maxChildren: 2 }), await started({ maxChildren: 2 })]).toEqual(["started", "started", "queued"]);
});

test("HERDR_JEV_MAX_CHILDREN sets the default cap and an invalid value falls back to 3", async () => {
  const ctx = ctxFor(env({ HERDR_JEV_MAX_CHILDREN: "1" }));
  expect([(await manager.start(ctx, input({ parent: "t1" }))).status, (await manager.start(ctx, input({ parent: "t1" }))).status]).toEqual(["started", "queued"]);
  const loose = ctxFor(env({ HERDR_JEV_MAX_CHILDREN: "many" }));
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await manager.start(loose, input({ parent: "t9" }))).status);
  expect(statuses).toEqual(["started", "started", "started", "queued"]);
});

test("the hc cap never reaches registry.json as a global max and leaves the other hosts' ceiling alone", async () => {
  const e = env({ HERDR_PANE_ID: "p-origin" });
  const ctx = ctxFor(e);
  const hcStatuses = [];
  for (let i = 0; i < 2; i++) hcStatuses.push((await manager.start(ctx, input({ parent: "t1", maxChildren: 1 }))).status);
  expect(hcStatuses).toEqual(["started", "queued"]);
  const visible = [];
  for (let i = 0; i < 4; i++) visible.push((await manager.start(ctx, input({ host: "herdr" }))).status);
  expect(visible).toEqual(["started", "started", "started", "queued"]);
  expect(registry(e).max).toBeUndefined();
});

test.skipIf(process.platform === "win32")("a queued hc child is launched by the pump its sibling's worker line runs when it ends", async () => {
  const e = env({ HERDR_JEV_BIN: join(process.cwd(), "bin", "herdr-jev.js") });
  process.env.FAKE_HC_EXEC = "1";
  process.env.FAKE_SLEEP = "1";
  try {
    const ctx = ctxFor(e);
    const first = id();
    const second = id();
    const common = { cli: "agy" as const, model: "gemini-flash", parent: "t1", maxChildren: 1 };
    expect((await manager.start(ctx, input({ runId: first, ...common }))).status).toBe("started");
    expect((await manager.start(ctx, input({ runId: second, ...common }))).status).toBe("queued");
    expect(summarize(second, readEvents(second, e)).state).toBe("queued");
    expect(await waitFor(() => summarize(second, readEvents(second, e)).state === "done", 20_000)).toBe(true);
    expect(summarize(first, readEvents(first, e)).state).toBe("done");
    expect(hcRuns()).toBe(2);
  } finally {
    delete process.env.FAKE_HC_EXEC;
    delete process.env.FAKE_SLEEP;
  }
}, 30_000);

test("depth 1 and 2 are accepted, 3 is refused with no pane, terminal, registry entry or events", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const first = await manager.start(ctx, input());
  expect(first).toMatchObject({ status: "started", depth: 1 });
  const second = await manager.start(ctx, input({ parentDepth: 1 }));
  expect(second).toMatchObject({ status: "started", depth: 2 });
  const runId = id();
  const before = log().length;
  const refused = await manager.start(ctx, input({ runId, parentDepth: 2 }));
  expect(refused).toMatchObject({ runId, status: "failed", host: "hc", paneId: null, reason: "depth", limit: 2, depth: 3 });
  expect(log().length).toBe(before);
  expect(existsSync(runDir(runId, e))).toBe(false);
  expect(Object.keys(registry(e).entries)).not.toContain(runId);
});

test("the depth ceiling applies to every host", async () => {
  const e = env({ HERDR_PANE_ID: "p-origin" });
  const ctx = ctxFor(e);
  for (const host of ["herdr", "tmux", "background", "ghostty"] as const) {
    const result = await manager.start(ctx, input({ host, parentDepth: 2 }));
    expect(result).toMatchObject({ status: "failed", reason: "depth", limit: 2, depth: 3, paneId: null });
  }
  expect(log().filter((l) => /^(herdr|tmux) /.test(l))).toEqual([]);
  expect(manager.list(ctx)).toEqual([]);
});

test("depth comes from --parent-depth, else HERDR_JEV_DEPTH, else 0, and the ceiling from --max-depth or HERDR_JEV_MAX_DEPTH", async () => {
  const alone = () => input({ parent: id() });
  expect(await manager.start(ctxFor(env({ HERDR_JEV_DEPTH: "1" })), alone())).toMatchObject({ status: "started", depth: 2 });
  expect(await manager.start(ctxFor(env({ HERDR_JEV_DEPTH: "2" })), alone())).toMatchObject({ status: "failed", reason: "depth", depth: 3 });
  expect(await manager.start(ctxFor(env({ HERDR_JEV_DEPTH: "2" })), { ...alone(), parentDepth: 0 })).toMatchObject({ status: "started", depth: 1 });
  expect(await manager.start(ctxFor(env({ HERDR_JEV_DEPTH: "2" })), { ...alone(), maxDepth: 3 })).toMatchObject({ status: "started", depth: 3 });
  expect(await manager.start(ctxFor(env({ HERDR_JEV_DEPTH: "2", HERDR_JEV_MAX_DEPTH: "3" })), alone())).toMatchObject({ status: "started", depth: 3 });
  expect(await manager.start(ctxFor(env({ HERDR_JEV_DEPTH: "x", HERDR_JEV_MAX_DEPTH: "y" })), alone())).toMatchObject({ status: "started", depth: 1 });
  expect(await manager.start(ctxFor(env()), { ...alone(), maxDepth: 0 })).toMatchObject({ status: "failed", reason: "depth", limit: 0 });
});

test("the worker line carries HERDR_JEV_DEPTH with the child's depth", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const runId = id();
  await manager.start(ctx, input({ runId, parentDepth: 1 }));
  const entry = manager.resolveEntry(ctx, runId)!;
  expect(entry.depth).toBe(2);
  expect(manager.buildLine(ctx, entry, false)).toMatch(/HERDR_JEV_DEPTH=2 '?[^ ]*herdr-jev'? worker-run/);
  expect(log().find((l) => l.startsWith("hc run"))).toContain("HERDR_JEV_DEPTH=2");
  expect(manager.buildLine(ctx, { ...entry, depth: undefined }, false)).not.toContain("HERDR_JEV_DEPTH");
});

test("restart keeps the parent, the depth and the cap of the run", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const runId = id();
  await manager.start(ctx, input({ runId, name: "rest", parent: "t4", parentDepth: 1, maxChildren: 2 }));
  const restarted = await manager.restart(ctx, "rest", true);
  expect(restarted.ok).toBe(true);
  expect(manager.resolveEntry(ctx, restarted.runId!)).toMatchObject({ parent: "t4", depth: 2, maxChildren: 2, host: "hc" });
});

test("the worker records its depth in the start event and hands the same value to the CLI it runs", async () => {
  const bin = mkTmp("depth-bin");
  const out = join(bin, "depth.txt");
  writeFileSync(join(bin, "codex"), `#!/bin/sh\nprintf '%s' "$HERDR_JEV_DEPTH" > "${out}"\ncat >/dev/null\nexit 0\n`);
  chmodSync(join(bin, "codex"), 0o755);
  const promptFile = join(work, "depth-prompt.txt");
  writeFileSync(promptFile, "task");
  const e = { ...env({ HERDR_JEV_DEPTH: "2" }), PATH: `${bin}${delimiter}${fakes.env().PATH}` };
  const code = await workerRun.runWorker({ runId: "lim-depth", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: e, echo: () => undefined });
  expect(code).toBe(0);
  expect(readFileSync(out, "utf8")).toBe("2");
  const events = readEvents("lim-depth", e);
  expect(events.find((x) => x.type === "start")!.depth).toBe(2);
  expect(summarize("lim-depth", events).depth).toBe(2);
  const plain = fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir });
  await workerRun.runWorker({ runId: "lim-nodepth", cli: "agy", model: "gemini-flash", promptFile, cwd: work, env: plain, echo: () => undefined });
  expect(summarize("lim-nodepth", readEvents("lim-nodepth", plain)).depth).toBeNull();
});

test("cli: panes start prints depth, refuses depth 3 with exit 1, and validates the limit flags", async () => {
  const e = env();
  const flags = ["panes", "start", "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "x", "--cwd", work];
  const okRun = await capture(() => main([...flags, "--parent-depth", "1"], e));
  expect(okRun.code).toBe(0);
  expect(JSON.parse(okRun.stdout.trim())).toMatchObject({ status: "started", depth: 2 });
  const refused = await capture(() => main([...flags, "--parent-depth", "2"], e));
  expect(refused.code).toBe(1);
  const json = JSON.parse(refused.stdout.trim());
  expect(json).toMatchObject({ status: "failed", reason: "depth", limit: 2, depth: 3, paneId: null, host: "hc" });
  expect(existsSync(eventsFile(json.runId, e))).toBe(false);
  const raised = await capture(() => main([...flags, "--parent-depth", "2", "--max-depth", "3"], e));
  expect(JSON.parse(raised.stdout.trim())).toMatchObject({ status: "started", depth: 3 });
  const queued = await capture(() => main([...flags, "--parent", "t5", "--max-children", "1"], e));
  expect(JSON.parse(queued.stdout.trim()).status).toBe("started");
  const waiting = await capture(() => main([...flags, "--parent", "t5", "--max-children", "1"], e));
  expect(waiting.code).toBe(0);
  expect(JSON.parse(waiting.stdout.trim())).toMatchObject({ status: "queued", paneId: null });
  for (const bad of [["--parent-depth", "-1"], ["--max-children", "0"], ["--max-depth", "two"]]) {
    expect((await capture(() => main([...flags, ...bad], e))).code).toBe(2);
  }
});
