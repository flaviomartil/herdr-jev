import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderHudFrame } from "../src/hud/render.js";
import { runHud } from "../src/hud/runner.js";
import { loadHudState } from "../src/hud/state.js";

const REPO_DIR = resolve(import.meta.dir, "..");

function createTestSessionsDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      session_key TEXT PRIMARY KEY,
      client TEXT NOT NULL,
      boot_id TEXT NOT NULL,
      state TEXT NOT NULL,
      state_version INTEGER NOT NULL DEFAULT 0,
      active_tool_digest TEXT,
      recovery_attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.query(
    "INSERT INTO sessions (session_key, client, boot_id, state, state_version, recovery_attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("sess-agy-1", "antigravity", "b1", "active", 1, 0, "2026-11-29T01:00:00Z", "2026-11-29T02:00:00Z");
  db.query(
    "INSERT INTO sessions (session_key, client, boot_id, state, state_version, recovery_attempts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("sess-pi-1", "pi", "b2", "recoverable", 2, 1, "2026-11-29T00:00:00Z", "2026-11-29T01:30:00Z");
  db.close();
}

describe("hud state aggregator", () => {
  test("aggregates runs, evidence, health, and read-only sqlite sessions without modifying DB", () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-state-"));
    try {
      const stateDir = join(dir, "state");
      const runDir = join(stateDir, "runs", "opencode-sess1");
      mkdirSync(runDir, { recursive: true });
      const now = 1_700_000_000_000;
      writeFileSync(
        join(runDir, "events.jsonl"),
        [
          JSON.stringify({ t: now - 5000, type: "start", cli: "opencode", model: "qwen", cwd: "/tmp/proj" }),
          JSON.stringify({ t: now - 2000, type: "tool", cli: "opencode", tool: "bash", status: "done", command: "bun test" }),
          JSON.stringify({
            t: now - 1000,
            type: "receipt",
            cli: "opencode",
            kind: "test",
            status: "pass",
            exitCode: 0,
            command: "bun test",
            summary: "12 pass",
          }),
        ].join("\n") + "\n",
      );

      writeFileSync(
        join(stateDir, "health.json"),
        JSON.stringify({
          lockouts: { "codex/gpt-5": { reason: "quota", at: now - 1000, until: now + 90_000 } },
          breakers: { claude: { fails: 3, openUntil: now + 15_000, cooldownMs: 15_000 } },
        }),
      );

      const dbPath = join(dir, "sessions.sqlite3");
      createTestSessionsDb(dbPath);
      const dbBefore = readFileSync(dbPath);

      const state = loadHudState({ stateDir, sessionsDbPath: dbPath, now });
      const dbAfter = readFileSync(dbPath);
      expect(dbAfter.equals(dbBefore)).toBe(true);

      const agy = state.agents.harnesses.find((h) => h.harness === "agy");
      const opencode = state.agents.harnesses.find((h) => h.harness === "opencode");
      const pi = state.agents.harnesses.find((h) => h.harness === "pi");
      expect(agy?.active).toBe(1);
      expect(opencode?.running).toBe(1);
      expect(pi?.recoverable).toBe(1);

      expect(state.evidence).toHaveLength(1);
      expect(state.evidence[0]!.kind).toBe("test");
      expect(state.evidence[0]!.status).toBe("pass");
      expect(state.health.activeLockouts).toBe(1);
      expect(state.health.openBreakers).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles missing state files and missing sqlite db gracefully", () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-empty-"));
    try {
      const state = loadHudState({
        stateDir: join(dir, "missing-state"),
        sessionsDbPath: join(dir, "missing.sqlite3"),
      });
      expect(state.agents.harnesses.map((h) => h.harness)).toEqual(["claude", "codex", "agy", "opencode", "pi"]);
      expect(state.agents.runs).toEqual([]);
      expect(state.evidence).toEqual([]);
      expect(state.health.lockouts).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bounds events.jsonl tail reads and skips oversized or symlinked health.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-bound-"));
    try {
      const now = 1_700_000_000_000;
      const runDir = join(dir, "runs", "opencode-huge");
      mkdirSync(runDir, { recursive: true });
      const padding = `${JSON.stringify({ t: now - 5000, type: "out", line: "a".repeat(500) })}\n`.repeat(650);
      const receipt = `${JSON.stringify({
        t: now - 1000,
        type: "receipt",
        cli: "opencode",
        kind: "test",
        status: "pass",
        exitCode: 0,
        command: "bun test",
        summary: "tail ok",
      })}\n`;
      writeFileSync(join(runDir, "events.jsonl"), padding + receipt);

      const oversized = join(dir, "oversized-health.json");
      writeFileSync(oversized, JSON.stringify({ lockouts: {}, pad: "x".repeat(70 * 1024) }));
      const stateOversized = loadHudState({
        stateDir: dir,
        healthPath: oversized,
        sessionsDbPath: join(dir, "none.sqlite3"),
        now,
      });
      expect(stateOversized.evidence).toHaveLength(1);
      expect(stateOversized.evidence[0]!.summary).toBe("tail ok");
      expect(stateOversized.health.lockouts).toEqual([]);

      const realTarget = join(dir, "real-health.json");
      writeFileSync(realTarget, JSON.stringify({ lockouts: { "codex/x": { reason: "quota", at: now } } }));
      const symlinkHealth = join(dir, "symlink-health.json");
      symlinkSync(realTarget, symlinkHealth);
      const stateSymlink = loadHudState({
        stateDir: dir,
        healthPath: symlinkHealth,
        sessionsDbPath: join(dir, "none.sqlite3"),
        now,
      });
      expect(stateSymlink.health.lockouts).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles blocked/retry statuses, usage aggregation, receipt.ok, and head+tail >256KB start metadata on x<base36>-<n> runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-contract-"));
    try {
      const now = 1_700_000_000_000;
      const bigRun = join(dir, "runs", "xabc123-1");
      mkdirSync(bigRun, { recursive: true });
      const startLine = JSON.stringify({ t: now - 10_000, type: "start", cli: "opencode", model: "opencode-go/muse-ember-1.1-free", cwd: "/tmp/oc-proj" }) + "\n";
      const padding = (JSON.stringify({ t: now - 5_000, type: "out", line: "y".repeat(500) }) + "\n").repeat(600);
      const tailLines = [
        JSON.stringify({ t: now - 3_000, type: "tool", phase: "start", callId: "call_1", tool: "Bash", summary: "bun test" }),
        JSON.stringify({ t: now - 2_500, type: "tool", phase: "done", callId: "call_1", tool: "Bash", exitCode: 0, summary: "bun test" }),
        JSON.stringify({ t: now - 2_000, type: "usage", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400, costUsd: 0.05 }),
        JSON.stringify({ t: now - 1_500, type: "usage", inputTokens: 800, outputTokens: 100, costUsd: 0.02 }),
        JSON.stringify({ t: now - 1_000, type: "receipt", kind: "test", ok: true, tool: "bun", summary: "all green" }),
        JSON.stringify({ t: now - 500, type: "status", status: "blocked", reason: "approval", message: "Need OK" }),
      ].join("\n") + "\n";
      writeFileSync(join(bigRun, "events.jsonl"), startLine + padding + tailLines);

      const retryRun = join(dir, "runs", "xabc123-2");
      mkdirSync(retryRun, { recursive: true });
      writeFileSync(
        join(retryRun, "events.jsonl"),
        [
          JSON.stringify({ t: now - 4_000, type: "start", cli: "agy", model: "gemini-3-pro", cwd: "/tmp/agy-proj" }),
          JSON.stringify({ t: now - 1_000, type: "status", status: "retry", reason: "rate_limit" }),
        ].join("\n") + "\n",
      );

      const state = loadHudState({ stateDir: dir, sessionsDbPath: join(dir, "none.sqlite3"), now });
      const ocRun = state.agents.runs.find((r) => r.runId === "xabc123-1");
      expect(ocRun).toMatchObject({
        harness: "opencode",
        model: "opencode-go/muse-ember-1.1-free",
        cwd: "/tmp/oc-proj",
        state: "blocked",
        lastActivity: "blocked: approval",
        toolCount: 1,
        usage: { inputTokens: 2000, outputTokens: 400, cacheReadTokens: 400 },
      });
      expect(ocRun?.usage?.costUsd).toBeCloseTo(0.07, 6);
      expect(ocRun?.usagePartial).toBe(true);
      expect(state.agents.harnesses.find((h) => h.harness === "opencode")).toMatchObject({ active: 1, blocked: 1 });
      expect(state.evidence.find((e) => e.runId === "xabc123-1" && e.kind === "test")).toMatchObject({ status: "pass", summary: "all green" });

      const agyRun = state.agents.runs.find((r) => r.runId === "xabc123-2");
      expect(agyRun).toMatchObject({ harness: "agy", state: "retry", lastActivity: "retry: rate_limit" });
      expect(agyRun?.usagePartial).toBeUndefined();
      expect(state.agents.harnesses.find((h) => h.harness === "agy")).toMatchObject({ active: 1, retry: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sets usagePartial only when truncated and isolates child subSessionId status from active root blocked status", () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-q10-q12-"));
    try {
      const now = 1_700_000_000_000;
      // Non-truncated run with usage + child subSessionId activity after root blocked status.
      const smallRun = join(dir, "runs", "opencode-sub1");
      mkdirSync(smallRun, { recursive: true });
      writeFileSync(
        join(smallRun, "events.jsonl"),
        [
          JSON.stringify({ t: now - 5_000, type: "start", cli: "opencode", model: "opencode-go/beam-free", cwd: "/tmp/sub", sessionId: "ses_r1" }),
          JSON.stringify({ t: now - 4_000, type: "status", status: "blocked", reason: "approval", sessionId: "ses_r1" }),
          JSON.stringify({ t: now - 3_000, type: "tool", phase: "done", callId: "c1", tool: "read", summary: "README.md", sessionId: "ses_r1", subSessionId: "ses_c1" }),
          JSON.stringify({ t: now - 2_000, type: "usage", inputTokens: 300, outputTokens: 50, costUsd: 0.01, sessionId: "ses_r1", subSessionId: "ses_c1" }),
          JSON.stringify({ t: now - 1_000, type: "status", status: "working", sessionId: "ses_r1", subSessionId: "ses_c1" }),
          JSON.stringify({ t: now - 500, type: "status", status: "idle", sessionId: "ses_r1", subSessionId: "ses_c1" }),
        ].join("\n") + "\n",
      );

      // Truncated >256KB run WITHOUT usage -> usagePartial must stay undefined.
      const bigNoUsage = join(dir, "runs", "codex-big-nousage");
      mkdirSync(bigNoUsage, { recursive: true });
      const padding = (JSON.stringify({ t: now - 5_000, type: "out", line: "z".repeat(500) }) + "\n").repeat(600);
      writeFileSync(
        join(bigNoUsage, "events.jsonl"),
        JSON.stringify({ t: now - 9_000, type: "start", cli: "codex", cwd: "/tmp/nousage" }) + "\n" + padding,
      );

      // AgY Stop emits status: "idle" without an exit event while host PID remains alive -> must NOT count as active/running.
      const agyIdleRun = join(dir, "runs", "agy-stopped-idle");
      mkdirSync(agyIdleRun, { recursive: true });
      writeFileSync(
        join(agyIdleRun, "events.jsonl"),
        [
          JSON.stringify({ t: now - 3_000, type: "start", cli: "agy", pid: process.pid, model: "gemini-4-pro", cwd: "/tmp/agy" }),
          JSON.stringify({ t: now - 2_000, type: "status", status: "working" }),
          JSON.stringify({ t: now - 1_000, type: "status", status: "idle", reason: "done" }),
        ].join("\n") + "\n",
      );

      // Symlinked events.jsonl must be ignored.
      const symRun = join(dir, "runs", "codex-symlink");
      mkdirSync(symRun, { recursive: true });
      symlinkSync(join(smallRun, "events.jsonl"), join(symRun, "events.jsonl"));

      const state = loadHudState({ stateDir: dir, sessionsDbPath: join(dir, "none.sqlite3"), now });
      expect(state.agents.runs.find((r) => r.runId === "codex-symlink")).toBeUndefined();

      const agyRun = state.agents.runs.find((r) => r.runId === "agy-stopped-idle");
      expect(agyRun?.state).toBe("idle");
      expect(state.agents.harnesses.find((h) => h.harness === "agy")).toMatchObject({ active: 0, running: 0, blocked: 0, retry: 0 });

      const subRun = state.agents.runs.find((r) => r.runId === "opencode-sub1");
      expect(subRun).toMatchObject({
        state: "blocked",
        lastActivity: "blocked: approval",
        toolCount: 1,
        usage: { inputTokens: 300, outputTokens: 50, cacheReadTokens: 0 },
      });
      expect(subRun?.usagePartial).toBeUndefined();

      const noUsageRun = state.agents.runs.find((r) => r.runId === "codex-big-nousage");
      expect(noUsageRun?.usage).toBeUndefined();
      expect(noUsageRun?.usagePartial).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hud renderer and runner", () => {
  test("renders Agents, Evidence, and Health tabs with Arc-calm palette, sentence case, and progress bars", () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-render-"));
    try {
      const runDir = join(dir, "runs", "codex-render-1");
      mkdirSync(runDir, { recursive: true });
      const now = 1_700_000_000_000;
      writeFileSync(
        join(runDir, "events.jsonl"),
        [
          JSON.stringify({ t: now - 5000, type: "start", cli: "codex", model: "gpt-5", cwd: "/tmp/demo" }),
          JSON.stringify({
            t: now - 1000,
            type: "receipt",
            cli: "codex",
            kind: "test",
            status: "pass",
            exitCode: 0,
            command: "bun test",
            summary: "8 pass",
          }),
        ].join("\n") + "\n",
      );

      const state = loadHudState({ stateDir: dir, sessionsDbPath: join(dir, "none.sqlite3"), now });
      const agentsFrame = renderHudFrame(state, { tab: "agents", ansi: false, now });
      const agentsAnsi = renderHudFrame(state, { tab: "agents", ansi: true, now });
      const evidenceFrame = renderHudFrame(state, { tab: "evidence", ansi: false, now });
      const healthFrame = renderHudFrame(state, { tab: "health", ansi: false, now });

      expect(agentsFrame).toContain("◈ Herdr-Jev HUD");
      expect(agentsFrame).toContain("▸ 1 Agents");
      expect(agentsFrame).toContain("Harnesses");
      expect(agentsFrame).toContain("claude");
      expect(agentsFrame).toContain("opencode");
      expect(agentsFrame).toContain("━");
      expect(agentsFrame).toContain("─");
      expect(agentsFrame).not.toContain("RECENT RUNS & SESSIONS");
      expect(agentsAnsi).toContain("38;5;");

      expect(evidenceFrame).toContain("▸ 2 Evidence");
      expect(evidenceFrame).toContain("Verification receipts");
      expect(evidenceFrame).toContain("━━━━━━━━━━ 100%");
      expect(evidenceFrame).toContain("✓");

      expect(healthFrame).toContain("▸ 3 Health");
      expect(healthFrame).toContain("Failover lockouts");
      expect(healthFrame).toContain("Circuit breakers");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("interactive mode switches tabs on 1/2/3 and exits cleanly on q", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-interactive-"));
    try {
      let output = "";
      const fakeStdin = Object.assign(new EventEmitter(), {
        isTTY: true,
        setRawMode: () => {},
        resume: () => {},
        pause: () => {},
      });
      const fakeStdout = {
        isTTY: true,
        columns: 100,
        rows: 24,
        write: (s: string) => {
          output += s;
          return true;
        },
      };

      const done = runHud({
        stateDir: dir,
        sessionsDbPath: join(dir, "none.sqlite3"),
        interval: 5000,
        stdin: fakeStdin as any,
        stdout: fakeStdout,
        env: { ...process.env, NO_COLOR: "1" },
      });

      fakeStdin.emit("data", "2");
      fakeStdin.emit("data", "\x1b[3~");
      fakeStdin.emit("data", "\x1b[A");
      fakeStdin.emit("data", "3");
      fakeStdin.emit("data", "1");
      fakeStdin.emit("data", "q");

      const code = await done;
      expect(code).toBe(0);
      expect(output).toContain("▸ 2 Evidence");
      expect(output).toContain("▸ 3 Health");
      expect(output).toContain("▸ 1 Agents");
      expect(output).toContain("\x1b[?1049l");

      const afterTab2 = output.split("▸ 2 Evidence")[1]!.split("▸ 3 Health")[0]!;
      expect(afterTab2).not.toContain("▸ 1 Agents");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores ANSI escape sequences without triggering tabs and cleans up on stdin close or draw error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hud-cleanup-"));
    try {
      let rawMode = false;
      let paused = false;
      let output = "";
      const fakeStdin = Object.assign(new EventEmitter(), {
        isTTY: true,
        setRawMode: (mode: boolean) => { rawMode = mode; },
        resume: () => { paused = false; },
        pause: () => { paused = true; },
      });
      const fakeStdout = {
        isTTY: true,
        columns: 100,
        rows: 24,
        write: (s: string) => {
          output += s;
          return true;
        },
      };

      const closeRun = runHud({
        stateDir: dir,
        sessionsDbPath: join(dir, "none.sqlite3"),
        interval: 5000,
        stdin: fakeStdin as any,
        stdout: fakeStdout,
        env: { ...process.env, NO_COLOR: "1" },
      });
      expect(rawMode).toBe(true);
      fakeStdin.emit("data", "\x1b[3~");
      fakeStdin.emit("data", "\x1b[1~");
      expect(output).not.toContain("▸ 3 Health");
      fakeStdin.emit("end");
      expect(await closeRun).toBe(0);
      expect(rawMode).toBe(false);
      expect(paused).toBe(true);
      expect(output).toContain("\x1b[?25h\x1b[?1049l");

      output = "";
      const errRun = runHud({
        stateDir: dir,
        sessionsDbPath: join(dir, "none.sqlite3"),
        interval: 5000,
        stdin: fakeStdin as any,
        stdout: fakeStdout,
        loadState: () => { throw new Error("boom_draw"); },
      });
      await expect(errRun).rejects.toThrow("boom_draw");
      expect(rawMode).toBe(false);
      expect(paused).toBe(true);
      expect(output).toContain("\x1b[?25h\x1b[?1049l");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hud CLI", () => {
  test("supports --json and --once via src/cli.ts", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "hud-cli-home-"));
    const tempState = mkdtempSync(join(tmpdir(), "hud-cli-state-"));
    try {
      const env = {
        ...process.env,
        HOME: tempHome,
        HERDR_JEV_STATE_DIR: tempState,
        HERDR_JEV_TEST_GUARD: "1",
      };

      const jsonRes = spawnSync("bun", ["run", "src/cli.ts", "hud", "--json"], {
        cwd: REPO_DIR,
        env,
        encoding: "utf8",
      });
      expect(jsonRes.status).toBe(0);
      const parsed = JSON.parse(jsonRes.stdout);
      expect(parsed).toHaveProperty("generatedAt");
      expect(parsed).toHaveProperty("agents");
      expect(parsed).toHaveProperty("evidence");
      expect(parsed).toHaveProperty("health");

      const onceRes = spawnSync("bun", ["run", "src/cli.ts", "hud", "--once", "--tab", "health"], {
        cwd: REPO_DIR,
        env,
        encoding: "utf8",
      });
      expect(onceRes.status).toBe(0);
      expect(onceRes.stdout).toContain("Herdr-Jev HUD");
      expect(onceRes.stdout).toContain("Health");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
      rmSync(tempState, { recursive: true, force: true });
    }
  });
  test("rejects an invalid --tab or --interval with one line on stderr", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "hud-cli-home-"));
    const tempState = mkdtempSync(join(tmpdir(), "hud-cli-state-"));
    try {
      const env = {
        ...process.env,
        HOME: tempHome,
        USERPROFILE: tempHome,
        HERDR_JEV_STATE_DIR: tempState,
        HERDR_JEV_TEST_GUARD: "1",
      };
      const cases: Array<[string[], string]> = [
        [["--tab", "nope"], 'hud: Invalid HUD tab "nope". Expected agents, evidence, or health.'],
        [["--interval", "abc", "--once"], 'hud: Invalid HUD interval "abc". Expected >= 100 ms.'],
        [["--interval", "50", "--once"], 'hud: Invalid HUD interval "50". Expected >= 100 ms.'],
      ];
      for (const [args, message] of cases) {
        const res = spawnSync("bun", ["run", "src/cli.ts", "hud", ...args], {
          cwd: REPO_DIR,
          env,
          encoding: "utf8",
        });
        expect(res.status).toBe(1);
        expect(res.stdout).toBe("");
        expect(res.stderr).toBe(`${message}\n`);
      }

      const valid = spawnSync("bun", ["run", "src/cli.ts", "hud", "--once", "--tab", "evidence", "--interval", "500"], {
        cwd: REPO_DIR,
        env,
        encoding: "utf8",
      });
      expect(valid.status).toBe(0);
      expect(valid.stdout).toContain("Evidence");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
      rmSync(tempState, { recursive: true, force: true });
    }
  });
});
