import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHudState } from "../src/hud/state.ts";
import { loadStatusLineState } from "../src/statusline/render.ts";

const NOW = Date.now();
let stateDir = "";

function writeRun(id: string, lines: object[], mtimeMs: number): void {
  const dir = join(stateDir, "runs", id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "events.jsonl");
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  const when = new Date(mtimeMs);
  utimesSync(file, when, when);
}

function writeFinished(count: number): void {
  for (let i = 0; i < count; i++) {
    const t = NOW - 3_600_000 - i * 1000;
    writeRun(`codex-old-${i}`, [{ t, type: "start", cli: "codex", pid: 1000 + i }, { t: t + 500, type: "exit", code: 0, outcome: "done" }], t);
  }
}

function writeWorking(id: string, pid: number, eventAt: number, mtimeMs = eventAt, wrapperPid?: number): void {
  writeRun(id, [{ t: eventAt - 5000, type: "start", cli: "codex", pid, ...(wrapperPid === undefined ? {} : { wrapperPid }) }, { t: eventAt, type: "status", state: "working" }], mtimeMs);
}

function deadPid(): number {
  return spawnSync("true").pid;
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "herdr-jev-test-active-scan-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

test("statusline counts only the working run whose pid is alive", () => {
  writeFinished(150);
  writeWorking("codex-dead", deadPid(), NOW - 2000);
  writeWorking("codex-live", process.pid, NOW - 1000);
  const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, NOW);
  expect(state.activeRuns).toBe(1);
  expect(state.activeWorkers).toHaveLength(1);
});

test("statusline keeps a working run that recorded no pid", () => {
  writeRun("codex-nopid", [{ t: NOW - 5000, type: "start", cli: "codex" }, { t: NOW - 1000, type: "status", state: "working" }], NOW - 1000);
  const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, NOW);
  expect(state.activeRuns).toBe(1);
});

test("statusline only scans the 100 newest runs by mtime", () => {
  writeWorking("codex-silent-live", process.pid, NOW - 1000, NOW - 7_200_000);
  writeFinished(150);
  const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, NOW);
  expect(state.activeRuns).toBe(0);
});

test("hud reports only the working run whose pid is alive", () => {
  writeFinished(150);
  writeWorking("codex-dead", deadPid(), NOW - 2000);
  writeWorking("codex-live", process.pid, NOW - 1000);
  const state = loadHudState({ env: { HERDR_JEV_STATE_DIR: stateDir }, now: NOW, sessionsDbPath: join(stateDir, "none.sqlite3") });
  const running = state.agents.runs.filter((run) => run.state === "running");
  expect(running.map((run) => run.runId)).toEqual(["codex-live"]);
  expect(state.agents.harnesses.find((h) => h.harness === "codex")?.running).toBe(1);
});

test("hud only scans the 100 newest runs by mtime", () => {
  writeWorking("codex-silent-live", process.pid, NOW - 1000, NOW - 7_200_000);
  writeFinished(150);
  const state = loadHudState({ env: { HERDR_JEV_STATE_DIR: stateDir }, now: NOW, sessionsDbPath: join(stateDir, "none.sqlite3") });
  expect(state.agents.runs.some((run) => run.runId === "codex-silent-live")).toBe(false);
});

test("statusline counts a chain-waiting run whose child pid is dead but wrapper is alive, and skips one with both dead", () => {
  writeWorking("codex-wrapper-live", deadPid(), NOW - 1000, NOW - 1000, process.pid);
  writeWorking("codex-both-dead", deadPid(), NOW - 2000, NOW - 2000, deadPid());
  const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, NOW);
  expect(state.activeRuns).toBe(1);
});

test("hud keeps a chain-waiting run whose child pid is dead but wrapper is alive, and skips one with both dead", () => {
  writeWorking("codex-wrapper-live", deadPid(), NOW - 1000, NOW - 1000, process.pid);
  writeWorking("codex-both-dead", deadPid(), NOW - 2000, NOW - 2000, deadPid());
  const state = loadHudState({ env: { HERDR_JEV_STATE_DIR: stateDir }, now: NOW, sessionsDbPath: join(stateDir, "none.sqlite3") });
  expect(state.agents.runs.filter((run) => run.state === "running").map((run) => run.runId)).toEqual(["codex-wrapper-live"]);
});
