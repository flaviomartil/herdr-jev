import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pluginModule, { HerdrJevPlugin, acquireFileLock, classifyVerificationCommand, redactSecrets, resolveStateRoot, sanitizeRunId } from "../adapters/opencode/herdr-jev.js";
import { spyOn } from "bun:test";
import { defaultOpencodePluginDest, defaultOpencodePluginSource, installAdapter } from "../src/adapters/install.js";
import { loadHudState } from "../src/hud/state.js";

const REPO_DIR = resolve(import.meta.dir, "..");

describe("opencode v2 adapter plugin", () => {
  test("exports OpenCode v2.2.5 contract and records session, tools, and redacted receipts", async () => {
    expect(pluginModule.id).toBe("herdr-jev");
    expect(typeof pluginModule.server).toBe("function");
    expect(typeof pluginModule.setup).toBe("function");

    const stateDir = mkdtempSync(join(tmpdir(), "opencode-adapter-state-"));
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = stateDir;

    try {
      const hooks = await HerdrJevPlugin({ directory: "/tmp/demo-app" });

      await hooks.event({ event: { type: "session.created", properties: { info: { id: "ses_123" } } } });
      await hooks["chat.message"]({ sessionID: "ses_123" });

      const fakeTok = ['TO', 'KEN=', 'supersecretvalue123'].join('');
      const fakeSk = ['s', 'k-abc12345678901234567'].join('');
      const envCmd = `${fakeTok} bun test`;

      await hooks["tool.execute.before"](
        { sessionID: "ses_123", callID: "call-1", tool: "bash" },
        { args: { command: envCmd } },
      );
      await hooks["tool.execute.after"](
        { sessionID: "ses_123", callID: "call-1", tool: "bash", args: { command: envCmd } },
        { output: `${['Bea', 'rer '].join('')}${fakeSk} 5 pass`, metadata: { exit: 0 } },
      );

      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              sessionID: "ses_123",
              callID: "call-1",
              tool: "bash",
              state: {
                status: "completed",
                input: { command: "bun test" },
                output: "5 pass",
                metadata: { exit: 0 },
              },
            },
          },
        },
      });

      await hooks["tool.execute.before"](
        { sessionID: "ses_123", callID: "call-2", tool: "bash" },
        { args: { command: "bun run lint" } },
      );
      await hooks["tool.execute.after"](
        { sessionID: "ses_123", callID: "call-2", tool: "bash", args: { command: "bun run lint" } },
        { output: "lint failed", metadata: { exit: 1 }, isError: true },
      );

      await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_123" } } });
      await hooks.event({ event: { type: "session.deleted", properties: { sessionID: "ses_123" } } });

      const eventsPath = join(stateDir, "runs", "opencode-ses_123", "events.jsonl");
      expect(existsSync(eventsPath)).toBe(true);
      const events = readFileSync(eventsPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));

      const receipts = events.filter((e) => e.type === "receipt");
      expect(receipts).toHaveLength(2);
      expect(receipts[0]!.kind).toBe("test");
      expect(receipts[0]!.status).toBe("pass");
      expect(receipts[0]!.command).not.toContain("supersecretvalue123");
      expect(receipts[0]!.command).toContain("[REDACTED]");
      expect(receipts[0]!.summary).not.toContain("abc12345678901234567");
      expect(receipts[0]!.summary).toContain("[REDACTED]");
      expect(receipts[1]!.kind).toBe("lint");
      expect(receipts[1]!.status).toBe("fail");

      const hudState = loadHudState({ stateDir, sessionsDbPath: join(stateDir, "none.sqlite3") });
      expect(hudState.evidence.some((e) => e.kind === "test" && e.status === "pass")).toBe(true);
      expect(hudState.evidence.some((e) => e.kind === "lint" && e.status === "fail")).toBe(true);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("keeps redacted failure details in receipts and toasts from both tool completion paths", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "opencode-details-"));
    const prev = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = stateDir;
    try {
      const messages: string[] = [];
      const hooks = await HerdrJevPlugin({
        client: { tui: { showToast: ({ body }: { body: { message: string } }) => messages.push(body.message) } },
        toastDebounceMs: 0,
      });
      const input = { sessionID: "details", tool: "bash", args: { command: "bun test" } };
      await hooks["tool.execute.after"](input, { output: "", stderr: "boom", metadata: { exit: 1 } });
      await hooks["tool.execute.after"](input, { output: "starting", error: { message: "bad config" } });
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool", sessionID: input.sessionID, tool: input.tool,
              state: { status: "error", input: input.args, stdout: "starting", stderr: "broken TOKEN=verysecret999" },
            },
          },
        },
      });
      await hooks["tool.execute.after"](input, { output: "  ", stdout: "1 pass", stderr: "warning", exitCode: 0 });
      const receipts = readFileSync(join(stateDir, "runs", "opencode-details", "events.jsonl"), "utf8")
        .trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === "receipt");
      expect(receipts.map(event => event.summary)).toEqual(["boom", "bad config", "broken TOKEN=[REDACTED]", "1 pass"]);
      expect(messages).toEqual(["Jev: test failed: boom", "Jev: test failed: bad config", "Jev: test failed: broken TOKEN=[REDACTED]"]);
    } finally {
      if (prev === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prev;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("fails open when state path is unwritable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-failopen-"));
    const blockingFile = join(dir, "not-a-dir");
    writeFileSync(blockingFile, "x");
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = blockingFile;
    try {
      const hooks = await HerdrJevPlugin({ directory: dir });
      await hooks["tool.execute.before"](
        { sessionID: "ses_err", callID: "c1", tool: "bash" },
        { args: { command: "bun test" } },
      );
      await hooks["tool.execute.after"](
        { sessionID: "ses_err", callID: "c1", tool: "bash", args: { command: "bun test" } },
        { output: "ok", metadata: { exit: 0 } },
      );
      expect(true).toBe(true);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("classifies test, lint, and build commands and redacts secrets", () => {
    expect(classifyVerificationCommand("bun test tests/hud.test.ts")).toBe("test");
    expect(classifyVerificationCommand("tsc --noEmit")).toBe("lint");
    expect(classifyVerificationCommand("npm run build")).toBe("build");
    expect(classifyVerificationCommand("ls -la")).toBeNull();

    const fakeUrl = ['https://user', ':', 'topsecret@example.com'].join('');
    const fakeGhp = ['g', 'hp_1234567890abcdef'].join('');
    const fakeJwtHeader = ['e', 'yJhbGciOiJIUzI1NiJ9'].join('');
    const fakeJwt = `${fakeJwtHeader}.eyJzdWIiOiIxMjM0NSJ9.sig12345`;
    const redacted = redactSecrets(
      `${fakeUrl} ${fakeGhp} --to${'ken'} "my secret value" --api-${'key'} 'another secret' ${['Bea', 'rer'].join('')} ${fakeJwt}`,
    );
    expect(redacted).not.toContain("topsecret");
    expect(redacted).not.toContain(fakeGhp);
    expect(redacted).not.toContain("my secret value");
    expect(redacted).not.toContain("another secret");
    expect(redacted).not.toContain(fakeJwtHeader);
    expect(redacted).toContain('--token "[REDACTED]"');
    expect(redacted).toContain("--api-key '[REDACTED]'");
  });

  test("emits secret-redacted high-signal TUI toasts with per-session debounce", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "opencode-toast-state-"));
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = stateDir;

    try {
      let currentMs = 10_000;
      const toasts: Array<{ message: string; variant: string; duration?: number }> = [];
      const client = {
        tui: {
          showToast: async ({ body }: { body: { message: string; variant: string; duration?: number } }) => {
            toasts.push(body);
          },
        },
      };

      const hooks = await HerdrJevPlugin({
        directory: "/tmp/demo-app",
        client,
        toastDebounceMs: 4000,
        now: () => currentMs,
      });

      const fakeSk = ["s", "k-toastsecret1234567890"].join("");
      const fakeTok = ["API_TO", "KEN=", "verysecret999"].join("");

      // Non-verification tool calls and passing checks must not emit immediate toasts.
      await hooks["tool.execute.after"](
        { sessionID: "ses_ok", callID: "c-ls", tool: "bash", args: { command: "ls -la" } },
        { output: "README.md", metadata: { exit: 0 } },
      );
      await hooks["tool.execute.after"](
        { sessionID: "ses_ok", callID: "c-test", tool: "bash", args: { command: "bun test" } },
        { output: "10 pass", metadata: { exit: 0 } },
      );
      expect(toasts).toHaveLength(0);

      // Clean run completion emits one success toast, and session.deleted does not duplicate it.
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_ok" } } });
      await hooks.event({ event: { type: "session.deleted", properties: { sessionID: "ses_ok" } } });
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.variant).toBe("success");
      expect(toasts[0]!.message).toContain("1 check passed");

      // Verification failure emits an error toast with secrets redacted.
      await hooks["tool.execute.after"](
        { sessionID: "ses_fail", callID: "c-fail-1", tool: "bash", args: { command: "bun run lint" } },
        { output: `lint failed with ${fakeTok} and ${fakeSk}`, metadata: { exit: 1 }, isError: true },
      );
      expect(toasts).toHaveLength(2);
      expect(toasts[1]!.variant).toBe("error");
      expect(toasts[1]!.message).toContain("lint failed");
      expect(toasts[1]!.message).not.toContain("verysecret999");
      expect(toasts[1]!.message).not.toContain("toastsecret1234567890");
      expect(toasts[1]!.message).toContain("[REDACTED]");

      // Rapid follow-up on the same session is debounced.
      currentMs += 500;
      await hooks["tool.execute.after"](
        { sessionID: "ses_fail", callID: "c-fail-2", tool: "bash", args: { command: "bun test" } },
        { output: "second failure", metadata: { exit: 1 }, isError: true },
      );
      expect(toasts).toHaveLength(2);

      // Separate session is NOT blocked by ses_fail's debounce window; retry emits warning with redaction.
      await hooks.event({
        event: {
          type: "session.status",
          properties: {
            sessionID: "ses_retry",
            status: {
              type: "retry",
              attempt: 2,
              message: `rate limited using ${["Bea", "rer "].join("")}${fakeSk}`,
            },
          },
        },
      });
      expect(toasts).toHaveLength(3);
      expect(toasts[2]!.variant).toBe("warning");
      expect(toasts[2]!.message).toContain("retry #2");
      expect(toasts[2]!.message).not.toContain("toastsecret1234567890");
      expect(toasts[2]!.message).toContain("[REDACTED]");

      // After debounce window elapses, ses_fail can emit again.
      currentMs += 5000;
      await hooks.event({
        event: {
          type: "session.failover",
          properties: { sessionID: "ses_fail", reason: "switched fallback model" },
        },
      });
      expect(toasts).toHaveLength(4);
      expect(toasts[3]!.variant).toBe("warning");
      expect(toasts[3]!.message).toContain("failover");

      await hooks["tool.execute.after"](
        { sessionID: "ses_error", tool: "bash", args: { command: "bun test" } },
        { output: "1 pass", exitCode: 0 },
      );
      await hooks.event({
        event: { type: "session.status", properties: { sessionID: "ses_error", status: { type: "error", blocked: true } } },
      });
      const lastEvent = readFileSync(join(stateDir, "runs", "opencode-ses_error", "events.jsonl"), "utf8")
        .trim().split("\n").at(-1)!;
      expect(JSON.parse(lastEvent)).toMatchObject({ type: "status", state: "error", status: "error" });
      await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_error" } } });
      await hooks.event({ event: { type: "session.deleted", properties: { sessionID: "ses_error" } } });
      expect(toasts.filter(toast => toast.variant === "success")).toHaveLength(1);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("handles absent or throwing client.tui.showToast without disrupting event recording", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "opencode-toast-noop-"));
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = stateDir;

    try {
      // Missing client.tui.showToast
      const hooksNoTui = await HerdrJevPlugin({ directory: "/tmp/demo-app", client: {} });
      await hooksNoTui["tool.execute.after"](
        { sessionID: "ses_notui", callID: "c1", tool: "bash", args: { command: "bun test" } },
        { output: "failed test", metadata: { exit: 1 }, isError: true },
      );

      // Throwing synchronous and rejecting async showToast
      let calls = 0;
      const hooksThrowing = await HerdrJevPlugin({
        directory: "/tmp/demo-app",
        toastDebounceMs: 0,
        client: {
          tui: {
            showToast: () => {
              calls += 1;
              if (calls === 1) throw new Error("tui unavailable");
              return Promise.reject(new Error("async tui error"));
            },
          },
        },
      });
      await hooksThrowing["tool.execute.after"](
        { sessionID: "ses_throw", callID: "c1", tool: "bash", args: { command: "bun test" } },
        { output: "failed test", metadata: { exit: 1 }, isError: true },
      );
      await hooksThrowing.event({
        event: { type: "session.status", properties: { sessionID: "ses_throw", status: { type: "retry", attempt: 1 } } },
      });

      expect(calls).toBe(2);
      expect(existsSync(join(stateDir, "runs", "opencode-ses_notui", "events.jsonl"))).toBe(true);
      expect(existsSync(join(stateDir, "runs", "opencode-ses_throw", "events.jsonl"))).toBe(true);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("emits slash-prefixed model IDs, blocked/working permission & question events, summaries, durationMs, usage, and child subSessionId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-rich-events-"));
    const stateDir = join(dir, "state");
    const prevEnv = {
      HERDR_JEV_STATE_DIR: process.env.HERDR_JEV_STATE_DIR,
      HERDR_PANE_ID: process.env.HERDR_PANE_ID,
      HERDR_JEV_PARENT: process.env.HERDR_JEV_PARENT,
      HERDR_JEV_PARENT_RUN_ID: process.env.HERDR_JEV_PARENT_RUN_ID,
    };
    process.env.HERDR_JEV_STATE_DIR = stateDir;
    process.env.HERDR_PANE_ID = "w2:p4";
    process.env.HERDR_JEV_PARENT = "w2:p1";
    process.env.HERDR_JEV_PARENT_RUN_ID = "parent-oc-1";

    try {
      let currentMs = 2000;
      const hooks = await HerdrJevPlugin({ directory: "/tmp/demo-app", now: () => currentMs });

      await hooks["chat.message"]({
        sessionID: "ses_root",
        model: { providerID: "opencode-go", modelID: "muse-ember-1.1-free" },
      });
      await hooks.event({
        event: {
          type: "session.updated",
          properties: { info: { id: "ses_child", parentID: "ses_root" } },
        },
      });

      // Non-shell tool call in child session preserves subSessionId under root log path.
      await hooks["tool.execute.before"](
        { sessionID: "ses_child", callID: "edit-1", tool: "edit" },
        { args: { file_path: "/tmp/demo-app/src/index.ts", new_string: "NEVER_STORE_BODY" } },
      );
      currentMs += 75;
      await hooks["tool.execute.after"](
        { sessionID: "ses_child", callID: "edit-1", tool: "edit" },
        { output: "updated" },
      );

      // Permission & question lifecycle -> blocked / working.
      await hooks.event({
        event: {
          type: "permission.asked",
          properties: { sessionID: "ses_child", permission: "bash: bun test" },
        },
      });
      await hooks.event({
        event: {
          type: "permission.replied",
          properties: { sessionID: "ses_child", reply: "allow" },
        },
      });
      await hooks.event({
        event: {
          type: "question.asked",
          properties: { sessionID: "ses_root", title: "Pick branch" },
        },
      });
      await hooks.event({
        event: {
          type: "question.rejected",
          properties: { sessionID: "ses_root" },
        },
      });

      // Real usage from message.updated (deduped) + step-finish + failover model change.
      await hooks.event({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-1",
              sessionID: "ses_root",
              role: "assistant",
              providerID: "opencode-go",
              modelID: "muse-ember-1.1-free",
              tokens: { input: 240, output: 60, cache: { read: 80 } },
              cost: 0.001,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-1",
              sessionID: "ses_root",
              role: "assistant",
              providerID: "opencode-go",
              modelID: "muse-ember-1.1-free",
              tokens: { input: 240, output: 60, cache: { read: 80 } },
              cost: 0.001,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "sf-1",
              messageID: "msg-1",
              sessionID: "ses_child",
              type: "step-finish",
              tokens: { input: 100, output: 20, cache: { read: 10 } },
              cost: 0.0004,
            },
          },
        },
      });
      // Identical message.updated + step-finish sharing messageID must emit once.
      await hooks.event({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-dup",
              sessionID: "ses_root",
              role: "assistant",
              providerID: "opencode-go",
              modelID: "muse-ember-1.1-free",
              tokens: { input: 1200, output: 300, cache: { read: 500 } },
              cost: 0.0042,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part_sf1",
              messageID: "msg-dup",
              sessionID: "ses_root",
              type: "step-finish",
              tokens: { input: 1200, output: 300, cache: { read: 500 } },
              cost: 0.0042,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "model.failover",
          properties: {
            sessionID: "ses_root",
            to: { providerID: "opencode-go", modelID: "beam-free" },
            reason: "rate limit",
          },
        },
      });

      const eventsPath = join(stateDir, "runs", sanitizeRunId("ses_root"), "events.jsonl");
      expect(existsSync(eventsPath)).toBe(true);
      expect(existsSync(join(stateDir, "runs", sanitizeRunId("ses_child"), "events.jsonl"))).toBe(false);
      const raw = readFileSync(eventsPath, "utf8");
      expect(raw).not.toContain("NEVER_STORE_BODY");
      const events = raw.trim().split("\n").map((line) => JSON.parse(line));

      const start = events.find((e) => e.type === "start");
      expect(start).toMatchObject({
        cli: "opencode",
        sessionId: "ses_root",
        model: "opencode-go/muse-ember-1.1-free",
        paneId: "w2:p4",
        parent: "w2:p1",
        parentRunId: "parent-oc-1",
        pid: process.pid,
      });

      const editDone = events.find((e) => e.type === "tool" && e.phase === "done");
      expect(editDone).toMatchObject({
        sessionId: "ses_root",
        subSessionId: "ses_child",
        tool: "edit",
        summary: "src/index.ts",
        durationMs: 75,
        model: "opencode-go/muse-ember-1.1-free",
      });

      expect(events.some((e) => e.type === "status" && e.status === "blocked" && e.reason === "approval" && e.subSessionId === "ses_child")).toBe(true);
      expect(events.some((e) => e.type === "status" && e.status === "working" && e.reason === "approval_replied" && e.subSessionId === "ses_child")).toBe(true);
      expect(events.some((e) => e.type === "status" && e.status === "blocked" && e.reason === "question")).toBe(true);
      expect(events.some((e) => e.type === "status" && e.status === "working" && e.reason === "question_rejected")).toBe(true);
      expect(events.some((e) => e.type === "status" && e.status === "retry" && e.model === "opencode-go/beam-free")).toBe(true);

      const usages = events.filter((e) => e.type === "usage");
      expect(usages).toHaveLength(3);
      expect(usages[0]).toMatchObject({ inputTokens: 240, outputTokens: 60, cacheReadTokens: 80, costUsd: 0.001, model: "opencode-go/muse-ember-1.1-free" });
      expect(usages[1]).toMatchObject({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, costUsd: 0.0004, subSessionId: "ses_child" });
      expect(usages[2]).toMatchObject({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 500, costUsd: 0.0042, model: "opencode-go/muse-ember-1.1-free" });

      // Bounded URL userinfo redaction must redact up to the LAST '@' in authority without backtracking.
      const fakeUrlInput = ["https://u", ":", "p@host.example/path email@domain.example"].join("");
      const fakeUrlRedacted = ["https://u", ":", "[REDACTED]@host.example/path email@domain.example"].join("");
      expect(redactSecrets(fakeUrlInput)).toBe(fakeUrlRedacted);
      const fakeUrlAtPass = ["https://user", ":", "pa@ss@host.example/path email@domain.example"].join("");
      expect(redactSecrets(fakeUrlAtPass)).toBe(["https://user", ":", "[REDACTED]@host.example/path email@domain.example"].join(""));
      expect(redactSecrets(`https://a:${":".repeat(3000)}end`).startsWith("https://a:")).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("eliminates multi-step usage double-counting between step-finish and cumulative message.updated (Q14) and reads HERDR_JEV_RUN_ID lineage (Q6)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-q14-q6-"));
    const stateDir = join(dir, "state");
    const prevEnv = {
      HERDR_JEV_STATE_DIR: process.env.HERDR_JEV_STATE_DIR,
      HERDR_JEV_PARENT_RUN_ID: process.env.HERDR_JEV_PARENT_RUN_ID,
      HERDR_JEV_RUN_ID: process.env.HERDR_JEV_RUN_ID,
    };
    process.env.HERDR_JEV_STATE_DIR = stateDir;
    delete process.env.HERDR_JEV_PARENT_RUN_ID;
    process.env.HERDR_JEV_RUN_ID = "wrapper-oc-77";

    try {
      const hooks = await HerdrJevPlugin({ directory: "/tmp/demo-app///" });

      // 2-step message: step-finish #1 -> message.updated (cum #1) -> step-finish #2 -> message.updated (cum #1+#2)
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-sf-1",
              messageID: "msg-2step",
              sessionID: "ses_q14",
              type: "step-finish",
              tokens: { input: 100, output: 40, cache: { read: 20 } },
              cost: 0.001,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-2step",
              sessionID: "ses_q14",
              role: "assistant",
              tokens: { input: 100, output: 40, cache: { read: 20 } },
              cost: 0.001,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-sf-2",
              messageID: "msg-2step",
              sessionID: "ses_q14",
              type: "step-finish",
              tokens: { input: 150, output: 60, cache: { read: 30 } },
              cost: 0.0015,
            },
          },
        },
      });
      // Duplicate redelivery of step-finish #2 must be ignored.
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-sf-2",
              messageID: "msg-2step",
              sessionID: "ses_q14",
              type: "step-finish",
              tokens: { input: 150, output: 60, cache: { read: 30 } },
              cost: 0.0015,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-2step",
              sessionID: "ses_q14",
              role: "assistant",
              tokens: { input: 250, output: 100, cache: { read: 50 } },
              cost: 0.0025,
            },
          },
        },
      });

      // Reverse order on a second message: message.updated arrives before step-finish.
      await hooks.event({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-rev",
              sessionID: "ses_q14",
              role: "assistant",
              tokens: { input: 50, output: 10, cache: { read: 5 } },
              cost: 0.0005,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-rev-1",
              messageID: "msg-rev",
              sessionID: "ses_q14",
              type: "step-finish",
              tokens: { input: 50, output: 10, cache: { read: 5 } },
              cost: 0.0005,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.updated",
          properties: {
            info: {
              id: "msg-rev",
              sessionID: "ses_q14",
              role: "assistant",
              tokens: { input: 120, output: 30, cache: { read: 15 } },
              cost: 0.0012,
            },
          },
        },
      });
      await hooks.event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              id: "part-rev-2",
              messageID: "msg-rev",
              sessionID: "ses_q14",
              type: "step-finish",
              tokens: { input: 70, output: 20, cache: { read: 10 } },
              cost: 0.0007,
            },
          },
        },
      });

      const eventsPath = join(stateDir, "runs", sanitizeRunId("ses_q14"), "events.jsonl");
      expect(existsSync(eventsPath)).toBe(true);
      const events = readFileSync(eventsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));

      expect(events[0]).toMatchObject({
        type: "start",
        cli: "opencode",
        sessionId: "ses_q14",
        parentRunId: "wrapper-oc-77",
      });

      const usages = events.filter((e) => e.type === "usage");
      const sum = (field: string) => usages.reduce((acc, ev) => acc + (ev[field] ?? 0), 0);
      // msg-2step (250/100/50/0.0025) + msg-rev (120/30/15/0.0012) = 370/130/65/0.0037 (NOT 2x!).
      expect(sum("inputTokens")).toBe(370);
      expect(sum("outputTokens")).toBe(130);
      expect(sum("cacheReadTokens")).toBe(65);
      expect(sum("costUsd")).toBeCloseTo(0.0037, 8);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves HERDR_PLUGIN_STATE_DIR/tool-env.json, rotates 2MB->1MB preserving head start, uses fast append-only path, and protects displaced lock holders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-lock-rotate-"));
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    try {
      const pluginState = join(dir, "plugin-state");
      expect(resolveStateRoot({ HERDR_PLUGIN_STATE_DIR: pluginState })).toBe(pluginState);

      const cfgHome = join(dir, "cfg");
      const toolState = join(dir, "tool-state");
      mkdirSync(join(cfgHome, "herdr-jev"), { recursive: true });
      writeFileSync(join(cfgHome, "herdr-jev", "tool-env.json"), JSON.stringify({ HERDR_JEV_STATE_DIR: toolState }));
      expect(resolveStateRoot({ XDG_CONFIG_HOME: cfgHome })).toBe(toolState);

      const stateDir = join(dir, "state");
      process.env.HERDR_JEV_STATE_DIR = stateDir;
      const runDir = join(stateDir, "runs", sanitizeRunId("ses_rot"));
      mkdirSync(runDir, { recursive: true });
      const eventsPath = join(runDir, "events.jsonl");
      const lockPath = join(runDir, "events.lock");
      const headStart = {
        t: 1,
        type: "start",
        cli: "opencode",
        sessionId: "ses_rot",
        model: "opencode-go/beam-free",
        cwd: dir,
        paneId: "w4:p2",
        parentRunId: "parent-rot-1",
        pid: process.pid,
      };
      const pad = Array.from({ length: 18000 }, (_, i) => JSON.stringify({ t: 2 + i, type: "status", pad: `${i}-${"x".repeat(96)}` }));
      writeFileSync(eventsPath, `${JSON.stringify(headStart)}\n${pad.join("\n")}\n`);
      expect(statSync(eventsPath).size).toBeGreaterThan(2 * 1024 * 1024);

      const hooks = await HerdrJevPlugin({ directory: dir });
      await hooks["chat.message"]({ sessionID: "ses_rot" });
      const afterSize = statSync(eventsPath).size;
      expect(afterSize).toBeLessThan(1.5 * 1024 * 1024);
      const afterEvents = readFileSync(eventsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(afterEvents[0]).toEqual(headStart);

      // Fast append-only path on <2MB file must append without .tmp rewrite.
      const appendSpy = spyOn(fs, "appendFileSync");
      const writeSpy = spyOn(fs, "writeFileSync");
      try {
        await hooks["chat.message"]({ sessionID: "ses_rot" });
      } finally {
        expect(appendSpy).toHaveBeenCalled();
        expect(writeSpy).not.toHaveBeenCalled();
        appendSpy.mockRestore();
        writeSpy.mockRestore();
      }

      // Displaced lock holder on fast append path (<2MB) must not overwrite newer events.
      const realReadSync = fs.readSync;
      let displacedFast = false;
      const fastSpy = spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
        const res = realReadSync(fd, buffer, offset, length, position);
        if (!displacedFast) {
          displacedFast = true;
          const old = (Date.now() - 31_000) / 1000;
          utimesSync(lockPath, old, old);
          const lock = acquireFileLock(lockPath);
          fs.writeFileSync(eventsPath, `${JSON.stringify({ t: 99, type: "status", marker: "winner-fast" })}\n`, { mode: 0o600 });
          lock();
        }
        return res;
      }) as typeof fs.readSync);
      try {
        await hooks["chat.message"]({ sessionID: "ses_rot" });
      } finally {
        fastSpy.mockRestore();
      }
      expect(displacedFast).toBe(true);
      expect(readFileSync(eventsPath, "utf8").trim()).toBe(JSON.stringify({ t: 99, type: "status", marker: "winner-fast" }));
      expect(readdirSync(runDir).filter((name) => name.endsWith(".tmp") || name.startsWith("events.lock"))).toEqual([]);

      // Displaced lock holder on rotation path (>2MB) must not overwrite newer events.
      writeFileSync(eventsPath, `${JSON.stringify(headStart)}\n${pad.join("\n")}\n`);
      const realWrite = fs.writeFileSync;
      let displacedRot = false;
      const rotSpy = spyOn(fs, "writeFileSync").mockImplementation(((path: unknown, data: unknown, options?: unknown) => {
        if (!displacedRot && String(path).endsWith(".tmp")) {
          displacedRot = true;
          const old = (Date.now() - 31_000) / 1000;
          utimesSync(lockPath, old, old);
          const lock = acquireFileLock(lockPath);
          realWrite(eventsPath, `${JSON.stringify({ t: 100, type: "status", marker: "winner-rot" })}\n`, { mode: 0o600 });
          lock();
        }
        return realWrite(path as never, data as never, options as never);
      }) as typeof fs.writeFileSync);
      try {
        await hooks["chat.message"]({ sessionID: "ses_rot" });
      } finally {
        rotSpy.mockRestore();
      }
      expect(displacedRot).toBe(true);
      expect(readFileSync(eventsPath, "utf8")).toContain('"marker":"winner-rot"');
      expect(readdirSync(runDir).filter((name) => name.endsWith(".tmp") || name.startsWith("events.lock"))).toEqual([]);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("opencode adapter installer", () => {
  test("validates absolute env vars, dest/backup paths, and refuses symlinks or directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-validate-"));
    try {
      const destFromRel = defaultOpencodePluginDest({ XDG_CONFIG_HOME: "relative/path", HOME: "/tmp/valid-home" });
      expect(destFromRel).toBe("/tmp/valid-home/.config/opencode/plugins/herdr-jev.js");

      expect(() => installAdapter("opencode", { destPath: "relative/herdr-jev.js" })).toThrow("absolute");
      expect(() => installAdapter("opencode", { destPath: join(dir, "bad.txt") })).toThrow(".js");
      expect(() => installAdapter("opencode", { destPath: defaultOpencodePluginSource() })).toThrow("source path");

      const same = join(dir, "plugin.js");
      expect(() => installAdapter("opencode", { destPath: same, backupPath: same })).toThrow("backup path");
      expect(() => installAdapter("opencode", { destPath: same, backupPath: "rel.bak" })).toThrow("absolute");

      const targetDir = join(dir, "dir.js");
      mkdirSync(targetDir);
      expect(() => installAdapter("opencode", { destPath: targetDir })).toThrow("non-file");

      const realFile = join(dir, "real.js");
      const symFile = join(dir, "sym.js");
      writeFileSync(realFile, "// real\n");
      symlinkSync(realFile, symFile);
      expect(() => installAdapter("opencode", { destPath: symFile })).toThrow("symlink");

      const outsideDir = join(dir, "outside-plugins");
      const symDir = join(dir, "sym-plugins");
      mkdirSync(outsideDir);
      symlinkSync(outsideDir, symDir);
      expect(() => installAdapter("opencode", { destPath: join(symDir, "herdr-jev.js") })).toThrow("symlinked directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bundles standalone opencode plugin that passes node --check and dynamic import() outside the repo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-standalone-"));
    const stateDir = join(dir, "state");
    const prevStateDir = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = stateDir;
    try {
      const destPath = join(dir, "plugins", "herdr-jev.js");
      const backupPath = `${destPath}.bak`;

      const first = installAdapter("opencode", { destPath, backupPath });
      expect(first.applied).toBe(true);
      expect(first.changed).toBe(true);

      const second = installAdapter("opencode", { destPath, backupPath });
      expect(second.applied).toBe(false);
      expect(second.changed).toBe(false);

      const installedSource = readFileSync(destPath, "utf8");
      expect(installedSource).not.toContain("../shared/events-runtime.js");
      expect(installedSource).toContain("HerdrJevPlugin");

      const check = spawnSync("node", ["--check", destPath], { encoding: "utf8" });
      expect(check.status).toBe(0);

      const loaded = await import(pathToFileURL(destPath).href);
      expect(loaded.default.id).toBe("herdr-jev");
      expect(typeof loaded.HerdrJevPlugin).toBe("function");
      const urlAt = ["https://user", ":", "pa@ss@host.example/x email@domain.example"].join("");
      expect(loaded.redactSecrets(urlAt)).toBe(["https://user", ":", "[REDACTED]@host.example/x email@domain.example"].join(""));

      const hooks = await loaded.HerdrJevPlugin({ directory: dir });
      await hooks.event({ event: { type: "session.created", properties: { info: { id: "ses_standalone" } } } });
      expect(existsSync(join(stateDir, "runs", "opencode-ses_standalone", "events.jsonl"))).toBe(true);
    } finally {
      if (prevStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = prevStateDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("dry-run previews without writing and install backs up existing plugin", () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-install-"));
    try {
      const destPath = join(dir, "plugins", "herdr-jev.js");
      const backupPath = `${destPath}.bak`;

      const dry = installAdapter("opencode", { destPath, backupPath, dryRun: true });
      expect(dry.applied).toBe(false);
      expect(dry.changed).toBe(true);
      expect(existsSync(destPath)).toBe(false);

      mkdirSync(join(dir, "plugins"), { recursive: true });
      writeFileSync(destPath, "// old plugin\n");

      const res = installAdapter("opencode", { destPath, backupPath });
      expect(res.applied).toBe(true);
      expect(res.backedUp).toBe(true);
      expect(readFileSync(backupPath, "utf8")).toBe("// old plugin\n");
      expect(readFileSync(destPath, "utf8")).toContain("HerdrJevPlugin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves an existing backup when the new plugin write fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-install-fail-"));
    try {
      const destDir = join(dir, "plugins");
      mkdirSync(destDir, { recursive: true });
      const destPath = join(destDir, `${"a".repeat(250)}.js`);
      const backupPath = join(dir, "herdr-jev.js.bak");
      writeFileSync(destPath, "// old plugin\n");
      writeFileSync(backupPath, "// previous backup\n");

      expect(() => installAdapter("opencode", { destPath, backupPath })).toThrow();
      expect(readFileSync(destPath, "utf8")).toBe("// old plugin\n");
      expect(readFileSync(backupPath, "utf8")).toBe("// previous backup\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI adapter install opencode --dry-run exits 0", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "adapter-cli-home-"));
    try {
      const res = spawnSync("bun", ["run", "src/cli.ts", "adapter", "install", "opencode", "--dry-run"], {
        cwd: REPO_DIR,
        env: { ...process.env, HOME: tempHome, XDG_CONFIG_HOME: join(tempHome, ".config") },
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("Dry run (opencode)");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
