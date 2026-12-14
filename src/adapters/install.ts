import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export interface InstallAdapterOptions {
  dryRun?: boolean;
  sourcePath?: string;
  destPath?: string;
  backupPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallAdapterResult {
  applied: boolean;
  changed: boolean;
  backedUp: boolean;
  target: string;
  sourcePath: string;
  destPath: string;
  backupPath: string;
}

export function defaultOpencodePluginDest(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg && isAbsolute(xdg)) return join(xdg, "opencode", "plugins", "herdr-jev.js");
  const home = env.HOME?.trim();
  const baseHome = home && isAbsolute(home) ? home : homedir();
  return join(baseHome, ".config", "opencode", "plugins", "herdr-jev.js");
}

export function defaultOpencodePluginSource(): string {
  return resolve(import.meta.dir, "../../adapters/opencode/herdr-jev.js");
}

export function defaultCodexHooksPath(env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim();
  if (codexHome && isAbsolute(codexHome)) return join(codexHome, "hooks.json");
  const home = env.HOME?.trim();
  const baseHome = home && isAbsolute(home) ? home : homedir();
  return join(baseHome, ".codex", "hooks.json");
}

export function defaultCodexHookSource(): string {
  return resolve(import.meta.dir, "../../adapters/codex/herdr-jev-hook.js");
}

export function defaultAgyHooksPath(env: NodeJS.ProcessEnv = process.env): string {
  const geminiConfig = env.GEMINI_CONFIG_DIR?.trim();
  if (geminiConfig && isAbsolute(geminiConfig)) return join(geminiConfig, "hooks.json");
  const home = env.HOME?.trim();
  const baseHome = home && isAbsolute(home) ? home : homedir();
  return join(baseHome, ".gemini", "config", "hooks.json");
}

export function defaultAgyHookSource(): string {
  return resolve(import.meta.dir, "../../adapters/agy/herdr-jev-hook.js");
}

function formatNodeCommand(scriptPath: string): string {
  const safeArg = /^[A-Za-z0-9_./:-]+$/.test(scriptPath)
    ? scriptPath
    : `'${scriptPath.replace(/'/g, `'\\''`)}'`;
  return `node ${safeArg}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
}

