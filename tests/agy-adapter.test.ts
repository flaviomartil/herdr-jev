import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  acquireFileLock,
  appendNormalizedEvents,
  processAgyHookInput,
  readLatestTranscriptUsage,
  resolveStateRoot,
  sanitizeRunId,
} from "../adapters/agy/herdr-jev-hook.js";
import { POSIX_MODES } from "./helpers.js";

const REPO_DIR = resolve(import.meta.dir, "..");
const HOOK_SCRIPT = join(REPO_DIR, "adapters", "agy", "herdr-jev-hook.js");

function runAgyHook(payload: string, env: NodeJS.ProcessEnv) {
  return spawnSync("bun", [HOOK_SCRIPT], {
    cwd: REPO_DIR,
    env,
    input: payload,
    encoding: "utf8",
  });
}

function readEvents(eventsPath: string) {
  return readFileSync(eventsPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("agy hook adapter", () => {
  test("handles camelCase agy 1.5.30 lifecycle events, emits receipts, summaries, durationMs, model changes, and transcript usage", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-hook-life-"));
    try {
      const stateDir = join(dir, "state");
      const transcriptPath = join(dir, "transcript.jsonl");
      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ type: "user", content: "hi" }),
          JSON.stringify({
            type: "model",
            step_index: 3,
            model: "gemini-3-flash",
            input_tokens: 500,
            output_tokens: 120,
            cache_read_tokens: 300,
          }),
        ].join("\n") + "\n",
      );

      const env = {
        ...process.env,
        HERDR_JEV_STATE_DIR: stateDir,
        HERDR_PANE_ID: "w3:p1",
        HERDR_JEV_PARENT: "w1:p1",
        HERDR_JEV_PARENT_RUN_ID: "parent-agy-1",
      };
      const base = {
        conversationId: "conv/abc:99",
        workspacePaths: ["/tmp/agy-repo"],
        transcriptPath,
        modelName: "gemini-3-flash",
        lastUserInput: "SECRET_USER_PROMPT",
        cwd: "/tmp/agy-repo",
      };

      const startRes = runAgyHook(JSON.stringify({ ...base, hookEventName: "SessionStart" }), env);
      expect(startRes.status).toBe(0);
      expect(startRes.stdout).toBe("{}\n");

      processAgyHookInput(JSON.stringify({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }), { env, now: 1000 });
      processAgyHookInput(
        JSON.stringify({
          ...base,
          hookEventName: "PreToolUse",
          toolCall: { id: "tc-1", name: "edit_file", args: { Path: "/tmp/agy-repo/src/main.ts", Replacement: "SECRET_BODY" } },
        }),
        { env, now: 1100 },
      );
      processAgyHookInput(
        JSON.stringify({
          ...base,
          hookEventName: "PostToolUse",
          toolCall: { id: "tc-1", name: "edit_file", args: { Path: "/tmp/agy-repo/src/main.ts", Replacement: "SECRET_BODY" } },
        }),
        { env, now: 1185 },
      );

      const fakeSk = ["s", "k-agysecret1234567890"].join("");
      processAgyHookInput(
        JSON.stringify({
          ...base,
          modelName: "gemini-3-pro",
          hookEventName: "PostToolUse",
          toolCall: { id: "tc-2", name: "run_command", args: { CommandLine: `TOKEN=${fakeSk} bun test` } },
          error: "exit status 1",
        }),
        { env, now: 1300 },
      );

      processAgyHookInput(
        JSON.stringify({ ...base, modelName: "gemini-3-pro", hookEventName: "PostInvocation", invocationNum: 0 }),
        { env, now: 1400 },
      );
      // Duplicate PostInvocation with same step_index must not duplicate usage.
      processAgyHookInput(
        JSON.stringify({ ...base, modelName: "gemini-3-pro", hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }),
        { env, now: 1500 },
      );

      const runId = sanitizeRunId(base.conversationId);
      expect(runId).toBe("agy-conv_abc_99");
      const runDir = join(stateDir, "runs", runId);
      const eventsPath = join(runDir, "events.jsonl");
      if (POSIX_MODES) expect(statSync(runDir).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(eventsPath).mode & 0o777).toBe(0o600);

      const raw = readFileSync(eventsPath, "utf8");
      expect(raw).not.toContain("SECRET_USER_PROMPT");
      expect(raw).not.toContain("SECRET_BODY");
      expect(raw).not.toContain("agysecret1234567890");

      const events = readEvents(eventsPath);
      expect(events.find((e) => e.type === "start")).toMatchObject({
        cli: "agy",
        sessionId: "conv/abc:99",
        model: "gemini-3-flash",
        paneId: "w3:p1",
        parent: "w1:p1",
        parentRunId: "parent-agy-1",
      });

      const editDone = events.find((e) => e.type === "tool" && e.callId === "tc-1" && e.phase === "done");
      expect(editDone).toMatchObject({
        tool: "edit_file",
        status: "done",
        summary: "src/main.ts",
        durationMs: 85,
      });

      const cmdErr = events.find((e) => e.type === "tool" && e.callId === "tc-2");
      expect(cmdErr).toMatchObject({
        phase: "error",
        status: "error",
        exitCode: 1,
        model: "gemini-3-pro",
      });

      const receipt = events.find((e) => e.type === "receipt");
      expect(receipt).toMatchObject({
        kind: "test",
        ok: false,
        status: "fail",
        tool: "run_command",
        exitCode: 1,
      });

      const usages = events.filter((e) => e.type === "usage");
      expect(usages).toHaveLength(1);
      expect(usages[0]).toMatchObject({
        inputTokens: 500,
        outputTokens: 120,
        cacheReadTokens: 300,
        model: "gemini-3-flash",
        stepIndex: 3,
      });

      const stop = events.filter((e) => e.type === "status").at(-1);
      expect(stop).toMatchObject({ state: "idle", status: "idle", reason: "NO_TOOL_CALL" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back from isolated account dir to realHome, handles missing/symlink transcripts, and always fails open with {}", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-hook-resilience-"));
    try {
      const isolatedHome = join(dir, "ai-harness", "accounts", "antigravity", "slot1");
      const realHome = join(dir, "real-user");
      const realState = join(realHome, ".local", "state", "herdr-jev");
      mkdirSync(realState, { recursive: true });

      expect(
        resolveStateRoot(
          { HOME: isolatedHome, XDG_STATE_HOME: join(isolatedHome, ".local", "state") },
          { realHome },
        ),
      ).toBe(realState);

      const pluginState = join(dir, "plugin-state");
      expect(resolveStateRoot({ HERDR_PLUGIN_STATE_DIR: pluginState }, { realHome })).toBe(pluginState);

      const cfgHome = join(dir, "cfg");
      const toolState = join(dir, "tool-state");
      mkdirSync(join(cfgHome, "herdr-jev"), { recursive: true });
      writeFileSync(join(cfgHome, "herdr-jev", "tool-env.json"), JSON.stringify({ HERDR_JEV_STATE_DIR: toolState }));
      expect(resolveStateRoot({ XDG_CONFIG_HOME: cfgHome }, { realHome })).toBe(toolState);

      // Missing and symlinked transcripts must safely return null.
      expect(readLatestTranscriptUsage(join(dir, "missing.jsonl"))).toBeNull();
      const outsideTranscript = join(dir, "outside.jsonl");
      const symTranscript = join(dir, "sym.jsonl");
      writeFileSync(outsideTranscript, JSON.stringify({ step_index: 1, input_tokens: 99 }) + "\n");
      symlinkSync(outsideTranscript, symTranscript);
      expect(readLatestTranscriptUsage(symTranscript)).toBeNull();

      // Bounded tail read still parses the last line on files > 64KB.
      const bigTranscript = join(dir, "big.jsonl");
      const filler = Array.from({ length: 1000 }, (_, i) => JSON.stringify({ step_index: i, content: "z".repeat(80) }));
      filler.push(JSON.stringify({ step_index: 1000, model: "gemini-3-pro", input_tokens: 77, output_tokens: 11 }));
      writeFileSync(bigTranscript, `${filler.join("\n")}\n`);
      expect(readLatestTranscriptUsage(bigTranscript)).toMatchObject({
        stepIndex: 1000,
        inputTokens: 77,
        outputTokens: 11,
      });

      // Invalid stdin and unwritable state dir always print {} and exit 0.
      const blocking = join(dir, "not-a-dir");
      writeFileSync(blocking, "x");
      for (const bad of ["", "{invalid", "[]", "{}"]) {
        const res = runAgyHook(bad, { ...process.env, HERDR_JEV_STATE_DIR: join(dir, "empty") });
        expect(res.status).toBe(0);
        expect(res.stdout).toBe("{}\n");
        expect(res.stderr).toBe("");
      }
      const errRes = runAgyHook(
        JSON.stringify({ hookEventName: "SessionStart", conversationId: "c-err" }),
        { ...process.env, HERDR_JEV_STATE_DIR: blocking },
      );
      expect(errRes.status).toBe(0);
      expect(errRes.stdout).toBe("{}\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rotates 2MB->1MB and prevents displaced lock holders from overwriting newer events", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "agy-hook-lock-"));
    try {
      const env = { HERDR_JEV_STATE_DIR: stateDir };
      const runDir = join(stateDir, "runs", "agy-lock");
      const eventsPath = join(runDir, "events.jsonl");
      const lockPath = join(runDir, "events.lock");
      mkdirSync(runDir, { recursive: true });
      const pad = Array.from({ length: 18000 }, (_, i) => JSON.stringify({ t: 1, type: "status", pad: `${i}-${"y".repeat(96)}` }));
      writeFileSync(eventsPath, `${pad.join("\n")}\n`);
      expect(statSync(eventsPath).size).toBeGreaterThan(2 * 1024 * 1024);

      const batch = (tag: string) => ({
        runId: "agy-lock",
        sessionId: "lock",
        hookEvent: "PreInvocation",
        events: [{ t: 2, type: "status", cli: "agy", tag }],
      });
      appendNormalizedEvents(batch("seed"), { env });
      expect(statSync(eventsPath).size).toBeLessThan(1.5 * 1024 * 1024);

      const realWrite = fs.writeFileSync;
      let reclaimed = false;
      const spy = spyOn(fs, "writeFileSync").mockImplementation(((path: unknown, data: unknown, options?: unknown) => {
        if (!reclaimed && String(path).endsWith(".tmp")) {
          reclaimed = true;
          const old = (Date.now() - 31_000) / 1000;
          utimesSync(lockPath, old, old);
          const lock = acquireFileLock(lockPath);
          realWrite(eventsPath, `${JSON.stringify({ t: 3, type: "start", cli: "agy" })}\n${JSON.stringify({ t: 4, type: "status", tag: "B" })}\n`, { mode: 0o600 });
          lock();
        }
        return realWrite(path as never, data as never, options as never);
      }) as typeof fs.writeFileSync);
      try {
        expect(() => appendNormalizedEvents(batch("A"), { env })).toThrow("events lock was reclaimed");
      } finally {
        spy.mockRestore();
      }
      expect(readFileSync(eventsPath, "utf8")).toContain('"tag":"B"');
      expect(readdirSync(runDir).filter((name) => name.endsWith(".tmp") || name.startsWith("events.lock"))).toEqual([]);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
