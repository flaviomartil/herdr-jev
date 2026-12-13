import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveStateDir } from "../herdr/state-dir.js";

/**
 * The MCP server reads a briefFile on behalf of a model, so it must not become a way around the
 * orchestrator's own Read restrictions (a confused deputy). The local CLI keeps reading any path.
 */
export interface BriefGuardOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Test seam: the state dir, or null when none is configured. */
  stateDir?: string | null;
  /** Test seam: the temp dir root (defaults to os.tmpdir()). */
  tmpDir?: string;
  home?: string;
}

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// `**` may contain `/` but stops at a line break. `*` and `?` stop at `/`.
function isLineBreak(char: string): boolean {
  return char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";
}

type GlobToken =
  | { op: "lit"; char: string }
  | { op: "question" }
  | { op: "star" }
  | { op: "globstar" }
  | { op: "globstarSlash" };

function tokenizeGlob(glob: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < glob.length; i++) {
    const char = glob.charAt(i);
    if (char === "*") {
      if (glob.charAt(i + 1) === "*") {
        i++;
        if (glob.charAt(i + 1) === "/") {
          i++;
          tokens.push({ op: "globstarSlash" });
        } else tokens.push({ op: "globstar" });
      } else tokens.push({ op: "star" });
    } else if (char === "?") tokens.push({ op: "question" });
    else tokens.push({ op: "lit", char });
  }
  return tokens;
}

function blank(length: number): boolean[] {
  return Array.from({ length }, () => false);
}

// `*` / `**` consume a variable run. One forward scan per token keeps the match O(pattern × text).
function matchStar(text: string, from: readonly boolean[]): boolean[] {
  const next = blank(from.length);
  let active = false;
  for (let i = 0; i < from.length; i++) {
    if (from[i]) active = true;
    if (active) next[i] = true;
    if (i < text.length && text.charAt(i) === "/") active = false;
  }
  return next;
}

function matchGlobstar(text: string, from: readonly boolean[]): boolean[] {
  const next = blank(from.length);
  let active = false;
  for (let i = 0; i < from.length; i++) {
    if (i > 0 && isLineBreak(text.charAt(i - 1))) active = false;
    if (from[i]) active = true;
    if (active) next[i] = true;
  }
  return next;
}

function matchGlobstarSlash(text: string, from: readonly boolean[]): boolean[] {
  const next = blank(from.length);
  let open = false;
  for (let i = 0; i < from.length; i++) {
    if (i > 0 && isLineBreak(text.charAt(i - 1))) open = false;
    if (open && text.charAt(i - 1) === "/") next[i] = true;
    if (from[i]) {
      next[i] = true;
      open = true;
    }
  }
  return next;
}

