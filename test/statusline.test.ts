import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
  buildStatusLineCommand,
  defaultAgySettingsPath,
  defaultClaudeSettingsPath,
  installStatusLine,
  installStatusLineForTargets,
} from "../src/statusline/install.js";
import {
  collapseHomePath,
  loadStatusLineState,
  parseStatusLineInput,
  readBoundedStdin,
  readGitStatus,
  renderStatusLine,
  sanitizeStatusLineText,
  STATUSLINE_THEMES,
  type StatusLineInput,
  type StatusLineState,
} from "../src/statusline/render.js";

const REPO_DIR = resolve(import.meta.dir, "..");
const ANSI_RE = /\x1b\[[0-9;:]*m/g;
const stripAnsi = (s: string) => s.replace(ANSI_RE, "");
const POWERLINE_PUA_RE = /[\ue0b0-\ue0b7]/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e\n]*$/;

const CLEAN_ENV: NodeJS.ProcessEnv = { HOME: "/home/alice" };

function sampleRichInput(): StatusLineInput {
  return {
    model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
    workspace: { current_dir: "/tmp/herdr-jev" },
    context_window: {
      context_window_size: 400_000,
      used_percentage: 33,
      current_usage: {
        input_tokens: 100_000,
        cache_read_input_tokens: 30_000,
        output_tokens: 3_000,
      },
    },
    cost: {
      total_cost_usd: 1.72,
      total_duration_ms: 246_000,
      total_lines_added: 42,
      total_lines_removed: 8,
    },
    effort: "high",
    rate_limits: {
      five_hour: { used_percentage: 15 },
      seven_day: { used_percentage: 16 },
    },
  };
}

function sampleIdleState(overrides: Partial<StatusLineState> = {}): StatusLineState {
  return {
    activeRuns: 0,
    lockouts: [],
    git: { branch: "main", dirty: 3, ahead: 1 },
    noColor: false,
    ...overrides,
  };
}

describe("statusline powerline renderer (default)", () => {
  test("renders rich single-line TrueColor powerline bar with all segments when idle (HUD hidden)", () => {
    const out = renderStatusLine(
      sampleRichInput(),
      sampleIdleState(),
      140,
      { env: CLEAN_ENV },
    );

    const lines = out.split("\n");
    expect(lines).toHaveLength(1);
    expect(out).toContain("\x1b[38;2;");
    expect(out).toContain("\x1b[48;2;");
    expect(out).toContain("\ue0b0");
    expect(out.endsWith("\x1b[0m")).toBe(true);

    const plain = stripAnsi(lines[0]!);
    expect(plain).toContain("◆ Opus 5.5 high");
    expect(plain).toContain("herdr-jev  ⎇ main *3 ↑1");
    expect(plain).toContain("━━───── 33% 133k");
    expect(plain).toContain("5h 15% · 7d 16%");
    expect(plain).toContain("$1.72 · 4m06s · +42/-8");
    expect(plain).not.toContain("active");
    expect(plain).not.toContain("↳");
  });

  test("supports round pill caps (\\ue0b6/\\ue0b4) and minimal flat caps (no PUA glyphs)", () => {
    const roundOut = renderStatusLine(
      sampleRichInput(),
      sampleIdleState({ caps: "round" }),
      160,
      { env: CLEAN_ENV },
    );
    expect(roundOut).toContain("\ue0b6");
    expect(roundOut).toContain("\ue0b4");
    expect(roundOut).not.toContain("\ue0b0");

    const minCapsOut = renderStatusLine(
      sampleRichInput(),
      sampleIdleState({ caps: "minimal" }),
      160,
      { env: CLEAN_ENV },
    );
    expect(minCapsOut).toContain("\x1b[48;2;");
    expect(minCapsOut).not.toMatch(POWERLINE_PUA_RE);
  });

  test("renders all 6 cohesive palettes with distinct TrueColor codes and supports 256-color mode", () => {
    const seenOutputs = new Set<string>();
    for (const theme of STATUSLINE_THEMES) {
      const out = renderStatusLine(
        sampleRichInput(),
        sampleIdleState({ theme }),
        140,
        { env: CLEAN_ENV },
      );
      expect(out).toContain("\x1b[48;2;");
      expect(stripAnsi(out)).toContain("Opus 5.5");
      seenOutputs.add(out);
    }
    expect(seenOutputs.size).toBe(STATUSLINE_THEMES.length);

    const ansi256Out = renderStatusLine(
      sampleRichInput(),
      sampleIdleState({ theme: "arc" }),
      140,
      { env: { ...CLEAN_ENV, HERDR_JEV_STATUSLINE_COLOR: "256" } },
    );
    expect(ansi256Out).toContain("\x1b[48;5;");
    expect(ansi256Out).not.toContain("\x1b[48;2;");
  });

  test("transitions context bar palette from emerald (<65%) to amber (>=65%) to red (>=85%)", () => {
    const base = sampleRichInput();
    const normal = renderStatusLine(
      { ...base, context_window: { used_percentage: 40 } },
      sampleIdleState(),
      140,
      { env: CLEAN_ENV },
    );
    const warn = renderStatusLine(
      { ...base, context_window: { used_percentage: 70 } },
      sampleIdleState(),
      140,
      { env: CLEAN_ENV },
    );
    const crit = renderStatusLine(
      { ...base, context_window: { used_percentage: 92 } },
      sampleIdleState(),
      140,
      { env: CLEAN_ENV },
    );

    // Arc Dark emerald (#34d399 -> 52;211;153), amber (#fbbf24 -> 251;191;36), red (#f87171 -> 248;113;113)
    expect(normal).toContain("38;2;52;211;153");
    expect(warn).toContain("38;2;251;191;36");
    expect(crit).toContain("38;2;248;113;113");
  });

  test("hides unavailable optional segments (quota, cost, lines delta, active workers) without clutter", () => {
    const out = renderStatusLine(
      {
        conversation_id: "conv-1",
        model: { id: "gemini-3-8-pro", display_name: "Gemini 3.8 Pro", effort: "high" },
        cwd: "/tmp/demo-app",
        context_window: { used_percentage: 25 },
        vcs: { type: "git", branch: "main", dirty: false },
      },
      { activeRuns: 0, lockouts: [], git: null, noColor: true },
      120,
      { env: CLEAN_ENV },
    );

    expect(out.split("\n")).toHaveLength(1);
    expect(out).toContain("Gemini 3.8 Pro high");
    expect(out).toContain("demo-app  ⎇ main");
    expect(out).toContain("25%");
    expect(out).not.toContain("5h");
    expect(out).not.toContain("7d");
    expect(out).not.toContain("$0.00");
    expect(out).not.toContain("0 active");
    expect(out).not.toContain("health:ok");
  });

  test("reads array-style rate_limits and respects expired resets_at timestamps", () => {
    const now = 1_750_000_000_000;
    const out = renderStatusLine(
      {
        model: { display_name: "Fable 5.2" },
        effort: "med",
        context_window: { used_percentage: 12 },
        rate_limits: [
          { kind: "five_hour", percentUsed: 42, resets_at: now + 60_000 },
          { kind: "seven_day", percentUsed: 88, resets_at: now - 1_000 }, // expired
        ],
      },
      { activeRuns: 0, lockouts: [], git: null, noColor: true, now },
      120,
      { env: CLEAN_ENV },
    );

    expect(out).toContain("5h 42%");
    expect(out).not.toContain("7d 88%");
  });

  test("degrades gracefully across narrow terminal widths without overflowing", () => {
    const rich = sampleRichInput();
    const state = sampleIdleState({
      activeRuns: 2,
      lockouts: [{ key: "codex/gpt-5", reason: "quota" }],
      git: { branch: "feat/very-long-branch-name-for-testing", dirty: 5, ahead: 2, behind: 1 },
    });

    for (const width of [120, 90, 72, 55, 40, 28]) {
      const out = renderStatusLine(rich, state, width, { env: CLEAN_ENV });
      for (const line of out.split("\n")) {
        expect(stripAnsi(line).length).toBeLessThanOrEqual(width);
      }
      expect(out.endsWith("\x1b[0m")).toBe(true);
    }
  });
});

