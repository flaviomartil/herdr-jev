import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { runHud } from "../src/hud/runner.js";
import { renderHudFrame } from "../src/hud/render.js";
import type { HudState } from "../src/hud/state.js";

const state: HudState = {
  generatedAt: "2026-01-01T00:00:00Z",
  agents: { runs: [], sessions: [], harnesses: [] },
  evidence: [{
    runId: "a", harness: "codex", kind: "run", status: "pass", exitCode: null,
    command: null, summary: "first\nsecond " + "界".repeat(30), cwd: null, timestamp: 1,
  }],
  health: { lockouts: [], breakers: [], activeLockouts: 0, openBreakers: 0 },
};

test("HUD keeps multiline output on one receipt row and fits small panes", () => {
  for (const ansi of [true, false]) {
    const frame = renderHudFrame(state, { tab: "evidence", width: 43, height: 8, ansi });
    const lines = frame.split("\n").map(line => Bun.stripANSI(line));
    expect(lines.some(line => line.includes("first second"))).toBe(true);
    expect(lines.every(line => Bun.stringWidth(line) <= 43)).toBe(true);
    for (const tab of ["health", "agents", "evidence"] as const) {
      const tiny = renderHudFrame(state, { tab, width: 19, height: 5, ansi }).split("\n");
      expect(tiny.length).toBeLessThanOrEqual(5);
      expect(tiny.every(line => Bun.stringWidth(line) <= 19)).toBe(true);
    }
  }
});

test("live HUD redraw honors NO_COLOR and leaves the last terminal row in place", async () => {
  const stdin = new EventEmitter();
  let output = "";
  const original = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  try {
    const finished = runHud({
      stdin, stdout: { columns: 40, rows: 5, isTTY: true, write: s => { output += s; } },
      loadState: () => state,
    });
    stdin.emit("end");
    await finished;
    expect(output).not.toMatch(/\x1b\[[0-9;]*m/);
    expect(output).not.toContain("\n\x1b[?25h");
  } finally {
    if (original === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = original;
  }
});
