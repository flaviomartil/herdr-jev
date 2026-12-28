import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestStateDir } from "../helpers";
import { runWorkerFailover } from "../../src/failover/worker";
import * as workerRun from "../../src/panes/worker-run";
import type { AgentStatusSink } from "../../src/panes/worker-run";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const state = createTestStateDir();
const work = mkTmp("hcstatus");
const promptFile = join(work, "prompt.txt");
writeFileSync(promptFile, "task");
afterAll(() => state.cleanup());

const osc = (s: string, app: string) => `\x1b]7501;state=${s}:app=${app}\x1b\\`;
const sink = (isTTY = true): AgentStatusSink & { written: string[] } => {
  const written: string[] = [];
  return { isTTY, written, write: (text) => void written.push(text) };
};
const envFor = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_HEALTH_DIR: mkTmp("hcstatus-health"), ...extra });

test("the five native CLIs report the program name the app recognises, declared ones their id", () => {
  expect(["claude", "codex", "kimi", "opencode", "agy"].map(workerRun.hcAppName)).toEqual(["claude-code", "codex", "kimi", "opencode", "agy"]);
  expect(workerRun.hcAppName("meu-cli")).toBe("meu-cli");
  expect(workerRun.hcAppName("constructor")).toBe("constructor");
});

test("a successful worker writes working then idle when HC_TERMINAL_ID is set and stdout is a TTY", async () => {
  const status = sink();
  const code = await workerRun.runWorker({ runId: "hcs-ok", cli: "claude", model: "claude-haiku-5-5", promptFile, cwd: work, env: envFor({ HC_TERMINAL_ID: "t1" }), echo: () => undefined, agentStatus: status });
  expect(code).toBe(0);
  expect(status.written).toEqual([osc("working", "claude-code"), osc("idle", "claude-code")]);
});

test("a failing worker writes error", async () => {
  const status = sink();
  const code = await workerRun.runWorker({ runId: "hcs-fail", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: envFor({ HC_TERMINAL_ID: "t1", FAKE_EXIT: "3" }), echo: () => undefined, agentStatus: status });
  expect(code).toBe(3);
  expect(status.written).toEqual([osc("working", "codex"), osc("error", "codex")]);
});

test("a timeout writes error", async () => {
  const status = sink();
  const code = await workerRun.runWorker({ runId: "hcs-timeout", cli: "agy", model: "gemini-flash", promptFile, cwd: work, env: envFor({ HC_TERMINAL_ID: "t1", FAKE_SLEEP: "30" }), echo: () => undefined, agentStatus: status, timeoutMs: 400, graceMs: 100 });
  expect(code).toBe(124);
  expect(status.written).toEqual([osc("working", "agy"), osc("error", "agy")]);
});

test.skipIf(process.platform === "win32")("a handled signal writes error", async () => {
  const status = sink();
  const running = workerRun.runWorker({ runId: "hcs-signal", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: envFor({ HC_TERMINAL_ID: "t1", FAKE_SLEEP: "30" }), echo: () => undefined, agentStatus: status, graceMs: 100 });
  expect(await waitFor(() => status.written.length === 1)).toBe(true);
  await new Promise((r) => setTimeout(r, 300));
  process.emit("SIGTERM", "SIGTERM");
  expect(await running).toBe(130);
  expect(status.written).toEqual([osc("working", "codex"), osc("error", "codex")]);
});

test("an invocation that cannot be built still closes the status with error", async () => {
  const status = sink();
  const code = await workerRun.runWorker({ runId: "hcs-bad", cli: "codex", model: "terra", promptFile, cwd: work, env: envFor({ HC_TERMINAL_ID: "t1", HOME: mkTmp("hcstatus-home") }), echo: () => undefined, agentStatus: status });
  expect(code).toBe(2);
  expect(status.written).toEqual([osc("working", "codex"), osc("error", "codex")]);
});

test("nothing is written without HC_TERMINAL_ID or when stdout is not a TTY", async () => {
  const noTerminal = sink();
  await workerRun.runWorker({ runId: "hcs-none", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: envFor(), echo: () => undefined, agentStatus: noTerminal });
  expect(noTerminal.written).toEqual([]);
  const notReal = sink();
  await workerRun.runWorker({ runId: "hcs-notreal", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: envFor({ HC_TERMINAL: "t1" }), echo: () => undefined, agentStatus: notReal });
  expect(notReal.written).toEqual([]);
  const piped = sink(false);
  await workerRun.runWorker({ runId: "hcs-pipe", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: envFor({ HC_TERMINAL_ID: "t1" }), echo: () => undefined, agentStatus: piped });
  expect(piped.written).toEqual([]);
});

test("a failover run reports working per attempt and a single final status", async () => {
  const status = sink();
  const code = await runWorkerFailover({ runId: "hcs-failover", cli: "codex", model: "gpt-5-5", promptFile, cwd: work, env: envFor({ HC_TERMINAL_ID: "t1" }), echo: () => undefined, agentStatus: status });
  expect(code).toBe(0);
  expect(status.written).toEqual([osc("working", "codex"), osc("idle", "codex")]);
});