describe("statusline styles (arc, minimal) and NO_COLOR / ASCII fallbacks", () => {
  test("arc style renders calm 2-line layout for rich payloads without pipe clutter", () => {
    const out = renderStatusLine(
      {
        model: { id: "claude-opus-4-6", display_name: "Opus 4.6" },
        workspace: { current_dir: "/tmp/my-repo" },
        context_window: {
          used_percentage: 50,
          total_input_tokens: 12500,
          total_output_tokens: 2500,
        },
        cost: { total_cost_usd: 1.25, total_duration_ms: 125_000, total_lines_added: 18, total_lines_removed: 4 },
        effort: "high",
        agent: { name: "implementer" },
      },
      {
        activeRuns: 2,
        lockouts: [{ key: "codex/gpt-5", reason: "quota", until: Date.now() + 60_000 }],
        git: { branch: "feat/demo", dirty: 3, ahead: 1 },
        noColor: true,
        style: "arc",
      },
      100,
      { env: CLEAN_ENV },
    );

    const lines = out.split("\n");
    expect(lines).toHaveLength(2);
    expect(out).not.toContain(" | ");
    expect(lines[0]).toContain("Opus 4.6");
    expect(lines[0]).toContain("high");
    expect(lines[0]).toContain("@implementer");
    expect(lines[0]).toContain("2 active");
    expect(lines[0]).toContain("my-repo (⎇ feat/demo *3 ↑1)");
    expect(lines[1]).toContain("━━━━━───── 50%");
    expect(lines[1]).toContain("15k tok");
    expect(lines[1]).toContain("2m05s");
    expect(lines[1]).toContain("$1.25");
    expect(lines[1]).toContain("+18/-4");
    expect(lines[1]).toContain("! codex/gpt-5 (quota)");
  });

  test("arc style collapses clean minimal payload into 1 calm line", () => {
    const out = renderStatusLine(
      {
        conversation_id: "conv-1",
        model: { id: "gemini-3-8-pro", display_name: "Gemini 3.8 Pro", effort: "high" },
        cwd: "/tmp/demo-app",
        context_window: { used_percentage: 25 },
        vcs: { type: "git", branch: "main", dirty: false },
      },
      { activeRuns: 0, lockouts: [], git: null, noColor: true, style: "arc" },
      100,
      { env: CLEAN_ENV },
    );

    const lines = out.split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Gemini 3.8 Pro");
    expect(lines[0]).toContain("demo-app (⎇ main)");
    expect(lines[0]).toContain("25%");
  });

  test("minimal style stays strictly ultra-compact single-line", () => {
    const out = renderStatusLine(
      {
        ...sampleRichInput(),
        subagents: [{ name: "Ada", model: "sonnet", status: "running", activity: "reading routes.ts", elapsed_ms: 12_000 }],
      },
      sampleIdleState({ style: "minimal", noColor: true }),
      70,
      { env: CLEAN_ENV },
    );

    const lines = out.split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.length).toBeLessThanOrEqual(70);
    expect(lines[0]).toContain("Opus 5.5");
    expect(lines[0]).toContain("33%");
    expect(lines[0]).toContain("● 1");
  });

  test("NO_COLOR and TERM=dumb strip all ANSI and Powerline PUA glyphs", () => {
    const noColorOut = renderStatusLine(
      sampleRichInput(),
      { activeRuns: 1, lockouts: [], git: { branch: "main", dirty: 2, ahead: 1 } },
      140,
      { env: { ...CLEAN_ENV, NO_COLOR: "1" } },
    );
    expect(noColorOut).not.toContain("\x1b[");
    expect(noColorOut).not.toMatch(POWERLINE_PUA_RE);

    const dumbOut = renderStatusLine(
      sampleRichInput(),
      { activeRuns: 0, lockouts: [], git: { branch: "main", dirty: 0 } },
      140,
      { env: { ...CLEAN_ENV, TERM: "dumb" } },
    );
    expect(dumbOut).not.toContain("\x1b[");
    expect(dumbOut).not.toMatch(POWERLINE_PUA_RE);
  });

  test("HERDR_JEV_STATUSLINE_ASCII=1 emits strictly printable 7-bit ASCII across styles and HUD", () => {
    const input: StatusLineInput = {
      ...sampleRichInput(),
      subagents: [{ name: "Ada", model: "sonnet", status: "running", activity: "reading routes.ts", elapsed_ms: 12_000 }],
    };

    for (const style of ["powerline", "arc", "minimal"] as const) {
      const coloredAscii = renderStatusLine(
        input,
        sampleIdleState({ style, ascii: true, noColor: false }),
        120,
        { env: CLEAN_ENV },
      );
      expect(coloredAscii).not.toMatch(POWERLINE_PUA_RE);
      expect(stripAnsi(coloredAscii)).toMatch(PRINTABLE_ASCII_RE);

      const plainAscii = renderStatusLine(
        input,
        sampleIdleState({ style, ascii: true, noColor: true }),
        120,
        { env: CLEAN_ENV },
      );
      expect(plainAscii).not.toContain("\x1b[");
      expect(plainAscii).toMatch(PRINTABLE_ASCII_RE);
    }
  });
});

