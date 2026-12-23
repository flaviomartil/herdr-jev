import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, sep } from "node:path";
import { expireStaleReviews, type ExpiredReview } from "../harness/backend/local/review-store.js";
import { readBoundedEvents } from "../panes/event-reader.js";
import { withReclaimGuard } from "./file-lock.js";
import { isProcessAlive } from "./overview.js";
import { resolveStateDir } from "./state-dir.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const RUN_MIN_AGE_MS = 7 * DAY_MS;
export const RUN_KEEP_NEWEST = 200;
export const LOCK_MIN_AGE_MS = DAY_MS;
export const DISPATCH_MIN_AGE_MS = 7 * DAY_MS;
export const DAILY_PRUNE_INTERVAL_MS = 20 * 60 * 60 * 1000;

const RUN_DIR_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const LOCK_NAME = /^[0-9a-f]{64}(\.dispatch)?$/;
const MAX_DISPATCH_BYTES = 4096;
const MAX_WALK_DEPTH = 4;
const STATE_MARKERS = ["runs", "peer-locks", "local-harness"];
const REMOVE_EMPTY_LOCK = '[ -f "$1" ] && [ ! -L "$1" ] && [ ! -s "$1" ] && rm -f -- "$1"';

export interface PruneItem { path: string; bytes: number }

export interface PruneFailure { kind: string; target: string; error: string }

export interface StatePruneReport {
  stateDir: string;
  apply: boolean;
  runs: PruneItem[];
  emptyLocks: PruneItem[];
  deadDispatch: PruneItem[];
  reviews: ExpiredReview[];
  totals: { items: number; bytes: number };
  skipped: string[];
  failures: PruneFailure[];
}

export interface StatePruneOptions {
  apply?: boolean;
  now?: number;
  isAlive?: (pid: number) => boolean;
  keepNewestRuns?: number;
  beforeRemove?: (item: PruneItem) => void;
}

function realDirectory(path: string): string | null {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() ? path : null;
  } catch {
    return null;
  }
}

const TRAILING_SEPARATORS = sep === "\\" ? /[\\/]+$/ : /\/+$/;

export function assertPrunableStateDir(dir: string, home: string = homedir()): string {
  const given = dir.replace(TRAILING_SEPARATORS, "") || dir;
  let linked = false;
  try { linked = lstatSync(given).isSymbolicLink(); } catch {}
  if (linked) throw new Error("state_dir_unsafe");
  let real: string;
  try {
    real = realpathSync(given);
  } catch {
    throw new Error("state_dir_not_herdr_jev");
  }
  let realHome = home;
  try { realHome = realpathSync(home); } catch {}
  const isAncestorOfHome = (candidate: string) => realHome === candidate || realHome.startsWith(candidate.endsWith(sep) ? candidate : candidate + sep);
  if (real === sep || isAncestorOfHome(real)) throw new Error("state_dir_unsafe");
  if (!STATE_MARKERS.some((name) => realDirectory(join(real, name)) !== null)) throw new Error("state_dir_not_herdr_jev");
  return real;
}

function newestFile(dir: string, depth = 0): { newest: number; bytes: number } {
  let newest = 0;
  let bytes = 0;
  let entries: string[] = [];
  try { entries = readdirSync(dir); } catch { return { newest, bytes }; }
  for (const name of entries) {
    let stat: Stats;
    try { stat = lstatSync(join(dir, name)); } catch { continue; }
    if (stat.isDirectory()) {
      if (depth >= MAX_WALK_DEPTH) continue;
      const inner = newestFile(join(dir, name), depth + 1);
      newest = Math.max(newest, inner.newest);
      bytes += inner.bytes;
    } else {
      newest = Math.max(newest, stat.mtimeMs);
      bytes += stat.size;
    }
  }
  return { newest, bytes };
}

interface RunInfo { path: string; newest: number; bytes: number }

function scanRuns(stateDir: string): RunInfo[] {
  const root = realDirectory(join(stateDir, "runs"));
  if (!root) return [];
  const runs: RunInfo[] = [];
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory() || !RUN_DIR_NAME.test(dirent.name) || dirent.name === "." || dirent.name === "..") continue;
    const path = join(root, dirent.name);
    const walked = newestFile(path);
    let newest = walked.newest;
    if (newest === 0) {
      try { newest = lstatSync(path).mtimeMs; } catch { continue; }
    }
    runs.push({ path, newest, bytes: walked.bytes });
  }
  return runs;
}

