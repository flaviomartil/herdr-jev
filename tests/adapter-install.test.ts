import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultAgyHookSource,
  defaultAgyHooksPath,
  defaultCodexHookSource,
  defaultCodexHooksPath,
  installAdapter,
} from "../src/adapters/install.js";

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
