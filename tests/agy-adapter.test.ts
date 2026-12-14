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
  redactSecrets,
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
      expect(runId).toMatch(/^agy-conv_abc_99-[0-9a-f]{8}$/);
      const runDir = join(stateDir, "runs", runId!);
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

  test("rotates 2MB->1MB preserving head start line and prevents displaced lock holders from overwriting newer events", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "agy-hook-lock-"));
    try {
      const env = { HERDR_JEV_STATE_DIR: stateDir, HERDR_PANE_ID: "w5:p2", HERDR_JEV_RUN_ID: "parent-from-run-id" };
      const runDir = join(stateDir, "runs", "agy-lock");
      const eventsPath = join(runDir, "events.jsonl");
      const lockPath = join(runDir, "events.lock");
      mkdirSync(runDir, { recursive: true });
      const headStart = {
        t: 1,
        type: "start",
        cli: "agy",
        sessionId: "lock",
        model: "gemini-3-pro",
        cwd: "/tmp/agy-rot",
        paneId: "w5:p2",
        parentRunId: "parent-from-run-id",
        pid: 12345,
      };
      const pad = Array.from({ length: 18000 }, (_, i) => JSON.stringify({ t: 2 + i, type: "status", pad: `${i}-${"y".repeat(96)}` }));
      writeFileSync(eventsPath, `${JSON.stringify(headStart)}\n${pad.join("\n")}\n`);
      expect(statSync(eventsPath).size).toBeGreaterThan(2 * 1024 * 1024);

      const batch = (tag: string) => ({
        runId: "agy-lock",
        sessionId: "lock",
        hookEvent: "PreInvocation",
        events: [{ t: 99999, type: "status", cli: "agy", tag }],
      });
      appendNormalizedEvents(batch("seed"), { env });
      expect(statSync(eventsPath).size).toBeLessThan(1.2 * 1024 * 1024);
      const afterRot = readEvents(eventsPath);
      expect(afterRot[0]).toEqual(headStart);
      expect(afterRot.filter((e) => e.type === "start")).toHaveLength(1);
      expect(afterRot.at(-1)).toMatchObject({ type: "status", tag: "seed" });

      // Displaced lock holder on fast append path (<2MB) must not overwrite newer events.
      const realReadSync = fs.readSync;
      let reclaimedFast = false;
      const fastSpy = spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
        const res = realReadSync(fd, buffer, offset, length, position);
        if (!reclaimedFast) {
          reclaimedFast = true;
          const old = (Date.now() - 31_000) / 1000;
          utimesSync(lockPath, old, old);
          const lock = acquireFileLock(lockPath);
          fs.writeFileSync(eventsPath, `${JSON.stringify({ t: 3, type: "start", cli: "agy" })}\n${JSON.stringify({ t: 4, type: "status", tag: "B" })}\n`, { mode: 0o600 });
          lock();
        }
        return res;
      }) as typeof fs.readSync);
      try {
        expect(() => appendNormalizedEvents(batch("A"), { env })).toThrow("events lock was reclaimed");
      } finally {
        fastSpy.mockRestore();
      }
      expect(reclaimedFast).toBe(true);
      expect(readFileSync(eventsPath, "utf8")).toContain('"tag":"B"');
      expect(readFileSync(eventsPath, "utf8")).not.toContain('"tag":"A"');
      expect(readdirSync(runDir).filter((name) => name.endsWith(".tmp") || name.startsWith("events.lock"))).toEqual([]);

      // Displaced lock holder on rotation path (>2MB) must unlink .tmp and not overwrite newer events.
      writeFileSync(eventsPath, `${JSON.stringify(headStart)}\n${pad.join("\n")}\n`);
      const realWrite = fs.writeFileSync;
      let reclaimedRot = false;
      const rotSpy = spyOn(fs, "writeFileSync").mockImplementation(((path: unknown, data: unknown, options?: unknown) => {
        if (!reclaimedRot && String(path).endsWith(".tmp")) {
          reclaimedRot = true;
          const old = (Date.now() - 31_000) / 1000;
          utimesSync(lockPath, old, old);
          const lock = acquireFileLock(lockPath);
          realWrite(eventsPath, `${JSON.stringify({ t: 5, type: "start", cli: "agy" })}\n${JSON.stringify({ t: 6, type: "status", tag: "C" })}\n`, { mode: 0o600 });
          lock();
        }
        return realWrite(path as never, data as never, options as never);
      }) as typeof fs.writeFileSync);
      try {
        expect(() => appendNormalizedEvents(batch("D"), { env })).toThrow("events lock was reclaimed");
      } finally {
        rotSpy.mockRestore();
      }
      expect(reclaimedRot).toBe(true);
      expect(readFileSync(eventsPath, "utf8")).toContain('"tag":"C"');
      expect(readFileSync(eventsPath, "utf8")).not.toContain('"tag":"D"');
      expect(readdirSync(runDir).filter((name) => name.endsWith(".tmp") || name.startsWith("events.lock"))).toEqual([]);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("prevents run-dir collisions (Q9), supports HERDR_JEV_RUN_ID lineage (Q6), and redacts @ in URL passwords (G1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-hook-q9-"));
    try {
      const stateDir = join(dir, "state");

      // Q9: clean IDs stay lossless; lossy or truncated IDs get collision-free sha256 suffixes.
      expect(sanitizeRunId("conv_clean-123")).toBe("agy-conv_clean-123");
      const lossyA = sanitizeRunId("conv/abc:99");
      const lossyB = sanitizeRunId("conv:abc/99");
      expect(lossyA).toMatch(/^agy-conv_abc_99-[0-9a-f]{8}$/);
      expect(lossyB).toMatch(/^agy-conv_abc_99-[0-9a-f]{8}$/);
      expect(lossyA).not.toBe(lossyB);

      const longPrefix = "a".repeat(70);
      const truncA = sanitizeRunId(`${longPrefix}1`);
      const truncB = sanitizeRunId(`${longPrefix}2`);
      expect(truncA!.length).toBeLessThanOrEqual(64);
      expect(truncB!.length).toBeLessThanOrEqual(64);
      expect(truncA).not.toBe(truncB);

      // Missing conversationId with transcriptPath derives deterministic hash (never agy-default).
      const tx1 = join(dir, "t1.jsonl");
      const tx2 = join(dir, "t2.jsonl");
      const txRun1 = processAgyHookInput(
        JSON.stringify({ hookEventName: "SessionStart", transcriptPath: tx1, cwd: "/tmp/work///" }),
        { env: { HERDR_JEV_STATE_DIR: stateDir, HERDR_JEV_RUN_ID: "lineage-from-run-id" }, now: 1000 },
      );
      const txRun2 = processAgyHookInput(
        JSON.stringify({ hookEventName: "SessionStart", transcriptPath: tx2 }),
        { env: { HERDR_JEV_STATE_DIR: stateDir }, now: 1001 },
      );
      expect(txRun1).not.toBeNull();
      expect(txRun2).not.toBeNull();
      expect(txRun1).not.toBe(txRun2);
      expect(txRun1).not.toContain("agy-default");
      expect(txRun1).toContain("agy-tx-");
      expect(readEvents(txRun1!)[0]).toMatchObject({
        type: "start",
        cli: "agy",
        parentRunId: "lineage-from-run-id",
      });

      // Missing conversationId AND missing transcriptPath skips cleanly (no agy-default).
      const skipped = processAgyHookInput(
        JSON.stringify({ hookEventName: "SessionStart" }),
        { env: { HERDR_JEV_STATE_DIR: stateDir }, now: 1002 },
      );
      expect(skipped).toBeNull();
      expect(existsSync(join(stateDir, "runs", "agy-default"))).toBe(false);

      // G1: URL with '@' in password redacts cleanly through agy adapter.
      const urlWithAt = ["https://user", ":", "pa@ss@host.example/path email@domain.example"].join("");
      expect(redactSecrets(urlWithAt)).toBe(["https://user", ":", "[REDACTED]@host.example/path email@domain.example"].join(""));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("honors HERDR_JEV_DISABLE=1 kill-switch and skips unlinked ephemeral tmpdir runs while allowing explicit state/linkage", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-hook-guards-"));
    try {
      const explicitState = join(dir, "explicit-state");
      const xdgState = join(dir, "xdg-state");
      const fakeHome = join(dir, "home");
      mkdirSync(fakeHome, { recursive: true });
      const tempWorkspace = join(tmpdir(), "ephemeral-scratch-worker");

      // 1. HERDR_JEV_DISABLE=1 is a fail-open no-op even when HERDR_JEV_STATE_DIR is set.
      const disabledEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: fakeHome,
        HERDR_JEV_STATE_DIR: explicitState,
        HERDR_JEV_DISABLE: "1",
        HERDR_JEV_TEST_GUARD: "1",
      };
      const disabledPayload = JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "conv-disabled",
        cwd: "/opt/real-project",
      });
      expect(processAgyHookInput(disabledPayload, { env: disabledEnv, now: 1000 })).toBeNull();
      const disabledCli = runAgyHook(disabledPayload, disabledEnv);
      expect(disabledCli.status).toBe(0);
      expect(disabledCli.stdout).toBe("{}\n");
      expect(disabledCli.stderr).toBe("");
      expect(existsSync(join(explicitState, "runs"))).toBe(false);

      // 2. Unset HERDR_JEV_STATE_DIR + no Herdr linkage + cwd inside os.tmpdir() -> skip cleanly.
      const unlinkedEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: fakeHome,
        XDG_STATE_HOME: xdgState,
        HERDR_JEV_TEST_GUARD: "1",
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      };
      const tempPayload = JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "conv-ephemeral-tmp",
        cwd: tempWorkspace,
      });
      expect(processAgyHookInput(tempPayload, { env: unlinkedEnv, now: 1001 })).toBeNull();
      const tempCli = runAgyHook(tempPayload, unlinkedEnv);
      expect(tempCli.status).toBe(0);
      expect(tempCli.stdout).toBe("{}\n");
      expect(tempCli.stderr).toBe("");
      expect(existsSync(join(xdgState, "herdr-jev", "runs"))).toBe(false);

      // Non-tmpdir cwd (including sibling prefix like /tmp-not-tmp) is NOT skipped.
      const realProjectPath = process.platform === "win32" ? "C:\\real-project" : `${resolve(tmpdir())}-not-tmp/proj`;
      const realProjectRes = processAgyHookInput(
        JSON.stringify({
          hookEventName: "SessionStart",
          conversationId: "conv-real-proj",
          cwd: realProjectPath,
        }),
        { env: unlinkedEnv, now: 1002 },
      );
      expect(realProjectRes).toBe(join(xdgState, "herdr-jev", "runs", "agy-conv-real-proj", "events.jsonl"));
      expect(existsSync(realProjectRes!)).toBe(true);

      // 3. Explicit HERDR_JEV_STATE_DIR allows tmpdir cwd (preserves unit test contract).
      const explicitRes = processAgyHookInput(tempPayload, {
        env: { ...unlinkedEnv, HERDR_JEV_STATE_DIR: explicitState },
        now: 1003,
      });
      expect(explicitRes).toBe(join(explicitState, "runs", "agy-conv-ephemeral-tmp", "events.jsonl"));
      expect(existsSync(explicitRes!)).toBe(true);

      // 4. Explicit Herdr linkage (HERDR_PANE_ID) allows tmpdir cwd even without HERDR_JEV_STATE_DIR.
      const linkedRes = processAgyHookInput(tempPayload, {
        env: { ...unlinkedEnv, HERDR_PANE_ID: "w1:p5" },
        now: 1004,
      });
      expect(linkedRes).toBe(join(xdgState, "herdr-jev", "runs", "agy-conv-ephemeral-tmp", "events.jsonl"));
      expect(existsSync(linkedRes!)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