function globMatches(glob: string, text: string): boolean {
  let reach = blank(text.length + 1);
  reach[0] = true;
  for (const token of tokenizeGlob(glob)) {
    if (token.op === "star") {
      reach = matchStar(text, reach);
      continue;
    }
    if (token.op === "globstar") {
      reach = matchGlobstar(text, reach);
      continue;
    }
    if (token.op === "globstarSlash") {
      reach = matchGlobstarSlash(text, reach);
      continue;
    }
    const next = blank(text.length + 1);
    for (let i = 0; i < text.length; i++) {
      if (!reach[i]) continue;
      const char = text.charAt(i);
      if (token.op === "question" ? char !== "/" : char === token.char) next[i + 1] = true;
    }
    reach = next;
  }
  return reach[text.length];
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

interface DenySource {
  rules: string[];
  root: string;
}

function denySources(cwd: string, env: NodeJS.ProcessEnv, home: string): DenySource[] {
  const account = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const files: Array<{ file: string; root: string }> = [
    { file: join(account, "settings.json"), root: account },
    { file: join(account, "settings.local.json"), root: account },
    { file: join(cwd, ".claude", "settings.json"), root: cwd },
    { file: join(cwd, ".claude", "settings.local.json"), root: cwd },
  ];
  return files.flatMap(({ file, root }) => {
    const permissions = readJson(file)?.permissions;
    const deny = isRecord(permissions) ? permissions.deny : undefined;
    return Array.isArray(deny) ? [{ rules: deny.filter((r): r is string => typeof r === "string"), root }] : [];
  });
}

// Claude Code path rules: "//abs" absolute, "~/x" home, "/x" relative to the settings root, "x" or "./x"
// relative to cwd. "/x" is also matched as absolute, so an ambiguous rule denies more, never less.
function rulePatterns(spec: string, root: string, cwd: string, home: string): string[] {
  const toPosix = (p: string) => p.split(sep).join("/");
  if (spec.startsWith("//")) return [spec.slice(1)];
  if (spec.startsWith("~/")) return [`${toPosix(home)}/${spec.slice(2)}`];
  if (spec.startsWith("/")) return [spec, `${toPosix(root)}${spec}`];
  return [`${toPosix(cwd)}/${spec.replace(/^\.\//, "")}`];
}

function containsLineBreak(text: string): boolean {
  return text.includes("\n") || text.includes("\r") || text.includes("\u2028") || text.includes("\u2029");
}

// "Read" and "Read(...)". An unclosed parenthesis or a line break inside the parentheses is ignored.
function readDenySpec(rule: string): string | undefined {
  const trimmed = rule.trim();
  if (trimmed === "Read") return "";
  const open = "Read(";
  if (!trimmed.startsWith(open) || !trimmed.endsWith(")")) return undefined;
  const inner = trimmed.slice(open.length, -1);
  if (containsLineBreak(inner)) return undefined;
  return inner.trim();
}

export function deniedByReadRules(paths: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; home?: string }): string | undefined {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const posix = paths.map((p) => p.split(sep).join("/"));
  for (const source of denySources(opts.cwd, env, home)) {
    for (const rule of source.rules) {
      const spec = readDenySpec(rule);
      if (spec === undefined) continue;
      if (spec === "" || spec === "*" || spec === "**") return rule;
      for (const pattern of rulePatterns(spec, source.root, opts.cwd, home)) {
        const dirPrefix = pattern.endsWith("/") ? pattern : undefined;
        if (posix.some((p) => globMatches(pattern, p) || (dirPrefix !== undefined && p.startsWith(dirPrefix)))) return rule;
      }
    }
  }
  return undefined;
}

/** Validates an MCP-supplied brief path and returns its real path; throws with a reason otherwise. */
export function validateMcpBriefFile(file: unknown, opts: BriefGuardOptions): string {
  if (typeof file !== "string" || file.trim() === "") throw new Error("briefFile must be a non-empty path");
  const env = opts.env ?? process.env;
  const cwd = resolve(opts.cwd);
  const absolute = resolve(cwd, file);
  let info;
  try {
    info = lstatSync(absolute);
  } catch {
    throw new Error(`brief file unreadable: ${file}`);
  }
  if (info.isSymbolicLink()) throw new Error(`briefFile must not be a symlink: ${file}`);
  if (!info.isFile()) throw new Error(`brief is not a regular file: ${file}`);
  const real = realOrNull(absolute);
  if (!real) throw new Error(`brief file unreadable: ${file}`);
  let stateDir: string | null | undefined = opts.stateDir;
  if (stateDir === undefined) {
    try {
      stateDir = resolveStateDir(env);
    } catch {
      stateDir = null;
    }
  }
  const roots = [cwd, stateDir, opts.tmpDir ?? tmpdir()].flatMap((r) => (r ? [realOrNull(r) ?? resolve(r)] : []));
  if (!roots.some((root) => within(root, real))) {
    throw new Error(`briefFile must be inside the working directory, the herdr-jev state dir or the temp dir: ${file}`);
  }
  const rule = deniedByReadRules([absolute, real], { cwd: realOrNull(cwd) ?? cwd, env, home: opts.home });
  if (rule) throw new Error(`briefFile is denied by the permission rule ${rule}: ${file}`);
  return real;
}
