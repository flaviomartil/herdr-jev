import { linkSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { resolveStateDir } from "../herdr/state-dir.js";

export type ApprovalDecision = "approve" | "reject" | "skip" | "edit";
export interface ApprovalPlan {
  id: string;
  sessionId: string;
  operationId: string;
  tool: string;
  model?: string;
  cwd?: string;
  prompt?: string;
  summary: string;
  danger?: "low" | "medium" | "high";
}
export interface ApprovalBinding { sessionId: string; operationId: string }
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
export class ApprovalError extends Error {
  constructor(public readonly code: "invalid" | "not_found" | "conflict") { super(`approval_${code}`); }
}
function approvalsDir(stateDir?: string): string {
  return join(stateDir ?? resolveStateDir(), "approvals");
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function validString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 65536;
}
function canonicalPlan(plan: ApprovalPlan): string {
  if (!plan || !validString(plan.id) || !validString(plan.sessionId) || !validString(plan.operationId)
    || !validString(plan.tool) || !validString(plan.summary)
    || [plan.model, plan.cwd, plan.prompt].some((v) => v !== undefined && (typeof v !== "string" || v.length > 65536))
    || (plan.danger !== undefined && !["low", "medium", "high"].includes(plan.danger))) throw new ApprovalError("invalid");
  const keys = Object.keys(plan).filter((key) => plan[key as keyof ApprovalPlan] !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (keys.some((key) => !["id", "sessionId", "operationId", "tool", "model", "cwd", "prompt", "summary", "danger"].includes(key))) throw new ApprovalError("invalid");
  return JSON.stringify(keys.map((key) => [key, plan[key as keyof ApprovalPlan]]));
}
export function approvalPath(id: string, stateDir?: string): string {
  if (!validString(id)) throw new ApprovalError("invalid");
  return join(approvalsDir(stateDir), `${digest(id)}.json`);
}
function publish(path: string, value: unknown): boolean {
  const tmp = `${path}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    try { linkSync(tmp, path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally { rmSync(tmp, { force: true }); }
}
function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ApprovalError("conflict");
  }
}
export function createApproval(plan: ApprovalPlan, stateDir?: string): ApprovalRecord {
  const canonical = canonicalPlan(plan);
  mkdirSync(approvalsDir(stateDir), { recursive: true, mode: 0o700 });
  const path = approvalPath(plan.id, stateDir);
  const record: ApprovalRecord = { id: plan.id, plan, decisionAt: 0, createdAt: Date.now(), attempts: 0, recoverable: true };
  publish(path, record);
  const stored = loadApproval(plan.id, stateDir);
  if (!stored || canonicalPlan(stored.plan) !== canonical) throw new ApprovalError("conflict");
  return stored;
}
export function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return value === "approve" || value === "reject" || value === "skip" || value === "edit";
}
export function loadApproval(id: string, stateDir?: string): ApprovalRecord | null {
  const path = approvalPath(id, stateDir);
  const record = readJson(path) as ApprovalRecord | null;
  if (!record) return null;
  if (record.id !== id || record.plan?.id !== id || record.decision !== undefined) throw new ApprovalError("conflict");
  const planHash = digest(canonicalPlan(record.plan));
  const result = readJson(`${path}.decision`) as { id: string; planHash: string; decision: ApprovalDecision; by: string; at: number } | null;
  if (!result) return record;
  if (result.id !== id || result.planHash !== planHash || !isApprovalDecision(result.decision) || !validString(result.by) || !Number.isFinite(result.at)) throw new ApprovalError("conflict");
  return { ...record, decision: result.decision, decisionBy: result.by, decisionAt: result.at, attempts: 1 };
}
export function recoverApproval(plan: ApprovalPlan, stateDir?: string): ApprovalRecord | null {
  const canonical = canonicalPlan(plan);
  const record = loadApproval(plan.id, stateDir);
  if (!record) return null;
  if (canonicalPlan(record.plan) !== canonical) throw new ApprovalError("conflict");
  return record.decision ? record : null;
}
export function recordApprovalDecision(id: string, decision: ApprovalDecision, binding: ApprovalBinding, by = "user", stateDir?: string): ApprovalRecord {
  if (!isApprovalDecision(decision) || !validString(by) || !validString(binding?.sessionId) || !validString(binding?.operationId)) throw new ApprovalError("invalid");
  const record = loadApproval(id, stateDir);
  if (!record) throw new ApprovalError("not_found");
  if (record.plan.sessionId !== binding.sessionId || record.plan.operationId !== binding.operationId) throw new ApprovalError("conflict");
  const path = approvalPath(id, stateDir);
  publish(`${path}.decision`, { id, planHash: digest(canonicalPlan(record.plan)), decision, by, at: Date.now() });
  const decided = loadApproval(id, stateDir);
  if (!decided || decided.decision !== decision) throw new ApprovalError("conflict");
  return decided;
}
export function listApprovals(stateDir?: string): ApprovalRecord[] {
  const dir = approvalsDir(stateDir);
  let files: string[];
  try { files = readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return files.filter((file) => /^[a-f0-9]{64}\.json$/.test(file)).map((file) => {
    const record = readJson(join(dir, file)) as ApprovalRecord | null;
    if (!record || typeof record.id !== "string" || `${digest(record.id)}.json` !== file) throw new ApprovalError("conflict");
    return loadApproval(record.id, stateDir)!;
  }).sort((a, b) => b.decisionAt - a.decisionAt || b.createdAt - a.createdAt);
}
export function formatApproval(record: ApprovalRecord): string {
  const clean = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ");
  const summary = clean(record.plan.summary).slice(0, 72);
  const meta = record.decisionBy ? ` · by ${clean(record.decisionBy)}` : "";
  return `${clean(record.id)}  [${record.decision ?? "pending"}${meta}]  ${clean(record.plan.tool)}  ·  ${summary}`;
}
export function formatApprovals(records: ApprovalRecord[]): string {
  if (!records.length) return "No approvals.";
  return [`Approvals: ${records.length}`, "", ...records.map(formatApproval)].join("\n");
}
export function makeApprovalId(parts: Record<string, string | number>): string {
  return digest(JSON.stringify(Object.entries(parts).sort(([a], [b]) => a.localeCompare(b)))).slice(0, 32);
}