describe("statusline HUD line 2 (best-claude-hud style)", () => {
  test("auto mode stays hidden (1 line) when idle, and renders sleek 2nd line when subagents/tools/tasks are active", () => {
    const idleOut = renderStatusLine(
      sampleRichInput(),
      sampleIdleState({ hud: "auto", noColor: true }),
      140,
      { env: CLEAN_ENV },
    );
    expect(idleOut.split("\n")).toHaveLength(1);

    const activeOut = renderStatusLine(
      {
        ...sampleRichInput(),
        subagents: [
          { name: "Ada", model: "claude-sonnet-4-6", status: "running", activity: "reading routes.ts", elapsed_ms: 12_000 },
          { name: "Bo", model: "claude-opus-4-6", status: "running", activity: "testing", elapsed_ms: 4_000 },
          { name: "IdleAgent", model: "haiku", status: "done", activity: "finished" },
        ],
      },
      sampleIdleState({ hud: "auto", noColor: false }),
      140,
      { env: CLEAN_ENV },
    );

    const lines = activeOut.split("\n");
    expect(lines).toHaveLength(2);
    expect(stripAnsi(lines[0]!)).toContain("● 2 active");
    const hudPlain = stripAnsi(lines[1]!);
    expect(hudPlain).toBe("↳ Ada [sonnet] · reading routes.ts · 12s   ·   Bo [opus] · testing · 4s");
    expect(hudPlain).not.toContain("IdleAgent");
    expect(lines[1]).toContain("\x1b[2m"); // dimmed styling
  });

  test("HUD off suppresses line 2 even with active workers, and HUD on renders idle indicator when quiet", () => {
    const activeInput: StatusLineInput = {
      ...sampleRichInput(),
      active_tools: [{ name: "Bash", target: "bun test", elapsed_ms: 3_000 }],
      tasks: [{ title: "Ship powerline statusline", status: "in_progress" }, { title: "Audit", status: "done" }],
    };

    const offOut = renderStatusLine(
      activeInput,
      sampleIdleState({ hud: "off", noColor: true }),
      140,
      { env: CLEAN_ENV },
    );
    expect(offOut.split("\n")).toHaveLength(1);

    const toolsTasksOut = renderStatusLine(
      activeInput,
      sampleIdleState({ hud: "auto", noColor: true }),
      140,
      { env: CLEAN_ENV },
    );
    const ttLines = toolsTasksOut.split("\n");
    expect(ttLines).toHaveLength(2);
    expect(ttLines[1]).toContain("Bash · bun test · 3s");
    expect(ttLines[1]).toContain("task 2/2 · Ship powerline statusline");

    const onIdleOut = renderStatusLine(
      sampleRichInput(),
      sampleIdleState({ hud: "on", noColor: true }),
      140,
      { env: CLEAN_ENV },
    );
    expect(onIdleOut.split("\n")).toEqual([expect.any(String), "↳ idle"]);
  });
});

