import { readFileSync, statSync } from "node:fs";
import { win32 } from "node:path";

/**
 * Windows runs a `.cmd`/`.bat` file through cmd.exe, which parses the command line again: a
 * `"`, `&`, `|`, `%` or `^` inside an argument (a prompt, a JSON schema) can end the quoting and
 * run a second command (the "BatBadBut" class). npm installs most agent CLIs as such shims, so
 * argv that carries prompt text must never reach one.
 *
 * `safeSpawnArgv` resolves the program the way Windows would (PATH x PATHEXT). When it lands on
 * an npm cmd-shim, the shim is unwrapped to the program it calls (`node <script>` or the native
 * `.exe`), so nothing goes through cmd.exe. Any other batch file is refused when an argument
 * holds a character cmd.exe would interpret. POSIX argv is returned unchanged.
 */

/** Characters cmd.exe re-interprets inside a batch file's arguments. */
const CMD_META = /["%&|<>^!()\r\n]/;

export class UnsafeBatchArgvError extends Error {
  constructor(script: string) {
    super(
      `refusing to pass an argument with cmd.exe metacharacters to the batch file ${script}: ` +
        "cmd.exe would re-parse it and could run part of it as a command. Install the CLI as an .exe or through npm.",
    );
    this.name = "UnsafeBatchArgvError";
  }
}

export interface SafeArgvDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isFile?: (path: string) => boolean;
  readText?: (path: string) => string;
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

const defaultIsFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** Resolve a command name the way CreateProcess/cmd would: each PATH entry, each PATHEXT. */
export function resolveWindowsCommand(command: string, deps: SafeArgvDeps = {}): string | null {
  const env = deps.env ?? process.env;
  const isFile = deps.isFile ?? defaultIsFile;
  const exts = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const hasExt = win32.extname(command) !== "";
  const candidates = (base: string): string[] => (hasExt ? [base] : exts.map((ext) => base + ext.toLowerCase()));
  if (/[\\/]/.test(command)) return candidates(command).find(isFile) ?? null;
  for (const dir of (envValue(env, "PATH") || "").split(";").filter(Boolean)) {
    const found = candidates(win32.join(dir, command)).find(isFile);
    if (found) return found;
  }
  return null;
}

/**
 * Read the command an npm cmd-shim runs, e.g.
 *   "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
 *   "%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
 * Returns the argv prefix that replaces the shim, or null when the file is not such a shim.
 */
export function unwrapNpmShim(shim: string, deps: SafeArgvDeps = {}): string[] | null {
  const isFile = deps.isFile ?? defaultIsFile;
  let text: string;
  try {
    text = (deps.readText ?? ((p: string) => readFileSync(p, "utf8")))(shim);
  } catch {
    return null;
  }
  const dir = win32.dirname(shim);
  const line = text.split(/\r?\n/).reverse().find((l) => /"\s*%\*\s*$/.test(l));
  if (!line) return null;
  const tokens = trailingQuotedTokens(line.slice(0, line.lastIndexOf("%*")));
  if (tokens.length === 0) return null;
  const prefix: string[] = [];
  for (const token of tokens) {
    if (token === "%_prog%") {
      const local = win32.join(dir, "node.exe");
      prefix.push(isFile(local) ? local : "node");
      continue;
    }
    if (!token.startsWith("%dp0%")) return null;
    const path = win32.join(dir, token.slice("%dp0%".length));
    if (path.includes("%") || !isFile(path)) return null;
    prefix.push(path);
  }
  if (prefix.length === 0) return null;
  // The shim must end in a real program, never another batch file.
  if (/\.(cmd|bat)$/i.test(prefix[0]!)) return null;
  if (prefix.length === 1 && !/\.(exe|com)$/i.test(prefix[0]!)) return null;
  return prefix;
}

/**
 * The quoted tokens at the end of a shim line, right before %*: the program and its script.
 * Scanned from the end with indexOf, so the cost stays linear in the line length.
 */
function trailingQuotedTokens(head: string): string[] {
  const tokens: string[] = [];
  let rest = head.trimEnd();
  while (rest.endsWith('"')) {
    const open = rest.lastIndexOf('"', rest.length - 2);
    if (open < 0) return [];
    tokens.unshift(rest.slice(open + 1, -1));
    rest = rest.slice(0, open).trimEnd();
  }
  return tokens;
}

/** argv that is safe to hand to spawn/spawnSync without a shell on this platform. */
export function safeSpawnArgv(argv: readonly string[], deps: SafeArgvDeps = {}): string[] {
  const [command, ...args] = argv;
  if (command === undefined || (deps.platform ?? process.platform) !== "win32") return [...argv];
  const resolved = resolveWindowsCommand(command, deps);
  if (!resolved || !/\.(cmd|bat)$/i.test(resolved)) return [...argv];
  const unwrapped = unwrapNpmShim(resolved, deps);
  if (unwrapped) return [...unwrapped, ...args];
  if (args.some((arg) => CMD_META.test(arg))) throw new UnsafeBatchArgvError(resolved);
  return [...argv];
}
