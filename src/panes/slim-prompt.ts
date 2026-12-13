import { chmodSync, closeSync, constants as fsConstants, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export type WorkerProfile = "default" | "slim";

export const MAX_BRIEF_BYTES = 64 * 1024;

export const SLIM_PROMPT = [
  "You are a coding agent working in the current directory, a git repository.",
  "You have three tools: Bash, Read and Edit. Use Bash for everything else: search with rg or grep, list files, run tests, create files with heredocs.",
  "Work until the task is done and verified. Run the relevant tests yourself and read their output; do not stop at a plan.",
  "Keep tool output small: filter with grep, head or tail instead of printing whole files or logs.",
  "Change only what the task requires. Do not commit unless asked.",
  "If something fails, find the root cause before changing code. Prefer the simplest fix that works.",
  "When done, reply with a short summary of what you changed and how you verified it.",
].join("\n");

export const SLIM_READONLY_PROMPT = [
  "You are a read-only reviewing agent working in the current directory, a git repository.",
  "You have three tools: Read, Glob and Grep. You cannot run commands or edit files.",
  "Inspect the code relevant to the task and base every finding on what you actually read.",
  "Keep reads small: locate code with Grep and read only the ranges you need.",
  "Report findings with file and line. Do not claim to have changed or run anything.",
  "When done, reply with a short summary of your findings.",
].join("\n");

const BRIEF_INTRO = "The orchestrator who knows this project wrote the brief below. Follow it; it takes precedence over your defaults.";

export function resolveWorkerProfile(explicit?: string, env: NodeJS.ProcessEnv = process.env): WorkerProfile {
  const value = explicit ?? env.HERDR_JEV_WORKER_PROFILE;
  if (value === undefined || value === "") return "default";
  if (value === "slim" || value === "default") return value;
  throw new Error(`invalid worker profile: ${value}`);
}

// O_NONBLOCK keeps a FIFO swapped in after the path check from hanging the process; O_NOFOLLOW
// refuses a symlink swapped in after realpath. Both are 0/undefined on Windows, where plain O_RDONLY is used.
function briefOpenFlags(): number {
  return fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
}

export function readBrief(file: string): string {
  let target: string;
  try {
    target = realpathSync(file);
  } catch {
    throw new Error(`brief file unreadable: ${file}`);
  }
  let fd: number;
  try {
    fd = openSync(target, briefOpenFlags());
  } catch {
    throw new Error(`brief file unreadable: ${file}`);
  }
  try {
    let info;
    try {
      info = fstatSync(fd);
    } catch {
      throw new Error(`brief file unreadable: ${file}`);
    }
    if (!info.isFile()) throw new Error(`brief is not a regular file: ${file}`);
    if (info.size > MAX_BRIEF_BYTES) throw new Error(`brief file too large: ${info.size} bytes (max ${MAX_BRIEF_BYTES})`);
    const buffer = Buffer.alloc(MAX_BRIEF_BYTES + 1);
    let length = 0;
    try {
      while (length < buffer.length) {
        const n = readSync(fd, buffer, length, buffer.length - length, null);
        if (n === 0) break;
        length += n;
      }
    } catch {
      throw new Error(`brief file unreadable: ${file}`);
    }
    if (length > MAX_BRIEF_BYTES) throw new Error(`brief file too large: more than ${MAX_BRIEF_BYTES} bytes (max ${MAX_BRIEF_BYTES})`);
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function buildSlimSystemPrompt(brief?: string, readOnly = false): string {
  const base = readOnly ? SLIM_READONLY_PROMPT : SLIM_PROMPT;
  return brief === undefined ? base : `${base}\n\n${BRIEF_INTRO}\n\n${brief}`;
}

export interface AccountFiles {
  settings?: string;
  local?: string;
}

export const ALLOW_NO_GUARDS_ENV = "HERDR_JEV_SLIM_ALLOW_NO_GUARDS";

function accountDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export function readAccountFiles(env: NodeJS.ProcessEnv = process.env): AccountFiles {
  const read = (name: string): string | undefined => {
    const path = join(accountDir(env), name);
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`slim worker refuses to start: cannot read ${path}`);
    }
  };
  return { settings: read("settings.json"), local: read("settings.local.json") };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSettings(raw: string | undefined, name: string): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) return parsed;
  } catch {
    void 0;
  }
  throw new Error(`slim worker refuses to start: cannot parse account ${name}`);
}

let warnedNoGuards = false;

// A PreToolUse entry only counts as a guard when it runs at least one non-empty command hook.
function isGuardMatcher(matcher: unknown): boolean {
  if (!matcher || typeof matcher !== "object") return false;
  const hooks = (matcher as { hooks?: unknown }).hooks;
  return Array.isArray(hooks) && hooks.some((h) => h?.type === "command" && typeof h.command === "string" && h.command.trim().length > 0);
}

