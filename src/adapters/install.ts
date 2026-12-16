import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { claimFence } from "../herdr/file-lock.js";

export interface InstallAdapterOptions {
  dryRun?: boolean;
  sourcePath?: string;
  destPath?: string;
  backupPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  lockTimeoutMs?: number;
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

const SYSTEM_SYMLINK_DIRS = new Set(["/tmp", "/var", "/etc"]);
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 10;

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

export function formatNodeCommand(scriptPath: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(scriptPath)) {
    return `node ${scriptPath}`;
  }
  if (platform === "win32") {
    let escaped = "";
    let backslashes = 0;
    for (let i = 0; i < scriptPath.length; i += 1) {
      const ch = scriptPath[i];
      if (ch === "\\") {
        backslashes += 1;
      } else if (ch === '"') {
        escaped += "\\".repeat(backslashes * 2 + 1) + '"';
        backslashes = 0;
      } else {
        if (backslashes > 0) {
          escaped += "\\".repeat(backslashes);
          backslashes = 0;
        }
        escaped += ch;
      }
    }
    if (backslashes > 0) {
      escaped += "\\".repeat(backslashes * 2);
    }
    return `node "${escaped}"`;
  }
  return `node '${scriptPath.replace(/'/g, `'\\''`)}'`;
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

function assertSafeAncestorDirs(filePath: string, label: string): void {
  const dirs: string[] = [];
  let current = dirname(filePath);
  for (;;) {
    dirs.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  dirs.reverse();
  for (const dirPath of dirs) {
    let stat;
    try {
      stat = lstatSync(dirPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      if (process.platform === "darwin" && SYSTEM_SYMLINK_DIRS.has(dirPath)) {
        continue;
      }
      throw new Error(`Refusing ${label} inside symlinked directory: ${dirPath}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Refusing ${label} inside non-directory: ${dirPath}`);
    }
  }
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

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function resolveInstallLockPath(destPath: string): string {
  const base = basename(destPath);
  const lockName = base.length > 200
    ? `.herdr-jev-${createHash("sha256").update(base).digest("hex").slice(0, 12)}.lock`
    : `.${base}.herdr-jev.lock`;
  return join(dirname(destPath), lockName);
}

export function withSyncFileLock<T>(lockPath: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
  assertSafeAncestorDirs(lockPath, "lock");
  assertSafeTargetFile(lockPath, "lock");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = claimFence(lockPath);
      try {
        return fn();
      } finally {
        handle.release();
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() >= deadline) {
        const timeoutErr = new Error(`Timed out waiting for installer lock: ${lockPath}`) as NodeJS.ErrnoException;
        timeoutErr.code = "ETIMEDOUT";
        throw timeoutErr;
      }
      sleepSync(LOCK_POLL_MS);
    }
  }
}

function parseNamedImportStatement(statement: string): { specifiers: string[]; moduleName: string } | null {
  const trimmed = statement.trim();
  if (!trimmed.startsWith("import")) return null;
  const openBrace = trimmed.indexOf("{");
  const closeBrace = trimmed.indexOf("}", openBrace + 1);
  if (openBrace === -1 || closeBrace === -1) return null;
  const afterBrace = trimmed.slice(closeBrace + 1).trim();
  if (!afterBrace.startsWith("from")) return null;
  const quoteIdx = afterBrace.search(/["']/);
  if (quoteIdx === -1) return null;
  const quoteChar = afterBrace[quoteIdx];
  const endQuoteIdx = afterBrace.indexOf(quoteChar, quoteIdx + 1);
  if (endQuoteIdx === -1) return null;
  const moduleName = afterBrace.slice(quoteIdx + 1, endQuoteIdx);
  const specifiers = trimmed
    .slice(openBrace + 1, closeBrace)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { specifiers, moduleName };
}

function stripExportKeywordsFromShared(source: string): string {
  const lines = source.split("\n");
  const out: string[] = [];
  let inExportBlock = false;
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (inExportBlock) {
      if (line.includes("}")) inExportBlock = false;
      continue;
    }
    if (line.startsWith("export {")) {
      if (!line.includes("}")) inExportBlock = true;
      continue;
    }
    if (line.startsWith("export async function ")) {
      out.push(`async function ${line.slice("export async function ".length)}`);
    } else if (line.startsWith("export function ")) {
      out.push(`function ${line.slice("export function ".length)}`);
    } else if (line.startsWith("export const ")) {
      out.push(`const ${line.slice("export const ".length)}`);
    } else if (line.startsWith("export let ")) {
      out.push(`let ${line.slice("export let ".length)}`);
    } else if (line.startsWith("export class ")) {
      out.push(`class ${line.slice("export class ".length)}`);
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

function extractTopLevelImports(
  source: string,
  nodeImports: Map<string, Set<string>>,
  onSharedImport?: (moduleName: string) => string,
): string {
  const lines = source.split("\n");
  const body: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (line.startsWith("import ") && line.includes("{")) {
      let block = line;
      let j = i;
      while (!block.includes(" from ") && j + 1 < lines.length) {
        j += 1;
        const nextLine = lines[j] ?? "";
        block += `\n${nextLine.endsWith("\r") ? nextLine.slice(0, -1) : nextLine}`;
      }
      const parsed = parseNamedImportStatement(block);
      if (parsed) {
        if (parsed.moduleName.startsWith("node:")) {
          let set = nodeImports.get(parsed.moduleName);
          if (!set) {
            set = new Set<string>();
            nodeImports.set(parsed.moduleName, set);
          }
          for (const spec of parsed.specifiers) set.add(spec);
          i = j + 1;
          continue;
        }
        if (onSharedImport && parsed.moduleName.endsWith("events-runtime.js")) {
          body.push(onSharedImport(parsed.moduleName));
          i = j + 1;
          continue;
        }
      }
    }

    body.push(line);
    i += 1;
  }

  return body.join("\n");
}

export function bundleOpencodePlugin(sourcePath: string, sourceContent: string): string {
  if (!sourceContent.includes("events-runtime.js")) {
    return sourceContent;
  }

  const nodeImports = new Map<string, Set<string>>();
  let inlinedAny = false;

  const entryBody = extractTopLevelImports(sourceContent, nodeImports, (moduleName) => {
    const sharedPath = resolve(dirname(sourcePath), moduleName);
    if (!existsSync(sharedPath)) {
      throw new Error(`Shared adapter runtime not found: ${sharedPath}`);
    }
    assertSafeTargetFile(sharedPath, "shared runtime");
    let sharedRaw = readFileSync(sharedPath, "utf8");
    if (sharedRaw.startsWith("#!")) {
      const nl = sharedRaw.indexOf("\n");
      sharedRaw = nl === -1 ? "" : sharedRaw.slice(nl + 1);
    }
    const sharedWithoutImports = extractTopLevelImports(sharedRaw, nodeImports);
    const sharedInlined = stripExportKeywordsFromShared(sharedWithoutImports).trim();
    inlinedAny = true;
    return `// --- inlined from adapters/shared/events-runtime.js ---\n${sharedInlined}\n// --- end inlined shared runtime ---`;
  });

  if (!inlinedAny) {
    return sourceContent;
  }

  const mergedImportLines: string[] = [];
  for (const moduleName of [...nodeImports.keys()].sort((a, b) => a.localeCompare(b))) {
    const specs = [...(nodeImports.get(moduleName) ?? [])].sort((a, b) => a.localeCompare(b));
    if (specs.length === 0) continue;
    mergedImportLines.push(`import { ${specs.join(", ")} } from "${moduleName}";`);
  }

  const trimmedBody = entryBody.replace(/^\n+/, "");
  return `${mergedImportLines.join("\n")}\n\n${trimmedBody}${trimmedBody.endsWith("\n") ? "" : "\n"}`;
}

