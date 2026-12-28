import { afterAll, beforeEach } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { createTestStateDir } from "../helpers";
import { appendEvent } from "../../src/panes/events";
import { processCmd } from "../../src/panes/host";
import type * as manager from "../../src/panes/manager";
import { makeFakes, mkTmp } from "./fakes";

export async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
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

export const json = (out: { stdout: string }) => JSON.parse(out.stdout.trim());

export function panesSuite(prefix: string, runPrefix: string, statePrefix = `${prefix}-state`) {
  const fakes = makeFakes();
  const base = createTestStateDir();
  const state = { stateDir: base.stateDir };
  const work = mkTmp(prefix);
  const env = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_BIN: "/opt/fake/herdr-jev", ...extra });
  const log = () => readFileSync(fakes.log, "utf8").split("\n").filter(Boolean);
  const hcRunLines = () => log().filter((l) => l.startsWith("hc run"));
  const ctxFor = (e: NodeJS.ProcessEnv): manager.Ctx => ({ env: e, cmd: (argv, o) => processCmd(argv, o) });
  const finish = (runId: string, e: NodeJS.ProcessEnv) => appendEvent(runId, { type: "exit", code: 0, outcome: "done", tail: "ok" }, e);
  let counter = 0;
  const id = () => `jevtest-${runPrefix}${++counter}`;
  const count = () => counter;
  const input = (extra: Partial<manager.StartInput> = {}): manager.StartInput => ({ runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc", ...extra });
  beforeEach(() => {
    writeFileSync(fakes.log, "");
    state.stateDir = mkTmp(statePrefix);
    process.env.HERDR_JEV_STATE_DIR = state.stateDir;
    process.env.PATH = fakes.env().PATH!;
    process.env.FAKE_LOG = fakes.log;
    process.env.FAKE_DIR = fakes.dir;
  });
  afterAll(() => base.cleanup());
  return { fakes, base, state, work, env, log, hcRunLines, ctxFor, finish, id, count, input };
}