describe("statusline security & sanitization", () => {
  test("strips ANSI, OSC, bidi overrides, control chars, collapses home path, and redacts secrets without mangling branch names", () => {
    const evilOsc = "\x1b]0;pwned-title\x07\x1b]8;;https://evil.test\x1b\\link\x1b]8;;\x1b\\";
    const bidi = "\u202ereversed\u2066hidden\ufeff";
    const fakeToken = ["s", "k-secretkey1234567890abcdef"].join("");
    const longValidBranch = "feat-1234-upgrade-powerline-statusline-renderer";

    const out = renderStatusLine(
      {
        model: { display_name: `${evilOsc}Opus\n5.5${bidi}` },
        workspace: { current_dir: "/home/alice" },
        context_window: { used_percentage: 20 },
        subagents: [
          {
            name: "Worker\x1b[31m1\x1b[0m",
            status: "running",
            activity: `curl /home/alice/secret.env Authorization: Bearer ${fakeToken}`,
            elapsed_ms: 5_000,
          },
        ],
      },
      {
        activeRuns: 0,
        lockouts: [{ key: "codex/gpt-5", reason: "token=supersecret123\x07" }],
        git: { branch: longValidBranch, dirty: 1 },
        noColor: true,
      },
      180,
      { env: { HOME: "/home/alice" } },
    );

    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("\x07");
    expect(out).not.toContain("\u202e");
    expect(out).not.toContain("\u2066");
    expect(out).not.toContain("\ufeff");
    expect(out).not.toContain("alice");
    expect(out).not.toContain(fakeToken);
    expect(out).not.toContain("supersecret123");
    expect(out).toContain("Opus 5.5");
    expect(out).toContain("~");
    expect(out).toContain(longValidBranch);
    expect(out).toContain("~/secret.env");
    expect(out).toContain("[REDACTED]");

    expect(collapseHomePath("/home/alice/projects/app", { HOME: "/home/alice" })).toBe("~/projects/app");
    expect(collapseHomePath("/home/alice-other/app", { HOME: "/home/alice" })).toBe("/home/alice-other/app");
    expect(sanitizeStatusLineText("a\r\nb\tc", 20)).toBe("a b c");
  });
});

