import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { resolveStateDir } from "../herdr/state-dir.js";

/**
 * Execution trace = per-span recording of model requests (status + elapsed
 * time), the terminal translation of cc-haha's "model request tracing".
 *
 * Spans are appended as JSONL to <stateDir>/trace/index.jsonl and can be
 * filtered / searched for stuck or failed calls. Pure stdlib so it works in
 * captured mode without ripgrep.
 */

export type TraceSpanStatus = "ok" | "error" | "timeout" | "blocked" | "pending";

export interface TraceSpan {
  id: string;
  tool: string;
  subagent?: string;
  role?: string;
  model?: string;
  client?: string;
  cwd?: string;
  startMs: number;
  endMs: number;
  ms: number;
  status: TraceSpanStatus;
  error?: string;
  exitCode?: number | null;
  payloadHash?: string;
}

function traceDir(stateDir?: string): string {
  const dir = join(resolveStateDir(), "trace");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function traceIndexPath(stateDir?: string): string {
  return join(traceDir(stateDir), "index.jsonl");
}

export function recordTraceSpan(span: TraceSpan, stateDir?: string): TraceSpan {
  const dir = traceDir(stateDir);
  const file = join(dir, "index.jsonl");
  writeFileSync(file, JSON.stringify(span) + "\n", { flag: "a", mode: 0o600 });
  return span;
}

function readAllSpans(stateDir?: string): TraceSpan[] {
  const file = traceIndexPath(stateDir);
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0);
    return lines.map((line) => JSON.parse(line) as TraceSpan).filter((span) => span && span.id);
  } catch {
    return [];
  }
}

export interface TraceFilter {
  tool?: string;
  status?: TraceSpanStatus | TraceSpanStatus[];
  subagent?: string;
  client?: string;
  minMs?: number;
  maxMs?: number;
  limit?: number;
}

export function filterTraceSpans(filter: TraceFilter = {}, stateDir?: string): TraceSpan[] {
  const statuses = filter.status ? (Array.isArray(filter.status) ? filter.status : [filter.status]) : null;
  const toolRe = filter.tool ? new RegExp(filter.tool, "i") : null;
  return readAllSpans(stateDir)
    .filter((span) => {
      if (toolRe && !toolRe.test(span.tool)) return false;
      if (statuses && !statuses.includes(span.status)) return false;
      if (filter.subagent && span.subagent !== filter.subagent) return false;
      if (filter.client && span.client !== filter.client) return false;
      if (typeof filter.minMs === "number" && span.ms < filter.minMs) return false;
      if (typeof filter.maxMs === "number" && span.ms > filter.maxMs) return false;
      return true;
    })
    .sort((a, b) => b.startMs - a.startMs)
    .slice(0, typeof filter.limit === "number" ? filter.limit : 100);
}

/** Spans that never finished or finished with a non-zero status / slow timing. */
export interface TraceStuckFinding {
  span: TraceSpan;
  reason: "error" | "timeout" | "blocked" | "slow";
}

export function findStuckSpans(
  opts: { slowMs?: number; statuses?: TraceSpanStatus[] } = {},
  stateDir?: string,
): TraceStuckFinding[] {
  const slowMs = opts.slowMs ?? 30_000;
  const statuses = opts.statuses ?? ["error", "timeout", "blocked", "pending"];
  const findings: TraceStuckFinding[] = [];
  for (const span of readAllSpans(stateDir)) {
    if (statuses.includes(span.status)) {
      findings.push({ span, reason: span.status as TraceStuckFinding["reason"] });
    } else if (span.ms >= slowMs) {
      findings.push({ span, reason: "slow" });
    }
  }
  return findings.sort((a, b) => b.span.ms - a.span.ms);
}

export function formatTraceEntry(span: TraceSpan, now = Date.now()): string {
  const age = traceAge(span.endMs, now);
  const state = `${age} · ${span.status} · ${span.ms}ms`;
  const scope = [span.tool, span.subagent, span.model].filter(Boolean).join(" / ");
  const detail = span.error ? ` · error: ${span.error}` : span.exitCode !== undefined ? ` · exit: ${span.exitCode}` : "";
  return `${span.id}  ${scope}  ${state}${detail}`;
}

export function formatTrace(spans: TraceSpan[], now = Date.now()): string {
  if (!spans.length) return "No recorded spans.";
  const header = `Trace: ${spans.length} span(s)`;
  const rows = spans.map((span) => formatTraceEntry(span, now));
  return [header, "", ...rows].join("\n");
}

function traceAge(timestampMs: number, now = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "no-time";
  const seconds = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function createToolSpan(params: {
  tool: string;
  subagent?: string;
  role?: string;
  model?: string;
  client?: string;
  cwd?: string;
  startMs?: number;
  payload?: string;
}): TraceSpan {
  const now = params.startMs ?? Date.now();
  const span: TraceSpan = {
    id: createHash("sha256").update(`${params.tool}:${params.subagent ?? ""}:${now}`).digest("hex").slice(0, 12),
    tool: params.tool,
    subagent: params.subagent,
    role: params.role,
    model: params.model,
    client: params.client,
    cwd: params.cwd,
    startMs: now,
    endMs: now,
    ms: 0,
    status: "pending",
    payloadHash: params.payload ? createHash("sha256").update(params.payload).digest("hex").slice(0, 16) : undefined,
  };
  return span;
}

export function finishToolSpan(span: TraceSpan, updates: Partial<Pick<TraceSpan, "status" | "ms" | "error" | "exitCode">>): TraceSpan {
  const endMs = Date.now();
  span.endMs = endMs;
  // Make the finished snapshot sort ahead of the pending record for the same id,
  // even when Date.now() returns the same millisecond.
  span.startMs = Math.max(endMs, span.startMs + 1);
  span.ms = Math.max(span.ms, endMs - span.startMs);
  span.status = updates.status ?? span.status;
  if (updates.error !== undefined) span.error = updates.error;
  if (updates.exitCode !== undefined) span.exitCode = updates.exitCode;
  return span;
}
