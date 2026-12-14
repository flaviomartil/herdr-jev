import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { resolveStateDir } from "../herdr/state-dir.js";
import { claimFence } from "../herdr/file-lock.js";

export interface CheckpointSpec {
  id: string;
  turnId?: string;
  agent?: string;
  message: string;
  branch?: string;
  includeUntracked?: boolean;
}

export interface Checkpoint {
  id: string;
  message: string;
  turnId?: string;
  agent?: string;
  branch: string;
  commit: string;
  createdAt: number;
  files: number;
  repo: string;
  gitDir: string;
  ref: string;
}

export interface RollbackPreview {
  checkpointId: string;
  repo: string;
  commit: string;
  currentTree: string;
  token: string;
  files: string[];
}

function checkpointsDir(stateDir?: string): string {
  const dir = join(stateDir ? resolve(stateDir) : resolveStateDir(), "checkpoints");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function checkpointStatePath(stateDir?: string): string {
  return join(checkpointsDir(stateDir), "index.json");
}

function runGitResult(args: string[], cwd: string, opts: { env?: NodeJS.ProcessEnv; input?: string | Buffer } = {}) {
  return spawnSync(Bun.which("git", { PATH: opts.env?.PATH ?? process.env.PATH ?? "" }) ?? "git", args, { cwd, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...opts.env }, input: opts.input });
}

function runGitBytes(args: string[], cwd: string, opts: { env?: NodeJS.ProcessEnv; input?: string | Buffer } = {}): Buffer {
  const result = runGitResult(args, cwd, opts);
  if (result.status !== 0) throw new Error(result.stderr?.toString("utf8").trim() || result.error?.message || `git ${args[0]} failed`);
  return result.stdout;
}

function runGit(args: string[], cwd: string, opts: { env?: NodeJS.ProcessEnv; input?: string | Buffer } = {}): string {
  return runGitBytes(args, cwd, opts).toString("utf8");
}

function repository(cwd: string): { repo: string; gitDir: string } {
  const repo = realpathSync(runGit(["rev-parse", "--show-toplevel"], cwd).trim());
  const gitDir = realpathSync(runGit(["rev-parse", "--absolute-git-dir"], cwd).trim());
  return { repo, gitDir };
}

export function gitAvailable(cwd: string): boolean {
  try {
    return runGit(["rev-parse", "--is-inside-work-tree"], cwd).trim() === "true";
  } catch {
    return false;
  }
}

export function makeCheckpointId(parts: Record<string, string | number | boolean>, stateDir?: string): string {
  const payload = Object.entries(parts).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("|");
  return createHash("sha256").update(`${payload}:${stateDir ? resolve(stateDir) : resolveStateDir()}`).digest("hex").slice(0, 16);
}

