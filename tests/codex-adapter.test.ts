import { describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { POSIX_MODES } from "./helpers.js";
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
  classifyVerificationCommand,
  normalizeCodexHookEvent,
  processCodexHookInput,
  redactSecrets,
  resolveStateRoot,
  sanitizeRunId,
} from "../adapters/codex/herdr-jev-hook.js";
import { buildReceiptEvent } from "../adapters/shared/events-runtime.js";
import { loadHudState } from "../src/hud/state.js";
import { loadStatusLineState } from "../src/statusline/render.js";

const REPO_DIR = resolve(import.meta.dir, "..");
const HOOK_SCRIPT = join(REPO_DIR, "adapters", "codex", "herdr-jev-hook.js");

function runHook(payload: string, env: NodeJS.ProcessEnv) {
  return spawnSync("bun", [HOOK_SCRIPT], {
    cwd: REPO_DIR,
    env,
    input: payload,
    encoding: "utf8",
  });
}

function eventsLockFixture(prefix: string) {
  const stateDir = mkdtempSync(join(tmpdir(), prefix));
  const runDir = join(stateDir, "runs", "run-owns");
  const lockPath = join(runDir, "events.lock");
  return {
    stateDir,
    runDir,
    lockPath,
    env: { HERDR_JEV_STATE_DIR: stateDir },
    batch: (tag: string) => ({
      runId: "run-owns",
      sessionId: "session-owns",
      events: [
        { t: 1, type: "start", cli: "codex", sessionId: "session-owns" },
        { t: 2, type: "status", tag },
      ],
    }),
    ageLock: () => {
      const old = (Date.now() - 31_000) / 1000;
      utimesSync(lockPath, old, old);
    },
    tags: () =>
      readFileSync(join(runDir, "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).tag)
        .filter(Boolean),
  };
}

function padEventsFile(eventsPath: string, sessionId: string) {
  const padding = Array.from({ length: 12000 }, (_, i) =>
    JSON.stringify({
      t: 1,
      type: "status",
      cli: "codex",
      sessionId,
      state: "working",
      pad: `${i}-${"x".repeat(96)}`,
    }),
  );
  writeFileSync(eventsPath, `${padding.join("\n")}\n`);
}

function spawnPromptHooks(env: NodeJS.ProcessEnv, sessionId: string, turnIds: string[]) {
  const children = turnIds.map((turnId) => ({
    turnId,
    child: spawn(process.execPath, [HOOK_SCRIPT], {
      cwd: REPO_DIR,
      env,
      stdio: ["pipe", "ignore", "ignore"],
    }),
  }));
  const exits = children.map(
    ({ child }) => new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code))),
  );
  return {
    send() {
      for (const { child, turnId } of children) {
        child.stdin!.end(JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, turn_id: turnId }));
      }
    },
    exits() {
      return Promise.all(exits);
    },
  };
}

