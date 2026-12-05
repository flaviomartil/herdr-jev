import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultAgySettingsPath,
  defaultClaudeSettingsPath,
  installStatusLine,
  installStatusLineForTargets,
} from "../src/statusline/install.js";
import { loadStatusLineState, parseStatusLineInput, renderStatusLine } from "../src/statusline/render.js";

const REPO_DIR = resolve(import.meta.dir, "..");
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (s: string) => s.replace(ANSI_RE, "");

describe("statusline renderer", () => {
  test("renders calm 2-line Arc layout for rich payloads without pipe or ALL-CAPS clutter", () => {
    const out = renderStatusLine(
      {
        model: { id: "claude-opus-4-6", display_name: "Opus 4.6" },
        workspace: { current_dir: "/tmp/my-repo" },
        context_window: {
          used_percentage: 50,
          total_input_tokens: 12500,
          total_output_tokens: 2500,
        },
        cost: { total_cost_usd: 1.25, total_duration_ms: 125_000 },
        effort: "high",
        agent: { name: "implementer" },
      },
      {
        activeRuns: 2,
        lockouts: [{ key: "codex/gpt-5", reason: "quota", until: Date.now() + 60_000 }],
        git: { branch: "feat/demo", dirty: 3 },
        noColor: true,
      },
      100,
    );

    const lines = out.split("\n");
    expect(lines).toHaveLength(2);
    expect(out).not.toContain(" | ");
    expect(lines[0]).toContain("Opus 4.6");
    expect(lines[0]).toContain("high");
    expect(lines[0]).toContain("@implementer");
    expect(lines[0]).toContain("2 active");
    expect(lines[0]).toContain("my-repo (feat/demo *3)");
    expect(lines[1]).toContain("━━━━━───── 50%");
    expect(lines[1]).toContain("15.0k tok");
    expect(lines[1]).toContain("2m05s");
    expect(lines[1]).toContain("$1.25");
    expect(lines[1]).toContain("! codex/gpt-5 (quota)");
  });

  test("collapses clean minimal payload into 1 calm line and supports agy stdin fields", () => {
    const out = renderStatusLine(
      {
        conversation_id: "conv-1",
        model: { id: "gemini-3-8-pro", display_name: "Gemini 3.8 Pro", effort: "high" },
        cwd: "/tmp/demo-app",
        context_window: { used_percentage: 25 },
        vcs: { type: "git", branch: "main", dirty: false },
      },
      {
        activeRuns: 0,
        lockouts: [],
        git: null,
        noColor: true,
      },
      100,
    );

    const lines = out.split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Gemini 3.8 Pro");
    expect(lines[0]).toContain("high");
    expect(lines[0]).toContain("demo-app (main)");
    expect(lines[0]).toContain("25%");
    expect(lines[0]).not.toContain("health:ok");
    expect(lines[0]).not.toContain("$0.00");
    expect(lines[0]).not.toContain("0 active");
  });

  test("renders at most 2 compact rows at narrow width and reserves color for active/warn/error", () => {
    const out = renderStatusLine(
      {
        model: { display_name: "Sonnet 4.6" },
        workspace: { current_dir: "/tmp/very-long-repository-name-for-narrow-terminal" },
        context_window: { used_percentage: 75, total_input_tokens: 4000, total_output_tokens: 1000 },
        cost: { total_cost_usd: 0.42, total_duration_ms: 45_000 },
        effort: "medium",
        agent: "reviewer",
      },
      {
        activeRuns: 1,
        lockouts: [{ key: "agy/gemini", reason: "overload" }],
        git: { branch: "main", dirty: 0 },
        noColor: false,
      },
      60,
    );

    const lines = out.split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(stripAnsi(line).length).toBeLessThanOrEqual(60);
    }
    expect(stripAnsi(lines[1]!)).toContain("75%");
    expect(stripAnsi(lines[1]!)).toContain("━");
    expect(stripAnsi(lines[1]!)).toContain("! 1 lockout");
    expect(out).toContain("38;5;");
  });

  test("parseStatusLineInput fails open on empty and invalid JSON", () => {
    expect(parseStatusLineInput("")).toEqual({});
    expect(parseStatusLineInput("   ")).toEqual({});
    expect(parseStatusLineInput("{bad json")).toEqual({});
    expect(parseStatusLineInput("[]")).toEqual({});
  });

  test("loadStatusLineState counts live runs and active lockouts from HERDR_JEV_STATE_DIR", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "statusline-state-"));
    try {
      const activeDir = join(stateDir, "runs", "codex-active-1");
      const doneDir = join(stateDir, "runs", "claude-done-1");
      const idleOpencodeDir = join(stateDir, "runs", "opencode-idle-1");
      mkdirSync(activeDir, { recursive: true });
      mkdirSync(doneDir, { recursive: true });
      mkdirSync(idleOpencodeDir, { recursive: true });

      const now = 1_700_000_000_000;
      writeFileSync(join(activeDir, "events.jsonl"), `${JSON.stringify({ t: now - 1000, type: "start", pid: 111 })}\n`);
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

      const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, now);
      expect(state.activeRuns).toBe(1);
      expect(state.lockouts).toHaveLength(1);
      expect(state.lockouts[0]!.key).toBe("codex/gpt-5");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("loadStatusLineState skips symlinked or oversized health.json and bounds oversized events.jsonl", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "statusline-bound-"));
    try {
      const now = 1_700_000_000_000;
      const runDir = join(stateDir, "runs", "codex-big-1");
      mkdirSync(runDir, { recursive: true });
      const padding = `${JSON.stringify({ t: now - 5000, type: "out", line: "x".repeat(500) })}\n`.repeat(600);
      const tailEvent = `${JSON.stringify({ t: now - 1000, type: "start", pid: 333 })}\n`;
      writeFileSync(join(runDir, "events.jsonl"), padding + tailEvent);

      const realTarget = join(stateDir, "real-health.json");
      writeFileSync(realTarget, JSON.stringify({ lockouts: { "codex/a": { reason: "quota", at: now } } }));
      symlinkSync(realTarget, join(stateDir, "health.json"));

      const state = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir }, now);
      expect(state.activeRuns).toBe(1);
      expect(state.lockouts).toEqual([]);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("statusline installer", () => {
  test("dry-run prints diff without modifying settings, install backs up, and uninstall restores", () => {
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

      const uninstalled = installStatusLine({ settingsPath, backupPath, uninstall: true });
      expect(uninstalled.applied).toBe(true);
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
});

describe("statusline CLI", () => {
  test("reads stdin JSON and renders statusline via src/cli.ts and bin/herdr-jev.js", () => {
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
});