describe("statusline state loading & git parsing", () => {
  test("parseStatusLineInput fails open on empty and invalid JSON", () => {
    expect(parseStatusLineInput("")).toEqual({});
    expect(parseStatusLineInput("   ")).toEqual({});
    expect(parseStatusLineInput("{bad json")).toEqual({});
    expect(parseStatusLineInput("[]")).toEqual({});
  });

  test("loadStatusLineState loads active runs, activeWorkers, fresh quota cache, and active lockouts", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "statusline-state-"));
    try {
      const activeDir = join(stateDir, "runs", "codex-active-1");
      const doneDir = join(stateDir, "runs", "claude-done-1");
      const idleOpencodeDir = join(stateDir, "runs", "opencode-idle-1");
      mkdirSync(activeDir, { recursive: true });
      mkdirSync(doneDir, { recursive: true });
      mkdirSync(idleOpencodeDir, { recursive: true });

      const now = 1_700_000_000_000;
      writeFileSync(
        join(activeDir, "events.jsonl"),
        `${JSON.stringify({ t: now - 12_000, type: "start", cli: "codex", model: "gpt-5.6-luna", pid: process.pid })}\n`
        + `${JSON.stringify({ t: now - 2_000, type: "tool", tool: "Bash", command: "bun test" })}\n`,
      );
      writeFileSync(
        join(doneDir, "events.jsonl"),
        `${JSON.stringify({ t: now - 2000, type: "start", pid: 222 })}\n${JSON.stringify({ t: now - 1000, type: "exit", code: 0, outcome: "done" })}\n`,
      );
      writeFileSync(
        join(idleOpencodeDir, "events.jsonl"),
        `${JSON.stringify({ t: now - 2000, type: "start", cli: "opencode" })}\n${JSON.stringify({ t: now - 500, type: "status", state: "idle" })}\n`,
      );

      writeFileSync(
        join(stateDir, "health.json"),
        JSON.stringify({
          lockouts: {
            "codex/gpt-5": { reason: "quota", at: now - 1000, until: now + 60_000 },
            "agy/expired": { reason: "overload", at: now - 10_000, until: now - 1000 },
          },
          breakers: {},
        }),
      );

      writeFileSync(
        join(stateDir, "usage-claude.json"),
        JSON.stringify({
          client: "claude",
          updatedAtMs: now - 5_000,
          fiveHourPercent: 18,
          sevenDayPercent: 42,
          rateLimits: [
            { kind: "five_hour", percentUsed: 18 },
            { kind: "seven_day", percentUsed: 42 },
          ],
        }),
      );

      const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, now);
      expect(state.activeRuns).toBe(1);
      expect(state.activeWorkers).toHaveLength(1);
      expect(state.activeWorkers![0]).toMatchObject({
        name: "codex",
        model: "gpt-5.6-luna",
        activity: "Bash: bun test",
        elapsedMs: 12_000,
        status: "running",
      });
      expect(state.lockouts).toHaveLength(1);
      expect(state.lockouts[0]!.key).toBe("codex/gpt-5");
      expect(state.quota).toMatchObject({ fiveHourPercent: 18, sevenDayPercent: 42 });

      // Stale quota cache (>15m old) is ignored
      const staleState = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, now + 20 * 60_000);
      expect(staleState.quota).toBeNull();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("loadStatusLineState skips symlinked health.json and usage-claude.json and bounds oversized events.jsonl", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "statusline-bound-"));
    try {
      const now = 1_700_000_000_000;
      const runDir = join(stateDir, "runs", "codex-big-1");
      mkdirSync(runDir, { recursive: true });
      const padding = `${JSON.stringify({ t: now - 5000, type: "out", line: "x".repeat(500) })}\n`.repeat(600);
      const tailEvent = `${JSON.stringify({ t: now - 1000, type: "start", pid: process.pid })}\n`;
      writeFileSync(join(runDir, "events.jsonl"), padding + tailEvent);

      const realTarget = join(stateDir, "real-health.json");
      writeFileSync(realTarget, JSON.stringify({ lockouts: { "codex/a": { reason: "quota", at: now } } }));
      symlinkSync(realTarget, join(stateDir, "health.json"));

      const realQuota = join(stateDir, "real-quota.json");
      writeFileSync(realQuota, JSON.stringify({ updatedAtMs: now, fiveHourPercent: 55 }));
      symlinkSync(realQuota, join(stateDir, "usage-claude.json"));

      const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, now);
      expect(state.activeRuns).toBe(1);
      expect(state.lockouts).toEqual([]);
      expect(state.quota).toBeNull();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("preserves start metadata from head chunk on >256KB x<base36>-<n> logs and renders leaf model for slash-prefixed IDs", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "statusline-headtail-"));
    try {
      const now = 1_700_000_000_000;
      const runDir = join(stateDir, "runs", "xabc999-1");
      mkdirSync(runDir, { recursive: true });
      const startLine = JSON.stringify({ t: now - 15_000, type: "start", cli: "opencode", model: "opencode-go/muse-ember-1.1-free" }) + "\n";
      const padding = (JSON.stringify({ t: now - 8_000, type: "out", line: "z".repeat(500) }) + "\n").repeat(600);
      const tailLine = JSON.stringify({ t: now - 1_000, type: "tool", phase: "start", tool: "Bash", summary: "bun test" }) + "\n";
      writeFileSync(join(runDir, "events.jsonl"), startLine + padding + tailLine);

      const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, now);
      expect(state.activeRuns).toBe(1);
      expect(state.activeWorkers).toHaveLength(1);
      expect(state.activeWorkers![0]).toMatchObject({
        name: "opencode",
        model: "opencode-go/muse-ember-1.1-free",
        activity: "Bash: bun test",
        elapsedMs: 15_000,
        status: "running",
      });

      const rendered = renderStatusLine(
        { model: { display_name: "Opus" }, context_window: { used_percentage: 10 } },
        { ...state, noColor: true, hud: "auto" },
        160,
        { env: CLEAN_ENV },
      );
      expect(rendered).toContain("opencode [muse-ember-1.1-free]");
      expect(rendered).not.toContain("[opencode-go/muse]");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("preserves root blocked status against child subSessionId status events while keeping child tool activity and skipping symlinked logs", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "statusline-subsession-"));
    try {
      const now = 1_700_000_000_000;
      const blockedDir = join(stateDir, "runs", "opencode-blocked");
      mkdirSync(blockedDir, { recursive: true });
      writeFileSync(
        join(blockedDir, "events.jsonl"),
        [
          JSON.stringify({ t: now - 10_000, type: "start", cli: "opencode", model: "opencode-go/beam-free", sessionId: "ses_r1" }),
          JSON.stringify({ t: now - 4_000, type: "status", status: "blocked", reason: "approval", sessionId: "ses_r1" }),
          JSON.stringify({ t: now - 2_000, type: "status", status: "working", sessionId: "ses_r1", subSessionId: "ses_c1" }),
          JSON.stringify({ t: now - 1_000, type: "status", status: "idle", sessionId: "ses_r1", subSessionId: "ses_c1" }),
        ].join("\n") + "\n",
      );

      const workingDir = join(stateDir, "runs", "opencode-working");
      mkdirSync(workingDir, { recursive: true });
      writeFileSync(
        join(workingDir, "events.jsonl"),
        [
          JSON.stringify({ t: now - 8_000, type: "start", cli: "opencode", sessionId: "ses_r2" }),
          JSON.stringify({ t: now - 5_000, type: "status", status: "working", sessionId: "ses_r2" }),
          JSON.stringify({ t: now - 3_000, type: "tool", phase: "start", tool: "Bash", summary: "bun test", sessionId: "ses_r2", subSessionId: "ses_c2" }),
          JSON.stringify({ t: now - 1_500, type: "status", status: "idle", sessionId: "ses_r2", subSessionId: "ses_c2" }),
        ].join("\n") + "\n",
      );

      const agyIdleDir = join(stateDir, "runs", "agy-stopped-idle");
      mkdirSync(agyIdleDir, { recursive: true });
      writeFileSync(
        join(agyIdleDir, "events.jsonl"),
        [
          JSON.stringify({ t: now - 6_000, type: "start", cli: "agy", pid: process.pid, model: "gemini-4-pro" }),
          JSON.stringify({ t: now - 3_000, type: "status", status: "working" }),
          JSON.stringify({ t: now - 500, type: "status", status: "idle", reason: "done" }),
        ].join("\n") + "\n",
      );

      const symDir = join(stateDir, "runs", "opencode-sym");
      mkdirSync(symDir, { recursive: true });
      symlinkSync(join(blockedDir, "events.jsonl"), join(symDir, "events.jsonl"));

      const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, now);
      expect(state.activeRuns).toBe(2);
      expect(state.activeWorkers!.some((w) => w.name === "agy")).toBe(false);
      const blockedWorker = state.activeWorkers!.find((w) => w.status === "blocked");
      expect(blockedWorker).toMatchObject({ name: "opencode", status: "blocked", activity: "blocked: approval" });
      const runningWorker = state.activeWorkers!.find((w) => w.status === "running");
      expect(runningWorker).toMatchObject({ name: "opencode", status: "running", activity: "Bash: bun test" });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("readGitStatus reports branch, dirty counts, and ahead count on a real temp git repo", () => {
    const root = mkdtempSync(join(tmpdir(), "statusline-git-"));
    try {
      const remote = join(root, "remote.git");
      const repo = join(root, "work");
      spawnSync("git", ["init", "--bare", remote], { stdio: "ignore" });
      spawnSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
      spawnSync("git", ["-C", repo, "config", "user.email", "test@example.com"], { stdio: "ignore" });
      spawnSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "ignore" });
      writeFileSync(join(repo, "a.txt"), "one\n");
      spawnSync("git", ["-C", repo, "add", "a.txt"], { stdio: "ignore" });
      spawnSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });
      spawnSync("git", ["-C", repo, "remote", "add", "origin", remote], { stdio: "ignore" });
      spawnSync("git", ["-C", repo, "push", "-u", "origin", "main"], { stdio: "ignore" });

      // Ahead by 1 commit + 1 untracked + 1 modified
      writeFileSync(join(repo, "a.txt"), "two\n");
      spawnSync("git", ["-C", repo, "commit", "-am", "second"], { stdio: "ignore" });
      writeFileSync(join(repo, "a.txt"), "three\n");
      writeFileSync(join(repo, "untracked.txt"), "u\n");

      const git = readGitStatus(repo);
      expect(git).not.toBeNull();
      expect(git!.branch).toBe("main");
      expect(git!.ahead).toBe(1);
      expect(git!.behind).toBe(0);
      expect(git!.dirty).toBe(2);
      expect(git!.unstaged).toBe(1);
      expect(git!.untracked).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("statusline installer", () => {
  test("dry-run prints diff without modifying settings, install backs up, reconfiguration keeps original backup, and uninstall restores", () => {
    const dir = mkdtempSync(join(tmpdir(), "statusline-install-"));
    try {
      const settingsPath = join(dir, "settings.json");
      const backupPath = `${settingsPath}.jev-bak`;
      const original = {
        theme: "dark",
        statusLine: { type: "command", command: "bash /tmp/old-statusline.sh" },
      };
      writeFileSync(settingsPath, `${JSON.stringify(original, null, 2)}\n`);

      const dry = installStatusLine({ settingsPath, backupPath, dryRun: true });
      expect(dry.applied).toBe(false);
      expect(dry.changed).toBe(true);
      expect(dry.diff).toContain("- ");
      expect(dry.diff).toContain("+ ");
      expect(existsSync(backupPath)).toBe(false);
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(original);

      const applied = installStatusLine({ settingsPath, backupPath });
      expect(applied.applied).toBe(true);
      expect(existsSync(backupPath)).toBe(true);
      expect(JSON.parse(readFileSync(backupPath, "utf8"))).toEqual(original);
      expect(JSON.parse(readFileSync(settingsPath, "utf8")).statusLine).toEqual({
        type: "command",
        command: "herdr-jev statusline",
      });

      // Reconfiguring style/theme updates command without overwriting pre-jev backup
      const reconfigured = installStatusLine({
        settingsPath,
        backupPath,
        style: "powerline",
        theme: "tokyo-night",
        caps: "round",
        hud: "auto",
      });
      expect(reconfigured.applied).toBe(true);
      expect(JSON.parse(readFileSync(settingsPath, "utf8")).statusLine).toEqual({
        type: "command",
        command: "HERDR_JEV_STATUSLINE_STYLE=powerline HERDR_JEV_STATUSLINE_THEME=tokyo-night HERDR_JEV_STATUSLINE_CAPS=round HERDR_JEV_STATUSLINE_HUD=auto herdr-jev statusline",
      });
      expect(JSON.parse(readFileSync(backupPath, "utf8"))).toEqual(original);

      const uninstalled = installStatusLine({ settingsPath, backupPath, uninstall: true });
      expect(uninstalled.applied).toBe(true);
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildStatusLineCommand validates allowlisted style/theme/caps/hud values against injection", () => {
    expect(buildStatusLineCommand()).toBe("herdr-jev statusline");
    expect(buildStatusLineCommand({ style: "arc", theme: "catppuccin", ascii: true })).toBe(
      "HERDR_JEV_STATUSLINE_STYLE=arc HERDR_JEV_STATUSLINE_THEME=catppuccin HERDR_JEV_STATUSLINE_ASCII=1 herdr-jev statusline",
    );
    expect(() => buildStatusLineCommand({ theme: "arc; rm -rf /" as any })).toThrow(/Unsupported statusline theme/);
    expect(() => buildStatusLineCommand({ style: "evil$(whoami)" as any })).toThrow(/Unsupported statusline style/);
  });

  test("installs and uninstalls statusLine for Antigravity CLI (agy) and both targets in temp HOME", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "statusline-agy-home-"));
    try {
      const env = { HOME: tempHome };
      const claudePath = defaultClaudeSettingsPath(env);
      const agyPath = defaultAgySettingsPath(env);
      expect(agyPath).toBe(join(tempHome, ".gemini", "antigravity-cli", "settings.json"));

      const agyDry = installStatusLine({ target: "agy", env, dryRun: true });
      expect(agyDry.target).toBe("agy");
      expect(agyDry.applied).toBe(false);
      expect(agyDry.changed).toBe(true);
      expect(agyDry.settingsPath).toBe(agyPath);
      expect(existsSync(agyPath)).toBe(false);

      const allApplied = installStatusLineForTargets({ target: "all", env });
      expect(allApplied.map((r) => r.target)).toEqual(["claude", "agy"]);
      expect(allApplied.every((r) => r.applied)).toBe(true);
      expect(JSON.parse(readFileSync(claudePath, "utf8")).statusLine).toEqual({
        type: "command",
        command: "herdr-jev statusline",
      });
      expect(JSON.parse(readFileSync(agyPath, "utf8")).statusLine).toEqual({
        type: "command",
        command: "herdr-jev statusline",
      });

      const agyUninstalled = installStatusLine({ target: "antigravity", env, uninstall: true });
      expect(agyUninstalled.target).toBe("agy");
      expect(agyUninstalled.applied).toBe(true);
      expect(JSON.parse(readFileSync(agyPath, "utf8")).statusLine).toBeUndefined();
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test('target "all" leaves Claude settings untouched when AgY settings are invalid JSON or a dangling symlink', () => {
    const tempHome = mkdtempSync(join(tmpdir(), "statusline-all-invalid-"));
    try {
      const env = { HOME: tempHome };
      const claudePath = defaultClaudeSettingsPath(env);
      const agyPath = defaultAgySettingsPath(env);
      mkdirSync(join(tempHome, ".claude"), { recursive: true });
      mkdirSync(join(tempHome, ".gemini", "antigravity-cli"), { recursive: true });
      const claudeOriginal = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
      writeFileSync(claudePath, claudeOriginal);
      writeFileSync(agyPath, "{invalid");

      expect(() => installStatusLineForTargets({ target: "all", env })).toThrow();
      expect(readFileSync(claudePath, "utf8")).toBe(claudeOriginal);
      expect(readFileSync(agyPath, "utf8")).toBe("{invalid");

      rmSync(agyPath);
      symlinkSync(join(tempHome, "missing.json"), agyPath);

      expect(() => installStatusLineForTargets({ target: "all", env })).toThrow();
      expect(readFileSync(claudePath, "utf8")).toBe(claudeOriginal);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe("statusline CLI & performance", () => {
  test("reads stdin JSON and renders statusline via src/cli.ts and bin/herdr-jev.js with env overrides", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "statusline-cli-home-"));
    const tempState = mkdtempSync(join(tmpdir(), "statusline-cli-state-"));
    try {
      const env = {
        ...process.env,
        HOME: tempHome,
        HERDR_JEV_STATE_DIR: tempState,
        HERDR_JEV_TEST_GUARD: "1",
        NO_COLOR: "1",
      };
      const payload = JSON.stringify({
        model: { display_name: "Claude Haiku" },
        workspace: { current_dir: REPO_DIR },
        context_window: { used_percentage: 25 },
      });

      const cliRes = spawnSync("bun", ["run", "src/cli.ts", "statusline", "--width", "90"], {
        cwd: REPO_DIR,
        env,
        input: payload,
        encoding: "utf8",
      });
      expect(cliRes.status).toBe(0);
      expect(cliRes.stdout).toContain("Claude Haiku");
      expect(cliRes.stdout).toContain("25%");

      const binRes = spawnSync("bun", ["bin/herdr-jev.js", "statusline", "--width", "60"], {
        cwd: REPO_DIR,
        env,
        input: "{invalid",
        encoding: "utf8",
      });
      expect(binRes.status).toBe(0);
      const binLines = binRes.stdout.trim().split("\n");
      expect(binLines.length).toBeGreaterThanOrEqual(1);
      expect(binLines.length).toBeLessThanOrEqual(2);

      // Rich colored powerline + round caps + tokyo-night via env vars
      const richEnv = { ...env, TERM: "xterm-256color" };
      delete richEnv.NO_COLOR;
      const styledRes = spawnSync("bun", ["run", "src/cli.ts", "statusline", "--width", "120"], {
        cwd: REPO_DIR,
        env: {
          ...richEnv,
          HERDR_JEV_STATUSLINE_STYLE: "powerline",
          HERDR_JEV_STATUSLINE_THEME: "tokyo-night",
          HERDR_JEV_STATUSLINE_CAPS: "round",
        },
        input: payload,
        encoding: "utf8",
      });
      expect(styledRes.status).toBe(0);
      expect(styledRes.stdout).toContain("\ue0b6");
      expect(styledRes.stdout).toContain("\x1b[48;2;");

      const agyInstallDry = spawnSync("bun", ["run", "src/cli.ts", "statusline", "install", "--target", "agy", "--dry-run"], {
        cwd: REPO_DIR,
        env,
        encoding: "utf8",
      });
      expect(agyInstallDry.status).toBe(0);
      expect(agyInstallDry.stdout).toContain("Dry run (agy)");
      expect(agyInstallDry.stdout).toContain(".gemini/antigravity-cli/settings.json");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
      rmSync(tempState, { recursive: true, force: true });
    }
  });

  test("readBoundedStdin resolves with partial input when stdin never ends", async () => {
    const stdin = new PassThrough();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("readBoundedStdin hung when stdin never ended")), 2000);
    });
    try {
      const pending = readBoundedStdin(stdin, 1024, 100);
      stdin.write("partial");
      const result = await Promise.race([pending, deadline]);
      expect(result).toBe("partial");
    } finally {
      if (timer) clearTimeout(timer);
      stdin.destroy();
    }
  });

  test("readBoundedStdin stops the stream when the timeout fires", async () => {
    const stdin = new PassThrough();
    try {
      const result = await readBoundedStdin(stdin, 1024, 100);
      expect(result).toBe("");
      expect(stdin.destroyed || stdin.isPaused()).toBe(true);
    } finally {
      stdin.destroy();
    }
  });

  test("renders well within <30ms performance budget", () => {
    const input = sampleRichInput();
    const state = sampleIdleState({ activeRuns: 2 });
    const start = performance.now();
    for (let i = 0; i < 100; i++) {
      renderStatusLine(input, state, 140, { env: CLEAN_ENV });
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs / 100).toBeLessThan(5);
  });
});

