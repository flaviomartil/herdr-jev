import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestStateDir } from "../helpers";
import { appendEvent, readEvents, runDir, summarize } from "../../src/panes/events";
import { processCmd } from "../../src/panes/host";
import * as manager from "../../src/panes/manager";
import { main } from "../../src/panes/cli";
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
