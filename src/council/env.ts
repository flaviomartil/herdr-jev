import { realpathSync } from "node:fs";
import path from "node:path";

const REPO_LOCAL_GIT = [
  "GIT_INDEX_FILE",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
];

export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const key of REPO_LOCAL_GIT) delete copy[key];
  return copy;
}

function trimTrailingSep(value: string, pathImpl: typeof path): string {
  if (pathImpl.sep !== "\\") return value.replace(/\/+$/u, "");
  if (/^[A-Za-z]:[\\/]*$/u.test(value)) return `${value.slice(0, 2)}\\`;
  return value.replace(/[\\/]+$/u, "");
}

function under(value: string, root: string, pathImpl: typeof path): boolean {
  if (pathImpl.sep === "\\" && pathImpl.isAbsolute(value) && pathImpl.isAbsolute(root)) {
    const rel = pathImpl.relative(root, value);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel));
  }
  return value === root || value.startsWith(`${root}${pathImpl.sep}`);
}

function resolved(value: string): string | undefined {
  try {
    return realpathSync(value);
  } catch {
    return undefined;
  }
}

function withReal(values: readonly string[], pathImpl: typeof path): string[] {
  const out = new Set<string>();
  for (const value of values) {
    out.add(value);
    const real = pathImpl.isAbsolute(value) ? resolved(value) : undefined;
    if (real !== undefined) out.add(trimTrailingSep(real, pathImpl));
  }
  return [...out];
}

export function scrubbedEnv(cwd: string, repoRoots: readonly string[] = [], env: NodeJS.ProcessEnv = process.env, pathImpl: typeof path = path): { env: NodeJS.ProcessEnv; scrubbed: string[] } {
  const copy = cleanEnv(env);
  const scrubbed: string[] = [];
  const homeCandidates = [env.HOME ?? ""];
  if (pathImpl.sep === "\\") {
    if (env.USERPROFILE) homeCandidates.push(env.USERPROFILE);
    else if (env.HOMEDRIVE && env.HOMEPATH) homeCandidates.push(`${env.HOMEDRIVE}${env.HOMEPATH}`);
  }
  const homes = withReal(homeCandidates.map((candidate) => trimTrailingSep(candidate, pathImpl)).filter((candidate) => candidate !== ""), pathImpl);
  const roots = withReal(repoRoots.map((root) => trimTrailingSep(root, pathImpl)).filter((root) => root !== ""), pathImpl).filter((root) => root !== "" && !homes.some((candidate) => under(candidate, root, pathImpl)));
  const inside = (part: string): boolean => {
    if (roots.length === 0) return false;
    if (roots.some((root) => under(part, root, pathImpl))) return true;
    if (!pathImpl.isAbsolute(part)) return false;
    const real = resolved(part);
    return real !== undefined && roots.some((root) => under(real, root, pathImpl));
  };
  for (const [key, value] of Object.entries(copy)) {
    if (key === "PWD" || key === "OLDPWD" || typeof value !== "string") continue;
    const parts = value.split(pathImpl.delimiter);
    const kept = parts.filter((part) => !inside(part));
    if (kept.length === parts.length) continue;
    if (kept.length === 0) delete copy[key];
    else copy[key] = kept.join(pathImpl.delimiter);
    scrubbed.push(key);
  }
  delete copy.OLDPWD;
  copy.PWD = cwd;
  return { env: copy, scrubbed };
}