describe("statusline session spend budget cue", () => {
  test("leaves default statusline output completely unchanged when budget is unset or zero", () => {
    const base = sampleRichInput();
    const withoutBudget = renderStatusLine(base, sampleIdleState(), 140, { env: CLEAN_ENV });
    const withZeroInput = renderStatusLine(
      { ...base, cost: { ...base.cost, budget_usd: 0 } },
      sampleIdleState(),
      140,
      { env: CLEAN_ENV },
    );
    const withZeroEnv = renderStatusLine(base, sampleIdleState(), 140, {
      env: { ...CLEAN_ENV, HERDR_JEV_SESSION_BUDGET_USD: "0" },
    });

    expect(withZeroInput).toBe(withoutBudget);
    expect(withZeroEnv).toBe(withoutBudget);
    expect(stripAnsi(withoutBudget)).toContain("$1.72 · 4m06s");
    expect(stripAnsi(withoutBudget)).not.toContain("/$");
  });

  test("renders compact budget cue (<75% neutral, >=75% amber, >=90% red) across powerline, arc, and minimal styles", () => {
    const base = sampleRichInput();

    // <75%: neutral accent (no amber/red on cost)
    const under = renderStatusLine(
      { ...base, cost: { total_cost_usd: 2.5, total_duration_ms: 60_000, budget_usd: 5 } },
      sampleIdleState(),
      160,
      { env: CLEAN_ENV },
    );
    expect(stripAnsi(under)).toContain("$2.50/$5 50%");
    expect(under).toContain("\x1b[38;2;203;213;225m$2.50/$5 50%");

    // >=75% (76%): Arc Dark amber (#fbbf24 -> 251;191;36)
    const warn = renderStatusLine(
      { ...base, cost: { total_cost_usd: 3.8, total_duration_ms: 60_000, budget_usd: 5 } },
      sampleIdleState(),
      160,
      { env: CLEAN_ENV },
    );
    expect(stripAnsi(warn)).toContain("$3.80/$5 76%");
    expect(warn).toContain("\x1b[1m\x1b[38;2;251;191;36m$3.80/$5 76%\x1b[22m");

    // Exactly 75% via HERDR_JEV_SESSION_BUDGET_USD env var: amber
    const warnEnv = renderStatusLine(
      { ...base, cost: { total_cost_usd: 3.75, total_duration_ms: 60_000 } },
      sampleIdleState(),
      160,
      { env: { ...CLEAN_ENV, HERDR_JEV_SESSION_BUDGET_USD: "5" } },
    );
    expect(stripAnsi(warnEnv)).toContain("$3.75/$5 75%");
    expect(warnEnv).toContain("\x1b[1m\x1b[38;2;251;191;36m$3.75/$5 75%\x1b[22m");

    // >=90%: Arc Dark red (#f87171 -> 248;113;113)
    const crit = renderStatusLine(
      { ...base, cost: { total_cost_usd: 4.5, total_duration_ms: 60_000, budget_usd: 5 } },
      sampleIdleState(),
      160,
      { env: CLEAN_ENV },
    );
    expect(stripAnsi(crit)).toContain("$4.50/$5 90%");
    expect(crit).toContain("\x1b[1m\x1b[38;2;248;113;113m$4.50/$5 90%\x1b[22m");

    // Arc and minimal styles render the same cue & warning color
    const arcWarn = renderStatusLine(
      { ...base, cost: { total_cost_usd: 3.8, total_duration_ms: 60_000, budget_usd: 5 } },
      sampleIdleState({ style: "arc" }),
      140,
      { env: CLEAN_ENV },
    );
    expect(stripAnsi(arcWarn)).toContain("$3.80/$5 76%");
    expect(arcWarn).toContain("38;2;251;191;36m$3.80/$5 76%");

    const minimalCrit = renderStatusLine(
      { ...base, cost: { total_cost_usd: 5.0, budget_usd: 5 } },
      sampleIdleState({ style: "minimal" }),
      120,
      { env: CLEAN_ENV },
    );
    expect(stripAnsi(minimalCrit)).toContain("$5.00/$5 100%");
    expect(minimalCrit).toContain("38;2;248;113;113m$5.00/$5 100%");
  });

  test("ignores negative, NaN, Infinity, or non-numeric budget values and omits cue when total_cost_usd is missing", () => {
    const base = sampleRichInput();
    const baseline = renderStatusLine(base, sampleIdleState(), 140, { env: CLEAN_ENV });

    for (const bad of [-5, -0.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      const out = renderStatusLine(
        { ...base, cost: { ...base.cost, budget_usd: bad } },
        sampleIdleState(),
        140,
        { env: CLEAN_ENV },
      );
      expect(out).toBe(baseline);
    }

    for (const badEnv of ["-10", "abc", "NaN", "Infinity", ""]) {
      const out = renderStatusLine(base, sampleIdleState(), 140, {
        env: { ...CLEAN_ENV, HERDR_JEV_SESSION_BUDGET_USD: badEnv },
      });
      expect(out).toBe(baseline);
    }

    const noSpend = renderStatusLine(
      { ...base, cost: { budget_usd: 5 } },
      sampleIdleState({ noColor: true }),
      140,
      { env: CLEAN_ENV },
    );
    expect(noSpend).not.toContain("/$5");
  });
});
