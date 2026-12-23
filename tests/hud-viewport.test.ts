import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { runHud } from "../src/hud/runner.js";
import { renderHudFrame } from "../src/hud/render.js";
import { clipTerminalLine } from "../src/hud/terminal-width.js";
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

test("HUD restores visibility before the truncation marker at a style boundary", () => {
  for (const suffix of ["\x1b[0m", "\x1b[39m\x1b[0m", "\x1b[0;31m", ""]) {
    expect(clipTerminalLine("\x1b[8mabc" + suffix + "xyz", 4)).toBe("\x1b[8mabc\x1b[0m…");
  }
});

test("HUD clips whole emoji across ANSI color changes", () => {
  const emoji = "👩‍\x1b[31m💻";
  expect(clipTerminalLine(emoji + "abc", 3)).toBe(emoji + "\x1b[0m…");
  expect(clipTerminalLine(emoji + "abc", 2)).toBe("…");
  const narrow = clipTerminalLine("x".repeat(37) + emoji + "\u200b\ufe0fxx", 40);
  expect(Bun.stringWidth(narrow)).toBeLessThanOrEqual(40);
  expect(narrow.startsWith("x".repeat(37))).toBe(true);
  const colored = clipTerminalLine("\x1b[31m" + "x".repeat(37) + emoji + "\u200b\ufe0fxx", 40);
  expect(colored.startsWith("\x1b[31m")).toBe(true);
  expect(colored.endsWith("\x1b[0m…")).toBe(true);
  expect(Bun.stringWidth(colored)).toBeLessThanOrEqual(40);
});

test("HUD backs off whole graphemes when the joined width exceeds the per-grapheme width", () => {
  const joinedQuirk = (text: string) => Bun.stringWidth(text) + (text.includes("\u200b\ufe0f") ? 2 : 0);
  const emoji = "👩‍\x1b[31m💻";
  const input = "x".repeat(37) + emoji + "\u200b\ufe0fxx";
  expect(joinedQuirk("\u200b")).toBe(0);
  expect(joinedQuirk("\ufe0f")).toBe(0);
  expect(joinedQuirk(input)).toBeGreaterThan(40);
  const clipped = clipTerminalLine(input, 40, "…", joinedQuirk);
  expect(joinedQuirk(clipped)).toBeLessThanOrEqual(40);
  expect(clipped).toBe("x".repeat(37) + emoji + "\u200b\x1b[0m…");
  const colored = clipTerminalLine("\x1b[31m" + input, 40, "…", joinedQuirk);
  expect(joinedQuirk(colored)).toBeLessThanOrEqual(40);
  expect(colored).toBe("\x1b[31m" + "x".repeat(37) + emoji + "\u200b\x1b[0m…");
});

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

test("HUD removes erase commands and measures the following lockout reason", () => {
  for (const ansi of [true, false]) {
    for (const detail of ["retry", "retry " + "界".repeat(30)]) {
      const lockouts = [{ key: "api", reason: "\x1b[2K" + detail, at: 0, until: 1000, remainingMs: 1000 }];
      const frame = renderHudFrame({ ...state, health: { ...state.health, lockouts } },
        { tab: "health", width: 24, height: 10, ansi });
      const row = frame.split("\n").find(line => line.includes("retry"))!;
      expect(Bun.stringWidth(row)).toBeLessThanOrEqual(24);
      expect(row).not.toContain("\x1b[2K");
      expect(row.includes("\x1b[")).toBe(ansi);
      expect(Bun.stripANSI(row).endsWith("…")).toBe(detail !== "retry");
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

test("HUD to a non-TTY stdout emits no escape sequences", async () => {
  const saved = { NO_COLOR: process.env.NO_COLOR, FORCE_COLOR: process.env.FORCE_COLOR };
  delete process.env.NO_COLOR;
  delete process.env.FORCE_COLOR;
  try {
    let once = "";
    await runHud({ once: true, stdout: { columns: 80, rows: 10, write: s => { once += s; } }, loadState: () => state });
    expect(once).not.toContain("\x1b");
    expect(once.length).toBeGreaterThan(0);

    const stdin = new EventEmitter();
    let live = "";
    const finished = runHud({ stdin, stdout: { columns: 80, rows: 10, write: s => { live += s; } }, loadState: () => state });
    stdin.emit("end");
    await finished;
    expect(live).not.toContain("\x1b");
    expect(live.length).toBeGreaterThan(0);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("HUD colours a TTY stdout and a FORCE_COLOR non-TTY stdout", async () => {
  const saved = { NO_COLOR: process.env.NO_COLOR, FORCE_COLOR: process.env.FORCE_COLOR };
  delete process.env.NO_COLOR;
  try {
    let tty = "";
    await runHud({ once: true, stdout: { columns: 80, rows: 10, isTTY: true, write: s => { tty += s; } }, loadState: () => state });
    expect(tty).toMatch(/\x1b\[[0-9;]*m/);
    process.env.FORCE_COLOR = "1";
    let forced = "";
    await runHud({ once: true, stdout: { columns: 80, rows: 10, write: s => { forced += s; } }, loadState: () => state });
    expect(forced).toMatch(/\x1b\[[0-9;]*m/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