function runVerdict(path: string, isAlive: (pid: number) => boolean): "removable" | "keep" {
  const read = readBoundedEvents(join(path, "events.jsonl"));
  if (!read) return "keep";
  const all = [...read.headEvents, ...read.tailEvents, ...read.events];
  const start = [...all].reverse().find((event) => event.type === "start");
  const positive = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);
  const pids = [positive(start?.pid), positive((start as Record<string, unknown> | undefined)?.wrapperPid)].filter((pid): pid is number => pid !== null);
  if (pids.some((pid) => isAlive(pid))) return "keep";
  if (all.some((event) => event.type === "exit" || event.type === "interrupted" || event.type === "timeout")) return "removable";
  return pids.length === 0 ? "keep" : "removable";
}

function planRuns(stateDir: string, now: number, isAlive: (pid: number) => boolean, keepNewest: number): PruneItem[] {
  const runs = scanRuns(stateDir).sort((a, b) => b.newest - a.newest || (a.path < b.path ? -1 : 1));
  return runs
    .slice(keepNewest)
    .filter((run) => now - run.newest > RUN_MIN_AGE_MS && runVerdict(run.path, isAlive) === "removable")
    .map((run) => ({ path: run.path, bytes: run.bytes }));
}

function lockFree(flock: string, path: string): boolean {
  return spawnSync(flock, ["--nonblock", path, "true"], { stdio: "ignore" }).status === 0;
}

function dispatchHolderDead(path: string, isAlive: (pid: number) => boolean): boolean {
  let payload: { pid?: unknown; hostname?: unknown };
  try { payload = JSON.parse(readFileSync(path, "utf8")); } catch { return false; }
  if (!payload || typeof payload !== "object" || payload.hostname !== hostname()) return false;
  const pid = payload.pid;
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && !isAlive(pid);
}

function planLocks(stateDir: string, now: number, isAlive: (pid: number) => boolean, skipped: string[]): { emptyLocks: PruneItem[]; deadDispatch: PruneItem[]; flock: string | null } {
  const emptyLocks: PruneItem[] = [];
  const deadDispatch: PruneItem[] = [];
  const root = realDirectory(join(stateDir, "peer-locks"));
  if (!root) return { emptyLocks, deadDispatch, flock: null };
  const flock = Bun.which("flock");
  let skippedEmpty = false;
  for (const name of readdirSync(root).sort()) {
    if (!LOCK_NAME.test(name)) continue;
    const path = join(root, name);
    let stat: Stats;
    try { stat = lstatSync(path); } catch { continue; }
    if (!stat.isFile()) continue;
    const age = now - stat.mtimeMs;
    if (stat.size === 0) {
      if (age <= LOCK_MIN_AGE_MS) continue;
      if (!flock) { skippedEmpty = true; continue; }
      if (lockFree(flock, path)) emptyLocks.push({ path, bytes: 0 });
    } else if (name.endsWith(".dispatch") && stat.size <= MAX_DISPATCH_BYTES && age > DISPATCH_MIN_AGE_MS && dispatchHolderDead(path, isAlive)) {
      deadDispatch.push({ path, bytes: stat.size });
    }
  }
  if (skippedEmpty) skipped.push("flock_unavailable: empty locks kept");
  return { emptyLocks, deadDispatch, flock };
}

function runStillRemovable(path: string, now: number, isAlive: (pid: number) => boolean): boolean {
  const walked = newestFile(path);
  let newest = walked.newest;
  if (newest === 0) {
    try { newest = lstatSync(path).mtimeMs; } catch { return false; }
  }
  return now - newest > RUN_MIN_AGE_MS && runVerdict(path, isAlive) === "removable";
}

function removeRun(path: string, now: number, isAlive: (pid: number) => boolean): boolean {
  if (!realDirectory(path)) throw new Error("not_a_directory");
  if (!runStillRemovable(path, now, isAlive)) return false;
  rmSync(path, { recursive: true, force: true });
  return true;
}

function removeEmptyLock(flock: string, path: string): void {
  const result = spawnSync(flock, ["--nonblock", path, "sh", "-c", REMOVE_EMPTY_LOCK, "sh", path], { stdio: "ignore" });
  if (result.status !== 0) throw new Error("lock_held_or_changed");
}

function removeDeadDispatch(path: string, expected: PruneItem, isAlive: (pid: number) => boolean): void {
  const removed = withReclaimGuard(path, () => {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size !== expected.bytes || !dispatchHolderDead(path, isAlive)) return false;
    unlinkSync(path);
    return true;
  });
  if (!removed) throw new Error("dispatch_changed");
}