function readEvents(eventsPath: string) {
  return readFileSync(eventsPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe("codex headless hook emitter", () => {
  test("keeps receipt status, fallback summary and exit code consistent on conflicting failure signals", () => {
    const base = { t: 1, cli: "codex", sessionId: "checks", kind: "test", tool: "Bash", command: "bun test" };
    expect(buildReceiptEvent({ ...base, failed: false, exitCode: 7 })).toMatchObject({
      ok: false, status: "fail", exitCode: 7, summary: "test failed",
    });
    const failure = normalizeCodexHookEvent({
      hook_event_name: "PostToolUseFailure", tool_name: base.tool, tool_input: { command: base.command },
      tool_response: { exit_code: 0 },
    });
    expect(failure?.events[0]).toMatchObject({ type: "tool", phase: "error", exitCode: 0 });
    expect(failure?.events[1]).toMatchObject({
      type: "receipt", ok: false, status: "fail", exitCode: 1, summary: "test failed",
    });
  });

  test("keeps the failure cause when tool output is empty or contains only progress", () => {
    const base = { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "bun test" } };
    const empty = normalizeCodexHookEvent({ ...base, tool_response: "", error: { message: "bad config" } });
    const progress = normalizeCodexHookEvent({ ...base, tool_response: { stdout: "starting", stderr: "boom" } });
    expect(empty?.events[1]).toMatchObject({ type: "receipt", status: "fail", summary: "bad config" });
    expect(progress?.events[1]).toMatchObject({ type: "receipt", status: "fail", summary: "boom" });
    for (const flag of ["--private_key", "--private-key", "--privateKey"]) {
      const hidden = normalizeCodexHookEvent({ ...base, tool_response: { stdout: "starting", stderr: `invalid ${flag} sample-value` } });
      expect(hidden?.events[1]?.summary).toContain("invalid");
      expect(JSON.stringify(hidden?.events)).not.toContain("sample-value");
    }
  });

  test("parses Codex hook lifecycle stdin, writes normalized events with 0600/0700 perms, and feeds HUD/StatusLine", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "codex-hook-state-"));
    try {
      const env = { ...process.env, HERDR_JEV_STATE_DIR: stateDir };
      const base = { session_id: "sess/codex:42", cwd: "/tmp/demo-repo", model: "gpt-5.6-luna" };

      const startRes = runHook(JSON.stringify({ ...base, hook_event_name: "SessionStart" }), env);
      expect(startRes.status).toBe(0);
      expect(startRes.stdout).toBe("");
      expect(startRes.stderr).toBe("");

      const promptRes = runHook(
        JSON.stringify({ ...base, hook_event_name: "UserPromptSubmit", turn_id: "t1", prompt: "secret prompt text" }),
        env,
      );
      expect(promptRes.status).toBe(0);

      const preRes = runHook(
        JSON.stringify({
          ...base,
          hook_event_name: "PreToolUse",
          turn_id: "t1",
          tool_name: "Bash",
          tool_input: { command: "bun test" },
        }),
        env,
      );
      expect(preRes.status).toBe(0);

      // Active run should be visible to StatusLine before Stop/SessionEnd.
      const midStatus = loadStatusLineState(undefined, { HERDR_JEV_STATE_DIR: stateDir });
      expect(midStatus.activeRuns).toBe(1);

      const postPass = runHook(
        JSON.stringify({
          ...base,
          hook_event_name: "PostToolUse",
          turn_id: "t1",
          tool_name: "Bash",
          tool_input: { command: "bun test" },
          tool_response: { stdout: "\x1b[32m14 pass\x1b[0m", exit_code: 0 },
        }),
        env,
      );
      expect(postPass.status).toBe(0);

      const postFail = runHook(
        JSON.stringify({
          ...base,
          hook_event_name: "PostToolUse",
          turn_id: "t1",
          tool_name: "Bash",
          tool_input: { command: ["bun", "run", "lint"] },
          tool_response: { stderr: "lint error in app.ts", exit_code: 1 },
        }),
        env,
      );
      expect(postFail.status).toBe(0);

      const permReq = runHook(
        JSON.stringify({
          ...base,
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          tool_input: { command: "git push origin main" },
        }),
        env,
      );
      expect(permReq.status).toBe(0);

      const stopRes = runHook(JSON.stringify({ ...base, hook_event_name: "Stop", turn_id: "t1" }), env);
      expect(stopRes.status).toBe(0);

      const endRes = runHook(JSON.stringify({ ...base, hook_event_name: "SessionEnd", exit_code: 0 }), env);
      expect(endRes.status).toBe(0);

      const runId = sanitizeRunId(base.session_id);
      expect(runId).toBe("codex-sess_codex_42");
      const runDir = join(stateDir, "runs", runId);
      const eventsPath = join(runDir, "events.jsonl");
      expect(existsSync(eventsPath)).toBe(true);

      // Verify strict 0700 directory and 0600 file permissions.
      if (POSIX_MODES) expect(statSync(runDir).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(eventsPath).mode & 0o777).toBe(0o600);

      const rawLog = readFileSync(eventsPath, "utf8");
      expect(rawLog).not.toContain("secret prompt text");
      expect(rawLog).not.toContain("\x1b[32m");

      const events = readEvents(eventsPath);
      expect(events.some((e) => e.type === "start" && e.cli === "codex" && e.model === "gpt-5.6-luna")).toBe(true);
      expect(events.some((e) => e.type === "status" && e.state === "blocked" && e.reason === "approval")).toBe(true);
      expect(events.some((e) => e.type === "exit" && e.outcome === "done" && e.code === 0)).toBe(true);

      const receipts = events.filter((e) => e.type === "receipt");
      expect(receipts).toHaveLength(2);
      expect(receipts[0]).toMatchObject({ kind: "test", status: "pass", exitCode: 0, summary: "14 pass" });
      expect(receipts[1]).toMatchObject({ kind: "lint", status: "fail", exitCode: 1 });

      const hud = loadHudState({ stateDir, sessionsDbPath: join(stateDir, "none.sqlite3") });
      expect(hud.agents.runs.some((r) => r.runId === runId && r.harness === "codex" && r.state === "done")).toBe(true);
      expect(hud.evidence.some((e) => e.harness === "codex" && e.kind === "test" && e.status === "pass")).toBe(true);
      expect(hud.evidence.some((e) => e.harness === "codex" && e.kind === "lint" && e.status === "fail")).toBe(true);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("persists every event when concurrent hook processes append to one run", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "codex-hook-concurrent-"));
    try {
      const env = { ...process.env, HERDR_JEV_STATE_DIR: stateDir };
      const sessionId = "concurrent-session";
      const runDir = join(stateDir, "runs", sanitizeRunId(sessionId));
      mkdirSync(runDir, { recursive: true });
      const eventsPath = join(runDir, "events.jsonl");
      padEventsFile(eventsPath, sessionId);

      const count = 24;
      const turnIds = Array.from({ length: count }, (_, i) => `turn-${i}`);
      const hooks = spawnPromptHooks(env, sessionId, turnIds);
      await new Promise((resolve) => setTimeout(resolve, 150));
      hooks.send();
      expect(await hooks.exits()).toEqual(Array(count).fill(0));

      const events = readEvents(eventsPath);
      for (let i = 0; i < count; i++) {
        expect(events.filter((ev) => ev.turnId === `turn-${i}`)).toHaveLength(1);
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 20000);

  test("reclaims an events lock left by a dead hook process", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "codex-hook-stale-lock-"));
    try {
      const env = { ...process.env, HERDR_JEV_STATE_DIR: stateDir };
      const sessionId = "stale-lock-session";
      const runDir = join(stateDir, "runs", sanitizeRunId(sessionId));
      mkdirSync(runDir, { recursive: true });
      const eventsPath = join(runDir, "events.jsonl");
      const lockPath = join(runDir, "events.lock");
      const dead = spawnSync(process.execPath, ["-e", "0"]);
      writeFileSync(lockPath, String(dead.pid));

      const turnId = "turn-stale-lock";
      const res = runHook(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, turn_id: turnId }),
        env,
      );

      expect(res.status).toBe(0);

      const events = readEvents(eventsPath);
      expect(events.filter((ev) => ev.turnId === turnId)).toHaveLength(1);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 20000);

  test("releases the events lock only while this process still owns it", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-hook-lock-owner-"));
    try {
      const lockPath = join(dir, "events.lock");
      const release = acquireFileLock(lockPath);
      rmSync(lockPath);
      writeFileSync(lockPath, "4242");
      release();
      expect(readFileSync(lockPath, "utf8")).toBe("4242");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a holder whose events lock was reclaimed does not overwrite the newer log (append and rotate paths)", () => {
    // 1. Fast append-only path (<2MB): displaced during context read before renew + appendFileSync.
    const fast = eventsLockFixture("herdr-jev-codex-owns-fast-");
    try {
      appendNormalizedEvents(fast.batch("seed"), { env: fast.env });
      const realReadSync = fs.readSync;
      let reclaimed = false;
      const spy = spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
        const res = realReadSync(fd, buffer, offset, length, position);
        if (!reclaimed) {
          reclaimed = true;
          fast.ageLock();
          appendNormalizedEvents(fast.batch("B"), { env: fast.env });
        }
        return res;
      }) as typeof fs.readSync);
      try {
        expect(() => appendNormalizedEvents(fast.batch("A"), { env: fast.env })).toThrow("events lock was reclaimed");
      } finally {
        spy.mockRestore();
      }
      expect(reclaimed).toBe(true);
      expect(fast.tags()).toEqual(["seed", "B"]);
      expect(readdirSync(fast.runDir).filter((name) => name.endsWith(".tmp") || name.startsWith("events.lock"))).toEqual([]);
    } finally {
      rmSync(fast.stateDir, { recursive: true, force: true });
    }

    // 2. Rotation path (>2MB): displaced during tmp write before renew + renameSync.
    const rot = eventsLockFixture("herdr-jev-codex-owns-rot-");
    try {
      mkdirSync(rot.runDir, { recursive: true });
      const eventsPath = join(rot.runDir, "events.jsonl");
      const pad = Array.from({ length: 18000 }, (_, i) => JSON.stringify({ t: 1, type: "status", pad: `${i}-${"x".repeat(96)}` }));
      writeFileSync(eventsPath, `${JSON.stringify({ t: 1, type: "start", cli: "codex", sessionId: "session-owns" })}\n${pad.join("\n")}\n`);
      const realWrite = fs.writeFileSync;
      let reclaimed = false;
      const spy = spyOn(fs, "writeFileSync").mockImplementation(((path: unknown, data: unknown, options?: unknown) => {
        if (!reclaimed && String(path).endsWith(".tmp")) {
          reclaimed = true;
          rot.ageLock();
          const lock = acquireFileLock(rot.lockPath);
          realWrite(eventsPath, `${JSON.stringify({ t: 1, type: "start", cli: "codex" })}\n${JSON.stringify({ t: 2, type: "status", tag: "B" })}\n`, { mode: 0o600 });
          lock();
        }
        return realWrite(path as never, data as never, options as never);
      }) as typeof fs.writeFileSync);
      try {
        expect(() => appendNormalizedEvents(rot.batch("A"), { env: rot.env })).toThrow("events lock was reclaimed");
      } finally {
        spy.mockRestore();
      }
      expect(reclaimed).toBe(true);
      expect(rot.tags()).toEqual(["B"]);
      expect(readdirSync(rot.runDir).filter((name) => name.endsWith(".tmp") || name.startsWith("events.lock"))).toEqual([]);
    } finally {
      rmSync(rot.stateDir, { recursive: true, force: true });
    }
  });

  test("a holder renews its events lock before the final ownership check (append and rotate paths)", () => {
    // 1. Fast append-only path (<2MB)
    const fast = eventsLockFixture("herdr-jev-codex-renew-fast-");
    try {
      appendNormalizedEvents(fast.batch("seed"), { env: fast.env });
      const realReadSync = fs.readSync;
      const realAppend = fs.appendFileSync;
      let aged = false;
      let reclaimable: boolean | undefined;
      const readSpy = spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
        if (!aged) {
          aged = true;
          fast.ageLock();
        }
        return realReadSync(fd, buffer, offset, length, position);
      }) as typeof fs.readSync);
      const appendSpy = spyOn(fs, "appendFileSync").mockImplementation(((path: unknown, data: unknown, options?: unknown) => {
        if (reclaimable === undefined && String(path).endsWith("events.jsonl")) {
          try {
            acquireFileLock(fast.lockPath, 50)();
            reclaimable = true;
          } catch {
            reclaimable = false;
          }
        }
        return realAppend(path as never, data as never, options as never);
      }) as typeof fs.appendFileSync);
      try {
        appendNormalizedEvents(fast.batch("A"), { env: fast.env });
      } finally {
        readSpy.mockRestore();
        appendSpy.mockRestore();
      }
      expect(reclaimable).toBe(false);
      expect(fast.tags()).toEqual(["seed", "A"]);
    } finally {
      rmSync(fast.stateDir, { recursive: true, force: true });
    }

    // 2. Rotation path (>2MB)
    const rot = eventsLockFixture("herdr-jev-codex-renew-rot-");
    try {
      mkdirSync(rot.runDir, { recursive: true });
      const eventsPath = join(rot.runDir, "events.jsonl");
      const pad = Array.from({ length: 18000 }, (_, i) => JSON.stringify({ t: 1, type: "status", pad: `${i}-${"x".repeat(96)}` }));
      writeFileSync(eventsPath, `${JSON.stringify({ t: 1, type: "start", cli: "codex", sessionId: "session-owns" })}\n${pad.join("\n")}\n`);
      const realWrite = fs.writeFileSync;
      const realRename = fs.renameSync;
      let reclaimable: boolean | undefined;
      const writeSpy = spyOn(fs, "writeFileSync").mockImplementation(((path: unknown, data: unknown, options?: unknown) => {
        if (String(path).endsWith(".tmp")) rot.ageLock();
        return realWrite(path as never, data as never, options as never);
      }) as typeof fs.writeFileSync);
      const renameSpy = spyOn(fs, "renameSync").mockImplementation(((from: unknown, to: unknown) => {
        if (reclaimable === undefined && String(to).endsWith("events.jsonl")) {
          try {
            acquireFileLock(rot.lockPath, 50)();
            reclaimable = true;
          } catch {
            reclaimable = false;
          }
        }
        return realRename(from as never, to as never);
      }) as typeof fs.renameSync);
      try {
        appendNormalizedEvents(rot.batch("A"), { env: rot.env });
      } finally {
        writeSpy.mockRestore();
        renameSpy.mockRestore();
      }
      expect(reclaimable).toBe(false);
      expect(rot.tags()).toEqual(["A"]);
    } finally {
      rmSync(rot.stateDir, { recursive: true, force: true });
    }
  });

  test("keeps every event when concurrent hooks reclaim the lock of a hook that died", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "codex-hook-reclaim-race-"));
    try {
      const env = { ...process.env, HERDR_JEV_STATE_DIR: stateDir };
      for (let round = 0; round < 5; round++) {
        const sessionId = `reclaim-race-${round}`;
        const runDir = join(stateDir, "runs", sanitizeRunId(sessionId));
        mkdirSync(runDir, { recursive: true });
        const eventsPath = join(runDir, "events.jsonl");
        const lockPath = join(runDir, "events.lock");
        padEventsFile(eventsPath, sessionId);
        const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
        writeFileSync(lockPath, String(holder.pid));

        const turnIds = Array.from({ length: 24 }, (_, i) => `turn-${round}-${i}`);
        const hooks = spawnPromptHooks(env, sessionId, turnIds);
        hooks.send();
        await new Promise((resolve) => setTimeout(resolve, 600));
        const holderExited = new Promise<void>((resolve) => holder.on("exit", () => resolve()));
        holder.kill("SIGKILL");
        await holderExited;

        expect(await hooks.exits()).toEqual(Array(24).fill(0));
        const events = readEvents(eventsPath);
        for (const turnId of turnIds) {
          expect(events.filter((ev) => ev.turnId === turnId)).toHaveLength(1);
        }
        expect(existsSync(lockPath)).toBe(false);
        expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  }, 60000);

  test("strips ANSI and redacts secrets including bounded URL userinfo without ReDoS", () => {
    const fakeSk = ["s", "k-codexsecret9876543210"].join("");
    const fakeGhp = ["g", "hp_abcdef1234567890"].join("");
    const fakeJwtHeader = ["e", "yJhbGciOiJIUzI1NiJ9"].join("");
    const fakeJwt = `${fakeJwtHeader}.eyJzdWIiOiIxMjM0NSJ9.sig987654`;
    const fakeUrl = ["https://deploy", ":", "mySuperPass@registry.example.com/pkg"].join("");
    const fakePem = [
      "-----BEGIN ",
      "PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n-----END ",
      "PRIVATE KEY-----",
    ].join("");
    const fakeEnv = ["TO", "KEN=", "rawenvsecret42"].join("");

    const sample = `\x1b[31m${fakeEnv} ${fakeSk} ${fakeGhp} ${["Bea", "rer "].join("")}${fakeJwt} ${fakeUrl} --api-${"key"} "flagsecret" ${fakePem}\x1b[0m`;
    const redacted = redactSecrets(sample);

    expect(redacted).not.toContain("\x1b");
    expect(redacted).not.toContain("codexsecret9876543210");
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain(fakeJwtHeader);
    expect(redacted).not.toContain("mySuperPass");
    expect(redacted).not.toContain("rawenvsecret42");
    expect(redacted).not.toContain("flagsecret");
    expect(redacted).not.toContain("MIIBVQIBADAN");
    expect(redacted).toContain("https://deploy:[REDACTED]@registry.example.com/pkg");

    // Pathological repeated colons without '@' must not trigger backtracking.
    const pathological = `https://a:${":".repeat(3000)}end`;
    const bounded = redactSecrets(pathological);
    expect(bounded.startsWith("https://a:")).toBe(true);

    // Host:port URLs must not be mangled.
    expect(redactSecrets("http://localhost:8080/health")).toBe("http://localhost:8080/health");
    expect(redactSecrets("http://localhost:8080/users/me@example.com")).toBe("http://localhost:8080/users/me@example.com");
    expect(redactSecrets("ssh://git@github.com:22/org/repo")).toBe("ssh://git@github.com:22/org/repo");

    // G1: URLs with '@' inside password redact up to the LAST '@' in authority without spanning past space.
    const urlAtPass = ["https://user", ":", "pa@ss@host.example/path email@domain.example"].join("");
    expect(redactSecrets(urlAtPass)).toBe(["https://user", ":", "[REDACTED]@host.example/path email@domain.example"].join(""));
    const urlNormal = ["https://u", ":", "p@host.example/path email@domain.example"].join("");
    expect(redactSecrets(urlNormal)).toBe(["https://u", ":", "[REDACTED]@host.example/path email@domain.example"].join(""));
    const urlMultiAt = ["https://user", ":", "p@1@2@host.example:8443/x?a=1#frag"].join("");
    expect(redactSecrets(urlMultiAt)).toBe(["https://user", ":", "[REDACTED]@host.example:8443/x?a=1#frag"].join(""));
    const urlEmptyUserAt = ["redis://", ":", "p@ss@db.local:6379"].join("");
    expect(redactSecrets(urlEmptyUserAt)).toBe(["redis://", ":", "[REDACTED]@db.local:6379"].join(""));

    // End-to-end redaction through hook storage.
    const stateDir = mkdtempSync(join(tmpdir(), "codex-hook-redact-"));
    try {
      const filePath = processCodexHookInput(
        JSON.stringify({
          hook_event_name: "PostToolUse",
          session_id: "ses_sec",
          tool_name: "Bash",
          tool_input: { command: `${fakeEnv} bun test` },
          tool_response: { stdout: `${fakeUrl} ${fakeSk}`, exit_code: 1 },
        }),
        { env: { HERDR_JEV_STATE_DIR: stateDir } },
      );
      expect(filePath).not.toBeNull();
      const stored = readFileSync(filePath!, "utf8");
      expect(stored).not.toContain("rawenvsecret42");
      expect(stored).not.toContain("mySuperPass");
      expect(stored).not.toContain("codexsecret9876543210");
      expect(stored).toContain("[REDACTED]");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("respects XDG_STATE_HOME, refuses symlinks, and fails open on invalid or empty stdin", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-hook-resilience-"));
    try {
      const xdg = join(dir, "xdg-state");
      expect(resolveStateRoot({ XDG_STATE_HOME: xdg })).toBe(join(xdg, "herdr-jev"));

      // Invalid / empty / non-object stdin must exit 0 silently and create no run files.
      for (const bad of ["", "   \n", "{invalid json", "[]", '"hello"', "{}"]) {
        const res = runHook(bad, { ...process.env, HERDR_JEV_STATE_DIR: join(dir, "empty-state") });
        expect(res.status).toBe(0);
        expect(res.stdout).toBe("");
        expect(res.stderr).toBe("");
      }
      expect(existsSync(join(dir, "empty-state", "runs"))).toBe(false);

      // Unwritable state dir (blocking file) must exit 0 silently.
      const blocking = join(dir, "not-a-dir");
      writeFileSync(blocking, "x");
      const errRes = runHook(
        JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1" }),
        { ...process.env, HERDR_JEV_STATE_DIR: blocking },
      );
      expect(errRes.status).toBe(0);

      // Symlinked events.jsonl must be refused without modifying symlink target.
      const symState = join(dir, "sym-state");
      const runDir = join(symState, "runs", "codex-sym");
      mkdirSync(runDir, { recursive: true });
      const outside = join(dir, "outside.txt");
      writeFileSync(outside, "untouched");
      symlinkSync(outside, join(runDir, "events.jsonl"));

      const symResult = processCodexHookInput(
        JSON.stringify({ hook_event_name: "SessionStart", session_id: "sym" }),
        { env: { HERDR_JEV_STATE_DIR: symState } },
      );
      expect(symResult).toBeNull();
      expect(readFileSync(outside, "utf8")).toBe("untouched");

      // Verification command classification sanity checks.
      expect(classifyVerificationCommand("bun test tests/codex-adapter.test.ts")).toBe("test");
      expect(classifyVerificationCommand("tsc --noEmit")).toBe("lint");
      expect(classifyVerificationCommand("cargo build")).toBe("build");
      expect(classifyVerificationCommand("git status")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves HERDR_PLUGIN_STATE_DIR and tool-env.json, emits env metadata, model updates, non-shell summaries, durationMs, and usage", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-hook-contract-"));
    try {
      const pluginState = join(dir, "plugin-state");
      expect(resolveStateRoot({ HERDR_PLUGIN_STATE_DIR: pluginState })).toBe(pluginState);
      expect(
        resolveStateRoot({
          HERDR_PLUGIN_ID: "other-plugin",
          HERDR_PLUGIN_STATE_DIR: pluginState,
          XDG_STATE_HOME: join(dir, "xdg"),
        }),
      ).toBe(join(dir, "xdg", "herdr-jev"));

      const cfgHome = join(dir, "cfg");
      const toolState = join(dir, "tool-state");
      mkdirSync(join(cfgHome, "herdr-jev"), { recursive: true });
      writeFileSync(
        join(cfgHome, "herdr-jev", "tool-env.json"),
        JSON.stringify({ HERDR_JEV_STATE_DIR: toolState }),
      );
      expect(resolveStateRoot({ XDG_CONFIG_HOME: cfgHome })).toBe(toolState);

      const stateDir = join(dir, "state");
      const env = {
        ...process.env,
        HERDR_JEV_STATE_DIR: stateDir,
        HERDR_PANE_ID: "w1:p2",
        HERDR_JEV_PARENT: "w1:p1",
        HERDR_JEV_PARENT_RUN_ID: "parent-run-9",
      };
      const base = { session_id: "sess-contract", cwd: "/tmp/project" };

      processCodexHookInput(
        JSON.stringify({ ...base, hook_event_name: "SessionStart", model: "gpt-5.6-luna" }),
        { env, now: 1000 },
      );
      processCodexHookInput(
        JSON.stringify({
          ...base,
          hook_event_name: "PreToolUse",
          model: "gpt-5.6-luna",
          call_id: "c-edit",
          tool_name: "Edit",
          tool_input: {
            file_path: "/tmp/project/src/auth.ts",
            new_string: "SECRET_BODY_DO_NOT_LOG",
          },
        }),
        { env, now: 1100 },
      );
      processCodexHookInput(
        JSON.stringify({
          ...base,
          hook_event_name: "PostToolUse",
          model: "gpt-6.1-terra",
          call_id: "c-edit",
          tool_name: "apply_patch",
          tool_input: {
            patch: "*** Begin Patch\n*** Update File: /tmp/project/src/app.ts\n+SECRET_PATCH_LINE\n*** End Patch",
          },
          duration_ms: 42,
          usage: { input_tokens: 120, output_tokens: 30, cache_read_tokens: 50, cost_usd: 0.002 },
        }),
        { env, now: 1142 },
      );
      processCodexHookInput(
        JSON.stringify({
          ...base,
          hook_event_name: "PostToolUse",
          model: "gpt-6.1-terra",
          tool_name: "Bash",
          tool_input: { command: "bun test" },
          tool_response: { stdout: "2 pass", exit_code: 0 },
        }),
        { env, now: 1300 },
      );

      const eventsPath = join(stateDir, "runs", sanitizeRunId(base.session_id), "events.jsonl");
      const raw = readFileSync(eventsPath, "utf8");
      expect(raw).not.toContain("SECRET_BODY_DO_NOT_LOG");
      expect(raw).not.toContain("SECRET_PATCH_LINE");

      const events = readEvents(eventsPath);
      const start = events.find((e) => e.type === "start");
      expect(start).toMatchObject({
        cli: "codex",
        sessionId: "sess-contract",
        model: "gpt-5.6-luna",
        paneId: "w1:p2",
        parent: "w1:p1",
        parentRunId: "parent-run-9",
      });
      expect(typeof start.pid).toBe("number");

      const editStart = events.find((e) => e.type === "tool" && e.phase === "start");
      expect(editStart).toMatchObject({
        callId: "c-edit",
        tool: "Edit",
        status: "start",
        summary: "src/auth.ts",
      });
      expect(editStart.model).toBeUndefined();

      const patchDone = events.find((e) => e.type === "tool" && e.tool === "apply_patch");
      expect(patchDone).toMatchObject({
        phase: "done",
        status: "done",
        durationMs: 42,
        summary: "src/app.ts",
      });

      const usage = events.find((e) => e.type === "usage");
      expect(usage).toMatchObject({
        inputTokens: 120,
        outputTokens: 30,
        cacheReadTokens: 50,
        costUsd: 0.002,
        model: "gpt-6.1-terra",
      });

      const receipt = events.find((e) => e.type === "receipt");
      expect(receipt).toMatchObject({
        kind: "test",
        ok: true,
        status: "pass",
        tool: "Bash",
        exitCode: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back parentRunId to HERDR_JEV_RUN_ID without changing log path, uses append-only fast path, and preserves head start on rotation", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-hook-q6-rot-"));
    try {
      const stateDir = join(dir, "state");
      const env = {
        HERDR_JEV_STATE_DIR: stateDir,
        HERDR_PANE_ID: "w9:p1",
        HERDR_JEV_RUN_ID: "wrapper-run-42",
      };

      const filePath = processCodexHookInput(
        JSON.stringify({
          hook_event_name: "SessionStart",
          session_id: "sess-q6",
          cwd: "/tmp/project///",
          model: "gpt-5.6-luna",
        }),
        { env, now: 1000 },
      );
      expect(filePath).toBe(join(stateDir, "runs", "codex-sess-q6", "events.jsonl"));

      // Fast append-only path on <2MB file must use appendFileSync and NOT write a .tmp file.
      const appendSpy = spyOn(fs, "appendFileSync");
      const writeSpy = spyOn(fs, "writeFileSync");
      try {
        processCodexHookInput(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            session_id: "sess-q6",
            cwd: "/tmp/project///",
            tool_name: "apply_patch",
            tool_input: {
              patch: "*** Begin Patch\n*** Add File: /tmp/project/src/new.ts\n*** Delete File: /tmp/project/src/old.ts\n*** End Patch",
            },
          }),
          { env, now: 1100 },
        );
      } finally {
        expect(appendSpy).toHaveBeenCalled();
        expect(writeSpy).not.toHaveBeenCalled();
        appendSpy.mockRestore();
        writeSpy.mockRestore();
      }

      const initialEvents = readEvents(filePath!);
      expect(initialEvents[0]).toMatchObject({
        type: "start",
        cli: "codex",
        sessionId: "sess-q6",
        model: "gpt-5.6-luna",
        paneId: "w9:p1",
        parentRunId: "wrapper-run-42",
      });
      expect(initialEvents[1]).toMatchObject({
        type: "tool",
        tool: "apply_patch",
        summary: "src/new.ts, src/old.ts",
      });

      // Pad file past 2MB while keeping original start on line 1, then trigger rotation.
      const pad = Array.from({ length: 18000 }, (_, i) => JSON.stringify({ t: 2000 + i, type: "status", pad: `${i}-${"z".repeat(96)}` }));
      fs.appendFileSync(filePath!, `${pad.join("\n")}\n`);
      expect(statSync(filePath!).size).toBeGreaterThan(2 * 1024 * 1024);

      processCodexHookInput(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sess-q6", turn_id: "post-rot" }),
        { env, now: 99999 },
      );

      expect(statSync(filePath!).size).toBeLessThan(1.2 * 1024 * 1024);
      const afterEvents = readEvents(filePath!);
      expect(afterEvents[0]).toMatchObject({
        type: "start",
        cli: "codex",
        sessionId: "sess-q6",
        model: "gpt-5.6-luna",
        paneId: "w9:p1",
        parentRunId: "wrapper-run-42",
      });
      expect(afterEvents.filter((e) => e.type === "start")).toHaveLength(1);
      expect(afterEvents.at(-1)).toMatchObject({ type: "status", turnId: "post-rot" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
