import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolveStateDir } from "../herdr/state-dir.js";

/**
 * Checkpoints + rollback = terminal translation of cc-haha's Workflow phases
 * (interrupt + resume from a breakpoint). Each checkpoint snapshots the git
 * working tree; rollback restores it. Pure stdlib git (no libgit binding).
 */

export interface CheckpointSpec {
  id: string;
  turnId?: string;
  agent?: string;
  message: string;
  branch?: string;
  /** true to include untracked files in the snapshot. */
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
}

function checkpointsDir(stateDir?: string): string {
  const dir = join(resolveStateDir(), "checkpoints");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function checkpointStatePath(stateDir?: string): string {
  return join(checkpointsDir(stateDir), "index.json");
}

function runGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000 });
  return { ok: res.status === 0, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function gitAvailable(cwd: string): boolean {
  return runGit(["rev-parse", "--is-inside-work-tree"], cwd).ok;
}

export function makeCheckpointId(parts: Record<string, string | number | boolean>, stateDir?: string): string {
  const payload = Object.entries(parts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("|");
  return createHash("sha256").update(`${payload}:${resolveStateDir()}`).digest("hex").slice(0, 16);
}

/** Snapshots the working tree into a dedicated branch and returns the checkpoint. */
export function createCheckpoint(spec: CheckpointSpec, opts: { cwd?: string; stateDir?: string } = {}): Checkpoint {
  const cwd = opts.cwd ?? process.cwd();
  if (!gitAvailable(cwd)) {
    throw new Error("createCheckpoint: not inside a git worktree");
  }
  const branch = spec.branch ?? `checkpoint/${spec.agent ?? "agent"}/${spec.turnId ?? "x"}`;
  const id = makeCheckpointId({ ...spec, at: Date.now() }, opts.stateDir);

  const mkBranch = runGit(["checkout", "-B", branch], cwd);
  if (!mkBranch.ok) {
    // branch may already exist from a retry
    const force = runGit(["checkout", "-f", branch], cwd);
    if (!force.ok) throw new Error(`checkpoint: checkout failed: ${force.stderr}`);
  }
  const addArgs = ["add", spec.includeUntracked ? "--all" : "."];
  const add = runGit(addArgs, cwd);
  if (!add.ok) throw new Error(`checkpoint: add failed: ${add.stderr}`);
  const commit = runGit(
    ["commit", "--no-verify", "-m", `${spec.message}\n\n[checkpoint:${id}]`],
    cwd,
  );
  if (!commit.ok) {
    // nothing to commit (idempotent retry)
  }
  const rev = runGit(["rev-parse", "HEAD"], cwd);
  const count = runGit(["diff", "--count", "HEAD~1", "HEAD"], cwd);
  const files = parseInt(count.stdout.trim() || "0", 10);

  const checkpoint: Checkpoint = {
    id,
    message: spec.message,
    turnId: spec.turnId,
    agent: spec.agent,
    branch,
    commit: rev.stdout.trim(),
    createdAt: Date.now(),
    files: Number.isNaN(files) ? 0 : files,
  };
  upsertCheckpoint(checkpoint, opts.stateDir);
  return checkpoint;
}

function loadIndex(stateDir?: string): Record<string, Checkpoint> {
  try {
    const parsed = JSON.parse(readFileSync(checkpointStatePath(stateDir), "utf8")) as Record<string, Checkpoint>;
    return parsed;
  } catch {
    return {};
  }
}

function saveIndex(index: Record<string, Checkpoint>, stateDir?: string): void {
  writeFileSync(checkpointStatePath(stateDir), JSON.stringify(index, null, 2), { mode: 0o600 });
}

export function upsertCheckpoint(cp: Checkpoint, stateDir?: string): void {
  const index = loadIndex(stateDir);
  index[cp.id] = cp;
  saveIndex(index, stateDir);
}

export function listCheckpoints(stateDir?: string): Checkpoint[] {
  return Object.values(loadIndex(stateDir)).sort((a, b) => b.createdAt - a.createdAt);
}

export function getCheckpoint(id: string, stateDir?: string): Checkpoint | null {
  return loadIndex(stateDir)[id] ?? null;
}

/** Restores the working tree to the checkpoint's commit (soft reset keeps index). */
export function rollbackTo(checkpoint: Checkpoint, opts: { cwd?: string } = {}): { ok: boolean; error?: string; branch: string } {
  const cwd = opts.cwd ?? process.cwd();
  if (!gitAvailable(cwd)) return { ok: false, error: "not a git worktree", branch: checkpoint.branch };
  const reset = runGit(["reset", "--soft", checkpoint.commit], cwd);
  if (!reset.ok) return { ok: false, error: reset.stderr, branch: checkpoint.branch };
  return { ok: true, branch: checkpoint.branch };
}

/** Deletes the checkpoint metadata (keeps the git branch) or the branch too. */
export function deleteCheckpoint(id: string, opts: { stateDir?: string; deleteBranch?: boolean } = {}): boolean {
  const index = loadIndex(opts.stateDir);
  const cp = index[id];
  if (!cp) return false;
  delete index[id];
  saveIndex(index, opts.stateDir);
  if (opts.deleteBranch && gitAvailable(process.cwd())) {
    runGit(["branch", "-D", cp.branch], process.cwd());
  }
  return true;
}

/** Removes an entire checkpoint's snapshot files on disk (worktree dir). */
export function clearCheckpointFiles(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function formatCheckpoint(cp: Checkpoint): string {
  const when = new Date(cp.createdAt).toISOString();
  return `${cp.id}  [${cp.branch}]  ${cp.commit.slice(0, 10)}  ${cp.files} files  ${when}  ·  ${cp.message.slice(0, 60)}`;
}

export function formatCheckpoints(cps: Checkpoint[]): string {
  if (!cps.length) return "No checkpoints.";
  const header = `Checkpoints: ${cps.length}`;
  return [header, "", ...cps.map(formatCheckpoint)].join("\n");
}

/** Lists snapshot files that exist under the checkpoints dir (for diagnostics). */
export function listSnapshotFiles(stateDir?: string): string[] {
  const dir = checkpointsDir(stateDir);
  const files: string[] = [];
  const walk = (sub: string): void => {
    for (const e of readdirSync(sub, { withFileTypes: true })) {
      const full = join(sub, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) files.push(full);
    }
  };
  if (readdirSync(dir, { withFileTypes: true }).length) walk(dir);
  return files;
}