function settle(kind: string, items: PruneItem[], remove: (item: PruneItem) => void | boolean, failures: PruneFailure[], skipped: string[]): PruneItem[] {
  const removed: PruneItem[] = [];
  for (const item of items) {
    try {
      if (remove(item) === false) skipped.push(`${kind}_changed: ${item.path}`);
      else removed.push(item);
    } catch (error) {
      failures.push({ kind, target: item.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return removed;
}

export function pruneState(options: StatePruneOptions = {}): StatePruneReport {
  const now = options.now ?? Date.now();
  const isAlive = options.isAlive ?? isProcessAlive;
  const stateDir = assertPrunableStateDir(resolveStateDir());
  const skipped: string[] = [];
  const failures: PruneFailure[] = [];
  let runs = planRuns(stateDir, now, isAlive, options.keepNewestRuns ?? RUN_KEEP_NEWEST);
  const locks = planLocks(stateDir, now, isAlive, skipped);
  let { emptyLocks, deadDispatch } = locks;
  const { flock } = locks;
  let reviews: ExpiredReview[] = [];
  const apply = options.apply === true;
  try {
    reviews = expireStaleReviews({ apply, now });
  } catch (error) {
    failures.push({ kind: "reviews", target: "reviews.db", error: error instanceof Error ? error.message : String(error) });
  }
  if (apply) {
    runs = settle("runs", runs, (item) => { options.beforeRemove?.(item); return removeRun(item.path, now, isAlive); }, failures, skipped);
    if (flock) emptyLocks = settle("emptyLocks", emptyLocks, (item) => removeEmptyLock(flock, item.path), failures, skipped);
    deadDispatch = settle("deadDispatch", deadDispatch, (item) => removeDeadDispatch(item.path, item, isAlive), failures, skipped);
  }
  const items = runs.length + emptyLocks.length + deadDispatch.length + reviews.length;
  const bytes = [...runs, ...emptyLocks, ...deadDispatch].reduce((sum, item) => sum + item.bytes, 0);
  return { stateDir, apply, runs, emptyLocks, deadDispatch, reviews, totals: { items, bytes }, skipped, failures };
}

function stampPath(stateDir: string): string {
  return join(stateDir, "state-prune.json");
}

export function runDailyStatePrune(now = Date.now(), options: Pick<StatePruneOptions, "keepNewestRuns"> = {}): StatePruneReport | null {
  let stateDir: string;
  try {
    stateDir = assertPrunableStateDir(resolveStateDir());
  } catch (error) {
    if (error instanceof Error && error.message === "state_dir_not_herdr_jev") return null;
    throw error;
  }
  try {
    const last = JSON.parse(readFileSync(stampPath(stateDir), "utf8")) as { at?: unknown };
    if (typeof last.at === "number" && now - last.at < DAILY_PRUNE_INTERVAL_MS) return null;
  } catch {}
  const report = pruneState({ apply: true, now, ...options });
  writeFileSync(stampPath(stateDir), JSON.stringify({ at: now, removed: report.totals.items, failures: report.failures.length }), { mode: 0o600 });
  return report;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function describeStatePrune(report: StatePruneReport, preview = 5): string {
  const verb = report.apply ? "Removed" : "Would remove";
  const lines = [`State dir: ${report.stateDir}`, report.apply ? "Mode: apply" : "Mode: dry run (nothing changed; pass --apply to remove)"];
  const sections: Array<[string, string[]]> = [
    ["run directories", report.runs.map((item) => item.path)],
    ["empty lock files", report.emptyLocks.map((item) => item.path)],
    ["dead dispatch locks", report.deadDispatch.map((item) => item.path)],
    ["pending reviews expired to stale", report.reviews.map((review) => review.key)],
  ];
  for (const [label, paths] of sections) {
    lines.push(`${verb} ${paths.length} ${label}`);
    for (const path of paths.slice(0, preview)) lines.push(`  ${path}`);
    if (paths.length > preview) lines.push(`  ... and ${paths.length - preview} more`);
  }
  lines.push(`Total: ${report.totals.items} items, ${formatBytes(report.totals.bytes)}`);
  for (const note of report.skipped) lines.push(`Skipped: ${note}`);
  for (const failure of report.failures) lines.push(`Failed ${failure.kind} ${failure.target}: ${failure.error}`);
  return lines.join("\n");
}
