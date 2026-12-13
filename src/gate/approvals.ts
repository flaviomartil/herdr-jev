import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { resolveStateDir } from "../herdr/state-dir.js";

/**
 * Recoverable approvals = the terminal translation of cc-haha's five-tier
 * permission mode + desktop approval. The key idea: a decision is *persisted*
 * once, and every retry reads it back instead of asking again. This makes an
 * approval survive a terminal crash / captured-mode IO loss.
 */

export type ApprovalDecision = "approve" | "reject" | "skip" | "edit" | "unknown" | "not_attempted";

export interface ApprovalPlan {
  id: string;
  tool: string;
  model?: string;
  cwd?: string;
  prompt?: string;
  summary: string;
  danger?: "low" | "medium" | "high";
}

export interface ApprovalRecord {
  id: string;
  plan: ApprovalPlan;
  decision?: ApprovalDecision;
  decisionBy?: string;
  decisionAt: number;
  createdAt: number;
  attempts: number;
  recoverable: boolean;
}

function approvalsDir(stateDir?: string): string {
  const dir = join(resolveStateDir(), "approvals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function approvalPath(id: string, stateDir?: string): string {
  const safe = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(approvalsDir(stateDir), `${safe}.json`);
}

export function createApproval(plan: ApprovalPlan, stateDir?: string): ApprovalRecord {
  const path = approvalPath(plan.id, stateDir);
  const record: ApprovalRecord = {
    id: plan.id,
    plan,
    decision: undefined,
    decisionAt: 0,
    createdAt: Date.now(),
    attempts: 0,
    recoverable: true,
  };
  writeFileSync(path, JSON.stringify(record, null, 2), { mode: 0o600 });
  return record;
}

function readRecord(path: string): ApprovalRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ApprovalRecord;
    return parsed && parsed.id ? parsed : null;
  } catch {
    return null;
  }
}

export function loadApproval(id: string, stateDir?: string): ApprovalRecord | null {
  return readRecord(approvalPath(id, stateDir));
}

/**
 * Re-reads the persisted decision WITHOUT asking again. Returns the stored
 * decision, or null when the approval is new / undecided (caller must ask).
 */
export function recoverApproval(id: string, stateDir?: string): ApprovalRecord | null {
  const record = loadApproval(id, stateDir);
  if (!record || !record.decision || record.decision === "unknown") return null;
  return record;
}

/** Records a decision and marks the approval recovered (never re-asked). */
export function recordApprovalDecision(
  id: string,
  decision: ApprovalDecision,
  by: string = "user",
  stateDir?: string,
): ApprovalRecord {
  const path = approvalPath(id, stateDir);
  const record = readRecord(path) ?? {
    id,
    plan: { id, summary: id } as ApprovalPlan,
    decisionAt: 0,
    createdAt: Date.now(),
    attempts: 0,
    recoverable: true,
  } as ApprovalRecord;
  record.decision = decision;
  record.decisionBy = by;
  record.decisionAt = Date.now();
  record.attempts += 1;
  writeFileSync(path, JSON.stringify(record, null, 2), { mode: 0o600 });
  return record;
}

export function listApprovals(stateDir?: string): ApprovalRecord[] {
  const dir = approvalsDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => readRecord(join(dir, file)))
    .filter((record): record is ApprovalRecord => record !== null)
    .sort((a, b) => b.decisionAt - a.decisionAt || b.createdAt - a.createdAt);
}

export function formatApproval(record: ApprovalRecord): string {
  const summary = record.plan.summary.replace(/\s+/g, " ").slice(0, 72);
  const decision = record.decision === "unknown" || !record.decision ? "pending" : record.decision;
  const meta = record.decisionBy ? ` · by ${record.decisionBy}` : "";
  return `${record.id}  [${decision}${meta}]  ${record.plan.tool}  ·  ${summary}`;
}

export function formatApprovals(records: ApprovalRecord[]): string {
  if (!records.length) return "No approvals.";
  const header = `Approvals: ${records.length}`;
  return [header, "", ...records.map(formatApproval)].join("\n");
}

/** Atomic swap used by the mobile/HTTP layer when a decision arrives late. */
export function upsertApproval(record: ApprovalRecord, stateDir?: string): string {
  const path = approvalPath(record.id, stateDir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

export function clearApproval(id: string, stateDir?: string): boolean {
  const path = approvalPath(id, stateDir);
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function makeApprovalId(parts: Record<string, string | number>): string {
  const payload = Object.entries(parts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("|");
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}