function writeFileWithBackup(destPath: string, backupPath: string, content: string, shouldBackup: boolean): void {
  assertSafeAncestorDirs(destPath, "destination");
  assertSafeTargetFile(destPath, "destination");
  if (shouldBackup) {
    assertSafeAncestorDirs(backupPath, "backup");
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

function isCatchAllMatcher(groupMatcher: unknown): boolean {
  if (groupMatcher === undefined || groupMatcher === null) return true;
  if (typeof groupMatcher !== "string") return false;
  const trimmed = groupMatcher.trim();
  return trimmed === "" || trimmed === "*" || trimmed === ".*";
}

function mergeCodexHooksConfig(
  existing: Record<string, unknown>,
  sourcePath: string,
  platform: NodeJS.Platform,
): Record<string, unknown> {
  const desiredCommand = formatNodeCommand(sourcePath, platform);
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
    let preservedTimeout = 10;

    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }
      const groupIsCatchAll = isCatchAllMatcher(group.matcher);
      const nextHandlers: unknown[] = [];
      for (const handler of group.hooks) {
        if (isPlainObject(handler) && isCodexHerdrJevCommand(handler.command, desiredCommand, sourcePath)) {
          const timeout = typeof handler.timeout === "number" ? handler.timeout : 10;
          preservedTimeout = timeout;
          if (groupIsCatchAll && !matched) {
            matched = true;
            nextHandlers.push({
              ...handler,
              type: "command",
              command: desiredCommand,
              timeout,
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
        hooks: [{ type: "command", command: desiredCommand, timeout: preservedTimeout }],
      });
    }
    mergedHooks[event] = nextGroups;
  }

  return { ...existing, hooks: mergedHooks };
}

function buildAgyHookEntry(sourcePath: string, platform: NodeJS.Platform): Record<string, unknown> {
  const command = formatNodeCommand(sourcePath, platform);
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
  const platform = options.platform ?? process.platform;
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

  assertSafeAncestorDirs(destPath, "destination");
  assertSafeAncestorDirs(backupPath, "backup");
  assertSafeTargetFile(destPath, "destination");

  const dryRun = Boolean(options.dryRun);

  const runInstallStep = (): InstallAdapterResult => {
    assertSafeAncestorDirs(destPath, "destination");
    assertSafeAncestorDirs(backupPath, "backup");
    const destExists = assertSafeTargetFile(destPath, "destination");

    let nextContent: string;
    let changed: boolean;

    if (normalized === "opencode") {
      const sourceContent = bundleOpencodePlugin(sourcePath, readFileSync(sourcePath, "utf8"));
      const currentContent = destExists ? readFileSync(destPath, "utf8") : null;
      nextContent = sourceContent;
      changed = currentContent !== sourceContent;
    } else if (normalized === "codex") {
      const existingObj = destExists ? readExistingJsonObject(destPath, "Codex hooks.json") : {};
      const merged = mergeCodexHooksConfig(existingObj, sourcePath, platform);
      nextContent = `${JSON.stringify(merged, null, 2)}\n`;
      changed = !destExists || !deepEqual(existingObj, merged);
    } else {
      const existingObj = destExists ? readExistingJsonObject(destPath, "agy hooks.json") : {};
      const desiredEntry = buildAgyHookEntry(sourcePath, platform);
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
  };

  if (dryRun) {
    return runInstallStep();
  }

  const lockPath = resolveInstallLockPath(destPath);
  return withSyncFileLock(lockPath, runInstallStep, options.lockTimeoutMs ?? LOCK_TIMEOUT_MS);
}