function assertSafeTargetFile(filePath: string, label: string): boolean {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing ${label} symlink: ${filePath}`);
  }
  if (stat.isDirectory() || !stat.isFile()) {
    throw new Error(`Refusing non-file ${label}: ${filePath}`);
  }
  return true;
}

function writeFileWithBackup(destPath: string, backupPath: string, content: string, shouldBackup: boolean): void {
  if (shouldBackup) {
    assertSafeTargetFile(backupPath, "backup");
  }
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  const tmp = `${destPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let backupTmp: string | null = null;
  try {
    if (shouldBackup) {
      mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
      backupTmp = `${backupPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      copyFileSync(destPath, backupTmp);
      try {
        chmodSync(backupTmp, 0o600);
      } catch {
        void 0;
      }
    }
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      void 0;
    }
    if (backupTmp) renameSync(backupTmp, backupPath);
    renameSync(tmp, destPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      void 0;
    }
    if (backupTmp) {
      try {
        unlinkSync(backupTmp);
      } catch {
        void 0;
      }
    }
    throw err;
  }
}

const CODEX_HOOK_EVENTS: ReadonlyArray<{ event: string; matcher?: string }> = [
  { event: "SessionStart" },
  { event: "UserPromptSubmit" },
  { event: "PreToolUse", matcher: ".*" },
  { event: "PostToolUse", matcher: ".*" },
  { event: "PermissionRequest", matcher: ".*" },
  { event: "Stop" },
  { event: "SessionEnd" },
];

function isCodexHerdrJevCommand(cmd: unknown, desiredCommand: string, sourcePath: string): boolean {
  if (typeof cmd !== "string") return false;
  return cmd === desiredCommand
    || cmd.includes(sourcePath)
    || /adapters[\\/]codex[\\/]herdr-jev-hook\.js(?:\s|['"]|$)/.test(cmd);
}

function mergeCodexHooksConfig(existing: Record<string, unknown>, sourcePath: string): Record<string, unknown> {
  const desiredCommand = formatNodeCommand(sourcePath);
  const existingHooks = existing.hooks;
  if (existingHooks !== undefined && !isPlainObject(existingHooks)) {
    throw new Error(`Invalid Codex hooks.json: "hooks" must be a JSON object`);
  }
  const mergedHooks: Record<string, unknown> = existingHooks ? { ...existingHooks } : {};

  for (const { event, matcher } of CODEX_HOOK_EVENTS) {
    const rawList = mergedHooks[event];
    if (rawList !== undefined && !Array.isArray(rawList)) {
      throw new Error(`Invalid Codex hooks.json: "hooks.${event}" must be an array`);
    }
    const groups = Array.isArray(rawList) ? rawList : [];
    const nextGroups: unknown[] = [];
    let matched = false;

    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }
      const nextHandlers: unknown[] = [];
      for (const handler of group.hooks) {
        if (isPlainObject(handler) && isCodexHerdrJevCommand(handler.command, desiredCommand, sourcePath)) {
          if (!matched) {
            matched = true;
            nextHandlers.push({
              ...handler,
              type: "command",
              command: desiredCommand,
              timeout: typeof handler.timeout === "number" ? handler.timeout : 10,
            });
          }
          continue;
        }
        nextHandlers.push(handler);
      }
      if (nextHandlers.length > 0) {
        const onlyUs = nextHandlers.length === 1
          && isPlainObject(nextHandlers[0])
          && isCodexHerdrJevCommand(nextHandlers[0].command, desiredCommand, sourcePath);
        if (onlyUs && matcher && group.matcher !== matcher) {
          nextGroups.push({ ...group, matcher, hooks: nextHandlers });
        } else {
          nextGroups.push({ ...group, hooks: nextHandlers });
        }
      }
    }

    if (!matched) {
      nextGroups.push({
        ...(matcher ? { matcher } : {}),
        hooks: [{ type: "command", command: desiredCommand, timeout: 10 }],
      });
    }
    mergedHooks[event] = nextGroups;
  }

  return { ...existing, hooks: mergedHooks };
}

function buildAgyHookEntry(sourcePath: string): Record<string, unknown> {
  const command = formatNodeCommand(sourcePath);
  const handler = () => ({ type: "command", command, timeout: 10 });
  return {
    SessionStart: [handler()],
    PreToolUse: [{ matcher: "*", hooks: [handler()] }],
    PostToolUse: [{ matcher: "*", hooks: [handler()] }],
    PreInvocation: [handler()],
    PostInvocation: [handler()],
    Stop: [handler()],
  };
}

function readExistingJsonObject(filePath: string, label: string): Record<string, unknown> {
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid ${label} (${filePath}): root must be a JSON object`);
  }
  return parsed;
}

export function installAdapter(target: string, options: InstallAdapterOptions = {}): InstallAdapterResult {
  const normalized = target.trim().toLowerCase();
  if (normalized !== "opencode" && normalized !== "codex" && normalized !== "agy") {
    throw new Error(`Unsupported adapter target "${target}". Supported targets: opencode, codex, agy.`);
  }

  const env = options.env ?? process.env;
  const defaultSource = normalized === "opencode"
    ? defaultOpencodePluginSource()
    : (normalized === "codex" ? defaultCodexHookSource() : defaultAgyHookSource());
  const defaultDest = normalized === "opencode"
    ? defaultOpencodePluginDest(env)
    : (normalized === "codex" ? defaultCodexHooksPath(env) : defaultAgyHooksPath(env));
  const expectedExt = normalized === "opencode" ? ".js" : ".json";

  const sourcePath = resolve(options.sourcePath ?? defaultSource);
  if (!existsSync(sourcePath)) {
    throw new Error(`Adapter source file not found: ${sourcePath}`);
  }

  const rawDest = (options.destPath ?? defaultDest).trim();
  if (!rawDest || !isAbsolute(rawDest)) {
    throw new Error(`Destination path must be non-empty and absolute: "${rawDest}"`);
  }
  const destPath = resolve(rawDest);
  if (!destPath.endsWith(expectedExt)) {
    throw new Error(`Destination path must end with ${expectedExt}: ${destPath}`);
  }

  const rawBackup = (options.backupPath ?? `${destPath}.bak`).trim();
  if (!rawBackup || !isAbsolute(rawBackup)) {
    throw new Error(`Backup path must be non-empty and absolute: "${rawBackup}"`);
  }
  const backupPath = resolve(rawBackup);

  if (destPath === sourcePath) {
    throw new Error(`Destination path cannot match source path: ${destPath}`);
  }
  if (destPath === backupPath) {
    throw new Error(`Destination path cannot match backup path: ${destPath}`);
  }

  const destExists = assertSafeTargetFile(destPath, "destination");
  const dryRun = Boolean(options.dryRun);

  let nextContent: string;
  let changed: boolean;

  if (normalized === "opencode") {
    const sourceContent = readFileSync(sourcePath, "utf8");
    const currentContent = destExists ? readFileSync(destPath, "utf8") : null;
    nextContent = sourceContent;
    changed = currentContent !== sourceContent;
  } else if (normalized === "codex") {
    const existingObj = destExists ? readExistingJsonObject(destPath, "Codex hooks.json") : {};
    const merged = mergeCodexHooksConfig(existingObj, sourcePath);
    nextContent = `${JSON.stringify(merged, null, 2)}\n`;
    changed = !destExists || !deepEqual(existingObj, merged);
  } else {
    const existingObj = destExists ? readExistingJsonObject(destPath, "agy hooks.json") : {};
    const desiredEntry = buildAgyHookEntry(sourcePath);
    const merged = { ...existingObj, "herdr-jev": desiredEntry };
    nextContent = `${JSON.stringify(merged, null, 2)}\n`;
    changed = !destExists || !deepEqual(existingObj, merged);
  }

  const shouldBackup = destExists && changed;
  if (!dryRun && changed) {
    writeFileWithBackup(destPath, backupPath, nextContent, shouldBackup);
  }

  return {
    applied: !dryRun && changed,
    changed,
    backedUp: !dryRun && shouldBackup,
    target: normalized,
    sourcePath,
    destPath,
    backupPath,
  };
}