export function guardSettings(files: AccountFiles, env: NodeJS.ProcessEnv = process.env, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const parsed = [parseSettings(files.settings, "settings.json"), parseSettings(files.local, "settings.local.json")];
  const pre: unknown[] = [];
  const lists: Record<"deny" | "ask", string[]> = { deny: [], ask: [] };
  for (const settings of parsed) {
    if (!settings) continue;
    const hooks = isRecord(settings.hooks) ? settings.hooks.PreToolUse : undefined;
    if (hooks !== undefined) {
      if (!Array.isArray(hooks)) throw new Error("slim worker refuses to start: account PreToolUse hooks are not an array");
      pre.push(...hooks.filter(isGuardMatcher));
    }
    const permissions = isRecord(settings.permissions) ? settings.permissions : undefined;
    for (const key of ["deny", "ask"] as const) {
      const rules = permissions?.[key];
      if (Array.isArray(rules)) for (const rule of rules) if (typeof rule === "string" && !lists[key].includes(rule)) lists[key].push(rule);
    }
  }
  if (pre.length === 0) {
    if (env[ALLOW_NO_GUARDS_ENV] !== "1") {
      throw new Error(`slim worker refuses to start: no PreToolUse guard hooks found in the account settings.json or settings.local.json; fix the account settings or set ${ALLOW_NO_GUARDS_ENV}=1 to run without guards`);
    }
    if (!warnedNoGuards) {
      warnedNoGuards = true;
      process.stderr.write(`herdr-jev: WARNING ${ALLOW_NO_GUARDS_ENV}=1, slim worker runs WITHOUT PreToolUse guard hooks\n`);
    }
  }
  const permissions = { ...(lists.deny.length ? { deny: lists.deny } : {}), ...(lists.ask.length ? { ask: lists.ask } : {}) };
  return {
    ...(pre.length ? { hooks: { PreToolUse: pre } } : {}),
    ...(Object.keys(permissions).length ? { permissions } : {}),
    ...extra,
  };
}

let warnedNoBrief = false;

export interface SlimFlagsInput {
  briefFile?: string;
  readOnly: boolean;
  env?: NodeJS.ProcessEnv;
  readFiles?: () => AccountFiles;
  withTools?: boolean;
  settingsExtra?: Record<string, unknown>;
  /** A private dir owned by this invocation; removed as a whole by the caller. */
  promptDir?: string;
  /** Re-emit --disable-slash-commands (skills.mode "off"), which the slim profile otherwise strips. */
  disableSlashCommands?: boolean;
}

export interface SlimFlags {
  flags: string[];
  cleanup: string;
}

export function slimClaudeFlags(input: SlimFlagsInput): SlimFlags {
  const env = input.env ?? process.env;
  const brief = input.briefFile ? readBrief(input.briefFile) : undefined;
  if (brief === undefined && !warnedNoBrief) {
    warnedNoBrief = true;
    process.stderr.write("herdr-jev: slim worker profile running without --brief-file; it has no memory, skills or CLAUDE.md\n");
  }
  const settings = guardSettings((input.readFiles ?? (() => readAccountFiles(env)))(), env, input.settingsExtra);
  // The prompt and the guard settings share one private dir; the whole dir is the cleanup unit,
  // so the guards never appear in argv (ps) and nothing outlives the run.
  let dir: string;
  if (input.promptDir) {
    mkdirSync(input.promptDir, { recursive: true, mode: 0o700 });
    dir = input.promptDir;
  } else {
    dir = mkdtempSync(join(tmpdir(), SLIM_TMP_PREFIX));
  }
  chmodSync(dir, 0o700);
  const writePrivate = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  };
  const file = writePrivate("system-prompt.txt", buildSlimSystemPrompt(brief, input.readOnly));
  const settingsFile = writePrivate("settings.json", JSON.stringify(settings));
  return {
    flags: [
      ...(input.withTools === false ? [] : ["--tools", input.readOnly ? "Read,Glob,Grep" : "Bash,Read,Edit"]),
      "--system-prompt-file", file,
      "--strict-mcp-config",
      "--setting-sources", "",
      "--settings", settingsFile,
      ...(input.disableSlashCommands ? ["--disable-slash-commands"] : []),
    ],
    cleanup: dir,
  };
}

export const SLIM_TMP_PREFIX = "herdr-jev-slim-";

function carriesGuards(value: string): boolean {
  try {
    const parsed = JSON.parse(value);
    return Boolean(parsed) && typeof parsed === "object" && ("hooks" in parsed || "permissions" in parsed);
  } catch {
    return false;
  }
}

export function redactCommand(args: readonly string[]): string[] {
  return args.map((arg, i) => (args[i - 1] === "--settings" && carriesGuards(arg) ? "<guards>" : arg));
}
