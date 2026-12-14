import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pluginModule, { HerdrJevPlugin, classifyVerificationCommand, redactSecrets } from "../adapters/opencode/herdr-jev.js";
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
    } finally {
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

  test("keeps the previous plugin when the backup cannot be finalized", () => {
    const dir = mkdtempSync(join(tmpdir(), "adapter-install-backup-fail-"));
    try {
      const destPath = join(dir, "plugins", "herdr-jev.js");
      const backupPath = `${destPath}.bak`;

      installAdapter("opencode", { destPath, backupPath });
      const oldContent = readFileSync(destPath, "utf8");

      const nextSource = join(dir, "next-plugin.js");
      writeFileSync(nextSource, "// next plugin\n");

      mkdirSync(backupPath, { recursive: true });
      writeFileSync(join(backupPath, "occupied"), "x");

      expect(() => installAdapter("opencode", { destPath, backupPath, sourcePath: nextSource })).toThrow();
      expect(readFileSync(destPath, "utf8")).toBe(oldContent);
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
