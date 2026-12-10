import { basename } from "node:path";
import type { HudEvidenceEntry, HudRunEntry } from "./state.js";

/**
 * Pure helpers for the HUD Agents tab: a per-run progress "ladder" and
 * project grouping.
 *
 * Design ideas (not code) borrowed from Pilot's terminal dashboard
 * (https://github.com/qf-studio/pilot, BSL 1.1): a fixed-length pipeline ladder
 * measured as `reached/total`, and a task list grouped by project with
 * running-first ordering and capped rows. Everything here is an independent
 * implementation over herdr-jev's own run/receipt data.
 */

/** started -> working (tools used) -> verified (passing test/lint/build receipt) -> done. */
export const LADDER_TOTAL = 4;
export const LADDER_LABELS = ["started", "working", "verified", "done"] as const;

export interface RunLadder {
  reached: number;
  total: number;
  label: string;
  failed: boolean;
  /** True when the run ended without reaching a rung beyond "started" (dim meter). */
  muted: boolean;
}

const FAILED_STATES = new Set(["failed", "timeout", "interrupted"]);

export function runLadder(run: HudRunEntry, evidence: readonly HudEvidenceEntry[]): RunLadder {
  // Only the latest receipt of each kind counts, so a later failing test overrides an earlier pass
  // (and a later pass clears an earlier failure). On equal timestamps the later entry wins.
  const latestByKind = new Map<string, HudEvidenceEntry>();
  for (const e of evidence) {
    if (e.runId !== run.runId || e.kind === "run") continue;
    const prev = latestByKind.get(e.kind);
    if (!prev || e.timestamp >= prev.timestamp) latestByKind.set(e.kind, e);
  }
  const latest = [...latestByKind.values()];
  const verified = latest.length > 0 && latest.every((e) => e.status === "pass");
  const failedReceipt = latest.some((e) => e.status === "fail");
  const done = run.state === "done";
  const failed = FAILED_STATES.has(run.state) || failedReceipt;

  let reached = 1;
  if (run.toolCount > 0 || verified || done) reached = 2;
  if (verified || done) reached = 3;
  if (done) reached = 4;

  return {
    reached,
    total: LADDER_TOTAL,
    label: LADDER_LABELS[reached - 1]!,
    failed,
    muted: !failed && reached === 1 && run.state !== "running",
  };
}

/** `▰▰▱▱` filled/empty cells. Width is always `total`. */
export function ladderCells(reached: number, total = LADDER_TOTAL): string {
  const r = Math.max(0, Math.min(total, reached));
  return "▰".repeat(r) + "▱".repeat(total - r);
}

/** Lower rank sorts first: running, then waiting/blocked/idle, then finished. */
export function runRank(state: string): number {
  if (state === "running") return 0;
  if (state === "blocked" || state === "waiting" || state === "idle") return 1;
  return 2;
}

export function runProjectName(run: HudRunEntry): string {
  return run.cwd ? basename(run.cwd) || run.cwd : "(no project)";
}

export interface RunGroup {
  key: string;
  name: string;
  runs: HudRunEntry[];
  /** Runs in the group before capping. */
  total: number;
  running: number;
  failed: number;
  done: number;
  lastEventAt: number;
}

export interface GroupRunsOptions {
  maxGroups?: number;
  maxRunsPerGroup?: number;
}

export interface GroupedRuns {
  groups: RunGroup[];
  hiddenGroups: number;
  hiddenRuns: number;
}

/**
 * Group runs by working directory. Groups with live work come first, then by
 * recency; inside a group runs are ordered by rank then recency. Caps keep the
 * panel a predictable height; overflow is reported rather than silently dropped.
 */
export function groupRuns(runs: readonly HudRunEntry[], options: GroupRunsOptions = {}): GroupedRuns {
  const maxGroups = Math.max(1, options.maxGroups ?? 4);
  const maxRuns = Math.max(1, options.maxRunsPerGroup ?? 4);
  const byKey = new Map<string, RunGroup>();
  for (const run of runs) {
    const key = run.cwd ?? "";
    let g = byKey.get(key);
    if (!g) {
      g = { key, name: runProjectName(run), runs: [], total: 0, running: 0, failed: 0, done: 0, lastEventAt: 0 };
      byKey.set(key, g);
    }
    g.runs.push(run);
    g.total += 1;
    if (run.state === "running") g.running += 1;
    else if (FAILED_STATES.has(run.state)) g.failed += 1;
    else if (run.state === "done") g.done += 1;
    g.lastEventAt = Math.max(g.lastEventAt, run.lastEventAt ?? 0);
  }

  const all = [...byKey.values()].sort((a, b) =>
    (b.running > 0 ? 1 : 0) - (a.running > 0 ? 1 : 0) || b.lastEventAt - a.lastEventAt || a.name.localeCompare(b.name));

  let hiddenRuns = 0;
  const groups = all.slice(0, maxGroups).map((g) => {
    const ordered = [...g.runs].sort((a, b) =>
      runRank(a.state) - runRank(b.state) || (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0));
    hiddenRuns += Math.max(0, ordered.length - maxRuns);
    return { ...g, runs: ordered.slice(0, maxRuns) };
  });
  for (const g of all.slice(maxGroups)) hiddenRuns += g.runs.length;
  return { groups, hiddenGroups: Math.max(0, all.length - maxGroups), hiddenRuns };
}
