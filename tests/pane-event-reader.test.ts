import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHudState } from "../src/hud/state.js";
import { readBoundedEvents } from "../src/panes/event-reader.js";
import { summarize } from "../src/panes/events.js";

test("a bounded tail starting exactly on the exit record keeps it with or without final newline", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-tail-"));
  try {
    const file = join(dir, "events.jsonl");
    const start = '{"t":1,"type":"start"}\n';
    const exit = '{"t":2,"type":"exit","code":0,"outcome":"done"}';
    for (const ending of ["", "\n"]) {
      const tail = exit + ending;
      writeFileSync(file, start + tail);
      const read = readBoundedEvents(file, { tailBytes: Buffer.byteLength(tail) });
      expect(summarize("a", read!.events).state).toBe("done");
      const partial = readBoundedEvents(file, { tailBytes: Buffer.byteLength(tail) - 1 });
      expect(partial!.tailEvents).toEqual([]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run state and HUD evidence agree on code-only and explicit exit outcomes", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-outcome-"));
  try {
    for (const [run, outcome] of [["legacy", undefined], ["stopped", "interrupted"], ["timed", undefined], ["done", "done"]] as const) {
      const runDir = join(dir, "runs", run);
      mkdirSync(runDir, { recursive: true });
      const prefix = run === "timed" || run === "done" ? '{"t":1,"type":"timeout"}\n' : "";
      writeFileSync(join(runDir, "events.jsonl"), prefix + JSON.stringify({ t: 2, type: "exit", code: 0, outcome }));
    }
    const state = loadHudState({ stateDir: dir, sessionsDbPath: join(dir, "absent"), env: { HERDR_JEV_TEST_GUARD: "1" } });
    expect(state.agents.runs.find(r => r.runId === "legacy")?.state).toBe("done");
    expect(state.evidence.find(e => e.runId === "legacy")?.status).toBe("pass");
    expect(state.agents.runs.find(r => r.runId === "stopped")?.state).toBe("interrupted");
    expect(state.evidence.find(e => e.runId === "stopped")?.status).toBe("fail");
    expect(state.agents.runs.find(r => r.runId === "timed")?.state).toBe("timeout");
    expect(state.evidence.find(e => e.runId === "timed")).toMatchObject({ status: "fail", summary: "timed: timeout" });
    expect(state.agents.runs.find(r => r.runId === "done")?.state).toBe("done");
    expect(state.evidence.find(e => e.runId === "done")?.status).toBe("pass");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
