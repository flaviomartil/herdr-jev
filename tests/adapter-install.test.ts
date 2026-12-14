import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultAgyHookSource,
  defaultAgyHooksPath,
  defaultCodexHookSource,
  defaultCodexHooksPath,
  formatNodeCommand,
  installAdapter,
} from "../src/adapters/install.js";
import { claimFence } from "../src/herdr/file-lock.js";

const REPO_DIR = resolve(import.meta.dir, "..");

describe("cross-harness adapter installer", () => {
  test("merges codex hooks idempotently, preserves siblings, backs up before write, and updates outdated path", () => {
    const dir = mkdtempSync(join(tmpdir(), "install-codex-"));
    try {
      expect(defaultCodexHooksPath({ CODEX_HOME: join(dir, "cx") })).toBe(join(dir, "cx", "hooks.json"));
      const destPath = join(dir, "hooks.json");
      const backupPath = `${destPath}.bak`;

      const initial = {
        hooks: {
          SessionStart: [{ hooks: [{ type: "command", command: "echo sibling-start" }] }],
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo sibling-pre" }] },
            { matcher: ".*", hooks: [{ type: "command", command: "node /old/adapters/codex/herdr-jev-hook.js" }] },
            { matcher: ".*", hooks: [{ type: "command", command: "node /dup/adapters/codex/herdr-jev-hook.js" }] },
          ],
        },
      };
      writeFileSync(destPath, `${JSON.stringify(initial, null, 2)}\n`);

      const dry = installAdapter("codex", { destPath, backupPath, dryRun: true });
      expect(dry.applied).toBe(false);
      expect(dry.changed).toBe(true);
      expect(existsSync(backupPath)).toBe(false);

      const first = installAdapter("codex", { destPath, backupPath });
      expect(first.applied).toBe(true);
      expect(first.backedUp).toBe(true);
      expect(JSON.parse(readFileSync(backupPath, "utf8"))).toEqual(initial);

      const merged = JSON.parse(readFileSync(destPath, "utf8"));
      expect(merged.hooks.SessionStart[0].hooks[0].command).toBe("echo sibling-start");
      expect(merged.hooks.PreToolUse[0].hooks[0].command).toBe("echo sibling-pre");

      const expectedCmd = `node ${defaultCodexHookSource()}`;
      for (const ev of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "SessionEnd"]) {
        const matches = merged.hooks[ev].flatMap((g: { hooks: Array<{ command: string }> }) => g.hooks).filter((h: { command: string }) => h.command.includes("herdr-jev-hook.js"));
        expect(matches).toHaveLength(1);
        expect(matches[0].command).toBe(expectedCmd);
      }

      const second = installAdapter("codex", { destPath, backupPath });
      expect(second.applied).toBe(false);
      expect(second.changed).toBe(false);
      expect(second.backedUp).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("merges agy named hook using only valid agy 1.5.30 events, preserves siblings, and stays idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "install-agy-"));
    try {
      expect(defaultAgyHooksPath({ GEMINI_CONFIG_DIR: join(dir, "gem") })).toBe(join(dir, "gem", "hooks.json"));
      const destPath = join(dir, "hooks.json");
      const backupPath = `${destPath}.bak`;

      const initial = {
        herdr: { PreInvocation: [{ type: "command", command: "echo herdr", timeout: 10 }] },
        "orca-status": { Stop: [{ type: "command", command: "echo orca", timeout: 10 }] },
      };
      writeFileSync(destPath, `${JSON.stringify(initial, null, 2)}\n`);

      const first = installAdapter("agy", { destPath, backupPath });
      expect(first.applied).toBe(true);
      expect(first.backedUp).toBe(true);
      expect(JSON.parse(readFileSync(backupPath, "utf8"))).toEqual(initial);

      const merged = JSON.parse(readFileSync(destPath, "utf8"));
      expect(merged.herdr).toEqual(initial.herdr);
      expect(merged["orca-status"]).toEqual(initial["orca-status"]);
      expect(Object.keys(merged["herdr-jev"]).sort()).toEqual([
        "PostInvocation",
        "PostToolUse",
        "PreInvocation",
        "PreToolUse",
        "SessionStart",
        "Stop",
      ]);

      const expectedCmd = `node ${defaultAgyHookSource()}`;
      expect(merged["herdr-jev"].SessionStart[0]).toEqual({ type: "command", command: expectedCmd, timeout: 10 });
      expect(merged["herdr-jev"].PreToolUse).toEqual([{ matcher: "*", hooks: [{ type: "command", command: expectedCmd, timeout: 10 }] }]);
      expect(merged["herdr-jev"].PostToolUse).toEqual([{ matcher: "*", hooks: [{ type: "command", command: expectedCmd, timeout: 10 }] }]);
      expect(merged["herdr-jev"].PreInvocation[0].command).toBe(expectedCmd);
      expect(merged["herdr-jev"].PostInvocation[0].command).toBe(expectedCmd);
      expect(merged["herdr-jev"].Stop[0].command).toBe(expectedCmd);

      const second = installAdapter("agy", { destPath, backupPath });
      expect(second.applied).toBe(false);
      expect(second.changed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid JSON, wrong extensions, symlinks, and unsupported targets", () => {
    const dir = mkdtempSync(join(tmpdir(), "install-validate-"));
    try {
      expect(() => installAdapter("unknown")).toThrow("opencode, codex, agy");
      expect(() => installAdapter("codex", { destPath: join(dir, "hooks.js") })).toThrow(".json");
      expect(() => installAdapter("agy", { destPath: join(dir, "hooks.toml") })).toThrow(".json");

      const badJson = join(dir, "bad.json");
      writeFileSync(badJson, "{not json");
      expect(() => installAdapter("codex", { destPath: badJson })).toThrow("Invalid JSON");
      expect(() => installAdapter("agy", { destPath: badJson })).toThrow("Invalid JSON");

      const real = join(dir, "real.json");
      const sym = join(dir, "sym.json");
      writeFileSync(real, "{}\n");
      symlinkSync(real, sym);
      expect(() => installAdapter("agy", { destPath: sym })).toThrow("symlink");

      // Q8: reject symlinked ancestor directories for hooks.json and .bak targets.
      const outsideDir = join(dir, "outside");
      mkdirSync(outsideDir);
      const symDir = join(dir, "sym-dir");
      symlinkSync(outsideDir, symDir);
      expect(() => installAdapter("codex", { destPath: join(symDir, "hooks.json") })).toThrow("symlinked directory");
      expect(() => installAdapter("agy", { destPath: join(symDir, "nested", "hooks.json") })).toThrow("symlinked directory");
      expect(existsSync(join(outsideDir, "hooks.json"))).toBe(false);

      const safeDest = join(dir, "safe", "hooks.json");
      mkdirSync(join(dir, "safe"));
      writeFileSync(safeDest, "{}\n");
      expect(() =>
        installAdapter("codex", { destPath: safeDest, backupPath: join(symDir, "hooks.json.bak") }),
      ).toThrow("symlinked directory");
      expect(readFileSync(safeDest, "utf8")).toBe("{}\n");
      expect(existsSync(join(outsideDir, "hooks.json.bak"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formats node hook commands portably for POSIX and win32 (G9)", () => {
    // POSIX
    expect(formatNodeCommand("/opt/herdr-jev/adapters/codex/herdr-jev-hook.js", "linux")).toBe(
      "node /opt/herdr-jev/adapters/codex/herdr-jev-hook.js",
    );
    expect(formatNodeCommand("/opt/my repo/o'brien/herdr-jev-hook.js", "darwin")).toBe(
      "node '/opt/my repo/o'\\''brien/herdr-jev-hook.js'",
    );

    // Windows (win32) — double quotes for backslash paths and spaces, never POSIX single quotes.
    expect(formatNodeCommand("C:\\Dev\\herdr-jev\\adapters\\codex\\herdr-jev-hook.js", "win32")).toBe(
      'node "C:\\Dev\\herdr-jev\\adapters\\codex\\herdr-jev-hook.js"',
    );
    expect(formatNodeCommand("C:\\Program Files\\herdr-jev\\adapters\\agy\\herdr-jev-hook.js", "win32")).toBe(
      'node "C:\\Program Files\\herdr-jev\\adapters\\agy\\herdr-jev-hook.js"',
    );
    expect(formatNodeCommand('C:\\weird "dir"\\hook.js', "win32")).toBe(
      'node "C:\\weird \\"dir\\"\\hook.js"',
    );

    const dir = mkdtempSync(join(tmpdir(), "install-win-quote-"));
    try {
      const spacedDir = join(dir, "my repo");
      mkdirSync(spacedDir, { recursive: true });
      const fakeSource = join(spacedDir, "herdr-jev-hook.js");
      writeFileSync(fakeSource, "// hook\n");
      const destPath = join(dir, "hooks.json");

      installAdapter("agy", { destPath, sourcePath: fakeSource, platform: "win32" });
      const merged = JSON.parse(readFileSync(destPath, "utf8"));
      expect(merged["herdr-jev"].SessionStart[0].command).toBe(`node "${fakeSource}"`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("adds Codex catch-all hook when existing herdr-jev entry is buried inside a narrow matcher (Q7)", () => {
    const dir = mkdtempSync(join(tmpdir(), "install-codex-q7-"));
    try {
      const destPath = join(dir, "hooks.json");
      const initial = {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                { type: "command", command: "echo sibling-bash" },
                { type: "command", command: "node /old/adapters/codex/herdr-jev-hook.js", timeout: 15 },
              ],
            },
          ],
          PostToolUse: [
            {
              matcher: "*",
              hooks: [
                { type: "command", command: "echo sibling-catchall" },
                { type: "command", command: "node /old/adapters/codex/herdr-jev-hook.js" },
              ],
            },
          ],
        },
      };
      writeFileSync(destPath, `${JSON.stringify(initial, null, 2)}\n`);

      const first = installAdapter("codex", { destPath });
      expect(first.applied).toBe(true);

      const merged = JSON.parse(readFileSync(destPath, "utf8"));
      const expectedCmd = formatNodeCommand(defaultCodexHookSource());

      // PreToolUse: Bash sibling kept without our narrow hook, and catch-all ".*" group added!
      const preGroups = merged.hooks.PreToolUse as Array<{ matcher?: string; hooks: Array<{ command: string; timeout?: number }> }>;
      const bashGroup = preGroups.find((g) => g.matcher === "Bash");
      expect(bashGroup).toBeDefined();
      expect(bashGroup!.hooks).toEqual([{ type: "command", command: "echo sibling-bash" }]);
      const catchAllGroup = preGroups.find((g) => g.matcher === ".*");
      expect(catchAllGroup).toBeDefined();
      expect(catchAllGroup!.hooks).toEqual([{ type: "command", command: expectedCmd, timeout: 15 }]);

      // PostToolUse: existing "*" catch-all group already satisfied catch-all (no duplicate group added).
      const postGroups = merged.hooks.PostToolUse as Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
      expect(postGroups).toHaveLength(1);
      expect(postGroups[0]!.hooks.filter((h) => h.command === expectedCmd)).toHaveLength(1);

      // Idempotent on re-run.
      const second = installAdapter("codex", { destPath });
      expect(second.applied).toBe(false);
      expect(second.changed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serializes hooks.json updates behind a cross-process file lock (G12)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "install-lock-g12-"));
    try {
      const destPath = join(dir, "hooks.json");
      const lockPath = join(dir, ".hooks.json.herdr-jev.lock");

      // Held lock blocks concurrent installer until timeout.
      const held = claimFence(lockPath);
      try {
        expect(() => installAdapter("codex", { destPath, lockTimeoutMs: 60 })).toThrow(/Timed out waiting for installer lock/);
      } finally {
        held.release();
      }

      // After release, installer succeeds and leaves no lock files behind.
      const res = installAdapter("codex", { destPath });
      expect(res.applied).toBe(true);
      expect(readdirSync(dir).filter((f) => f.endsWith(".lock") || f.endsWith(".tmp"))).toEqual([]);

      // Concurrent child processes installing into the same hooks.json succeed cleanly.
      const children = Array.from({ length: 6 }, () =>
        spawn(
          "bun",
          [
            "-e",
            `import { installAdapter } from ${JSON.stringify(join(REPO_DIR, "src", "adapters", "install.ts"))}; installAdapter("codex", { destPath: ${JSON.stringify(destPath)} });`,
          ],
          { cwd: REPO_DIR, stdio: "ignore" },
        ),
      );
      const codes = await Promise.all(
        children.map((child) => new Promise<number | null>((resolveExit) => child.on("exit", resolveExit))),
      );
      expect(codes).toEqual(Array(6).fill(0));
      const parsed = JSON.parse(readFileSync(destPath, "utf8"));
      expect(Array.isArray(parsed.hooks.PreToolUse)).toBe(true);
      expect(readdirSync(dir).filter((f) => f.endsWith(".lock") || f.endsWith(".tmp"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI adapter install codex/agy --dry-run exits 0", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "install-cli-"));
    try {
      const codexRes = spawnSync("bun", ["run", "src/cli.ts", "adapter", "install", "codex", "--dry-run"], {
        cwd: REPO_DIR,
        env: { ...process.env, HOME: tempHome, CODEX_HOME: join(tempHome, ".codex") },
        encoding: "utf8",
      });
      expect(codexRes.status).toBe(0);
      expect(codexRes.stdout).toContain("Dry run (codex)");

      const agyRes = spawnSync("bun", ["run", "src/cli.ts", "adapter", "install", "agy", "--dry-run"], {
        cwd: REPO_DIR,
        env: { ...process.env, HOME: tempHome, GEMINI_CONFIG_DIR: join(tempHome, ".gemini", "config") },
        encoding: "utf8",
      });
      expect(agyRes.status).toBe(0);
      expect(agyRes.stdout).toContain("Dry run (agy)");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