function treeFromWorktree(repo: string, includeUntracked: boolean, extraPaths: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "herdr-checkpoint-index-"));
  try {
    const index = join(dir, "index");
    const indexPath = runGit(["rev-parse", "--git-path", "index"], repo).trim();
    const actualIndex = isAbsolute(indexPath) ? indexPath : resolve(repo, indexPath);
    if (existsSync(actualIndex)) copyFileSync(actualIndex, index);
    const env = { GIT_INDEX_FILE: index };
    if (!existsSync(index)) runGit(["read-tree", "--empty"], repo, { env });
    const flags = runGit(["ls-files", "-v", "-z"], repo, { env }).split("\0").filter(Boolean);
    if (flags.some((entry) => /^[a-zS] /.test(entry))) throw new Error("checkpoint cannot capture files with assume-unchanged or skip-worktree index flags");
    runGit(["add", includeUntracked ? "-A" : "-u", "--", "."], repo, { env });
    const tracked = new Set(runGit(["ls-files", "-z"], repo, { env }).split("\0").filter(Boolean));
    const additions: string[] = [];
    for (const path of extraPaths) {
      try {
        if (lstatSync(join(repo, path)).isDirectory()) throw new Error(`checkpoint path conflicts with directory: ${path}`);
        if (!tracked.has(path)) additions.push(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      }
    }
    if (additions.length) runGit(["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], repo, { env: { ...env, GIT_LITERAL_PATHSPECS: "1" }, input: `${additions.join("\0")}\0` });
    return runGit(["write-tree"], repo, { env }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function treePaths(tree: string, repo: string): string[] {
  return runGit(["ls-tree", "-r", "-z", "--name-only", tree], repo).split("\0").filter(Boolean);
}

export function createCheckpoint(spec: CheckpointSpec, opts: { cwd?: string; stateDir?: string } = {}): Checkpoint {
  const cwd = opts.cwd ?? process.cwd();
  if (!gitAvailable(cwd)) throw new Error("createCheckpoint: not inside a git worktree");
  const { repo, gitDir } = repository(cwd);
  const tree = treeFromWorktree(repo, spec.includeUntracked === true);
  const id = makeCheckpointId({ id: spec.id, nonce: randomBytes(16).toString("hex") }, opts.stateDir);
  let branch: string;
  try {
    branch = runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], repo).trim();
  } catch {
    branch = "HEAD";
  }
  const commit = runGit(["-c", "user.name=herdr-jev", "-c", "user.email=checkpoint@localhost", "commit-tree", tree], repo, { input: `${spec.message}\n` }).trim();
  const ref = `refs/herdr-jev/checkpoints/${id}`;
  runGit(["update-ref", ref, commit, ""], repo);
  const checkpoint: Checkpoint = { id, message: spec.message, turnId: spec.turnId, agent: spec.agent, branch, commit, createdAt: Date.now(), files: treePaths(tree, repo).length, repo, gitDir, ref };
  try {
    upsertCheckpoint(checkpoint, opts.stateDir);
  } catch (error) {
    runGit(["update-ref", "-d", ref, commit], repo);
    throw error;
  }
  return checkpoint;
}

function loadIndex(stateDir?: string): Record<string, Checkpoint> {
  try {
    return JSON.parse(readFileSync(checkpointStatePath(stateDir), "utf8")) as Record<string, Checkpoint>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function saveIndex(index: Record<string, Checkpoint>, stateDir?: string): void {
  const path = checkpointStatePath(stateDir);
  const temp = `${path}.${process.pid}.${randomBytes(16).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(index, null, 2), { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function withIndexLock<T>(stateDir: string | undefined, fn: () => T): T {
  const path = `${checkpointStatePath(stateDir)}.lock`;
  const deadline = Date.now() + 15_000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let lock: ReturnType<typeof claimFence>;
    try {
      lock = claimFence(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error(`checkpoint index lock timeout: ${path}`);
      Atomics.wait(wait, 0, 0, 25);
      continue;
    }
    try {
      return fn();
    } finally {
      lock.release();
    }
  }
}

export function upsertCheckpoint(cp: Checkpoint, stateDir?: string): void {
  withIndexLock(stateDir, () => {
    const index = loadIndex(stateDir);
    index[cp.id] = cp;
    saveIndex(index, stateDir);
  });
}

export function listCheckpoints(stateDir?: string): Checkpoint[] {
  return Object.values(loadIndex(stateDir)).sort((a, b) => b.createdAt - a.createdAt);
}

export function getCheckpoint(id: string, stateDir?: string): Checkpoint | null {
  return loadIndex(stateDir)[id] ?? null;
}

function validateCheckpoint(cp: Checkpoint, cwd: string): string {
  const actual = repository(cwd);
  if (!cp.repo || !cp.gitDir || actual.repo !== cp.repo || actual.gitDir !== cp.gitDir) throw new Error("checkpoint belongs to another repository or worktree");
  if (!/^[a-f0-9]{40,64}$/.test(cp.commit) || !/^refs\/herdr-jev\/checkpoints\/[a-f0-9]{16}$/.test(cp.ref) || cp.ref !== `refs/herdr-jev/checkpoints/${cp.id}`) throw new Error("invalid checkpoint metadata");
  if (runGit(["rev-parse", "--verify", cp.ref], actual.repo).trim() !== cp.commit) throw new Error("checkpoint reference does not match");
  return actual.repo;
}

export function previewRollback(checkpoint: Checkpoint, opts: { cwd?: string } = {}): RollbackPreview {
  const repo = validateCheckpoint(checkpoint, opts.cwd ?? process.cwd());
  const currentTree = treeFromWorktree(repo, false, treePaths(checkpoint.commit, repo));
  const files = runGit(["diff", "--name-only", "-z", currentTree, checkpoint.commit], repo).split("\0").filter(Boolean);
  const token = createHash("sha256").update(JSON.stringify([checkpoint.id, repo, checkpoint.gitDir, checkpoint.commit, currentTree])).digest("hex");
  return { checkpointId: checkpoint.id, repo, commit: checkpoint.commit, currentTree, token, files };
}

export function rollbackTo(checkpoint: Checkpoint, opts: { cwd?: string; confirm?: boolean; expectedToken?: string } = {}): { ok: boolean; error?: string; branch: string; recoveryRef?: string; recoveryCommit?: string } {
  let recoveryRef: string | undefined;
  let recoveryCommit: string | undefined;
  try {
    if (opts.confirm !== true || !opts.expectedToken) throw new Error("explicit confirmation and preview token required");
    const preview = previewRollback(checkpoint, opts);
    if (preview.token !== opts.expectedToken) throw new Error("worktree changed since preview; preview again");
    const patch = runGitBytes(["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--no-renames", "--no-color", preview.currentTree, checkpoint.commit], preview.repo);
    if (patch.length) {
      runGit(["apply", "--check", "--binary", "-p1", "-"], preview.repo, { input: patch });
      recoveryCommit = runGit(["-c", "user.name=herdr-jev", "-c", "user.email=checkpoint@localhost", "commit-tree", preview.currentTree], preview.repo, { input: `Recovery before rollback ${checkpoint.id}\n` }).trim();
      recoveryRef = `refs/herdr-jev/recovery/${randomBytes(16).toString("hex")}`;
      runGit(["update-ref", recoveryRef, recoveryCommit, ""], preview.repo);
      runGit(["apply", "--binary", "-p1", "-"], preview.repo, { input: patch });
    }
    return { ok: true, branch: checkpoint.branch, recoveryRef, recoveryCommit };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), branch: checkpoint.branch, recoveryRef, recoveryCommit };
  }
}

function isStaleCheckpoint(cp: Checkpoint): boolean {
  const actual = repository(cp.repo);
  if (actual.repo !== cp.repo || actual.gitDir !== cp.gitDir) return true;
  try {
    return runGit(["rev-parse", "--verify", cp.ref], cp.repo).trim() !== cp.commit;
  } catch {
    const result = runGitResult(["for-each-ref", "--format=%(objectname)", cp.ref], cp.repo);
    if (result.error) throw result.error;
    if (result.status !== 0 || result.stderr?.toString("utf8").trim()) throw new Error(result.stderr?.toString("utf8").trim() || `git for-each-ref failed`);
    return result.stdout.toString("utf8").trim() !== cp.commit;
  }
}

export function deleteCheckpoint(id: string, opts: { stateDir?: string; deleteBranch?: boolean } = {}): boolean {
  return withIndexLock(opts.stateDir, () => {
    const index = loadIndex(opts.stateDir);
    const cp = index[id];
    if (!cp) return false;
    if (cp.ref && cp.repo && gitAvailable(cp.repo)) {
      try {
        validateCheckpoint(cp, cp.repo);
        runGit(["update-ref", "-d", cp.ref, cp.commit], cp.repo);
      } catch (error) {
        let stale: boolean;
        try {
          stale = isStaleCheckpoint(cp);
        } catch {
          stale = false;
        }
        if (!stale) throw error;
      }
    }
    delete index[id];
    saveIndex(index, opts.stateDir);
    return true;
  });
}

export function formatCheckpoint(cp: Checkpoint): string {
  return `${cp.id}  [${cp.branch}]  ${cp.commit.slice(0, 10)}  ${cp.files} files  ${new Date(cp.createdAt).toISOString()}  ·  ${cp.message.slice(0, 60)}`;
}

export function formatCheckpoints(cps: Checkpoint[]): string {
  return cps.length ? [`Checkpoints: ${cps.length}`, "", ...cps.map(formatCheckpoint)].join("\n") : "No checkpoints.";
}

export function listSnapshotFiles(stateDir?: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(checkpointsDir(stateDir));
  return files;
}
