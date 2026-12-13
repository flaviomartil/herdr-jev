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

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

function readJson(path: string): Record<string, any> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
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
    const deny = readJson(file)?.permissions?.deny;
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

export function deniedByReadRules(paths: readonly string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; home?: string }): string | undefined {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const posix = paths.map((p) => p.split(sep).join("/"));
  for (const source of denySources(opts.cwd, env, home)) {
    for (const rule of source.rules) {
      const match = /^Read(?:\((.*)\))?$/.exec(rule.trim());
      if (!match) continue;
      const spec = match[1]?.trim();
      if (!spec || spec === "*" || spec === "**") return rule;
      for (const pattern of rulePatterns(spec, source.root, opts.cwd, home)) {
        const regex = globToRegExp(pattern);
        const dirPrefix = pattern.endsWith("/") ? pattern : undefined;
        if (posix.some((p) => regex.test(p) || (dirPrefix !== undefined && p.startsWith(dirPrefix)))) return rule;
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
