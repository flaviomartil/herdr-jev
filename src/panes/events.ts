import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir } from "../herdr/state-dir.js";
import { SAFE_SESSION } from "./cli-spec.js";

export type RunOutcome = "queued" | "running" | "done" | "failed" | "timeout" | "interrupted";
export type RunLiveStatus = "working" | "blocked" | "idle" | "error" | "retry";

export type RunEventType =
  | "queued"
  | "start"
  | "pane"
  | "session"
  | "continued"
  | "out"
  | "status"
  | "tool"
  | "receipt"
  | "usage"
  | "progress"
  | "verification"
  | "timeout"
  | "interrupted"
  | "detached"
  | "exit"
  | "wait"
  | "attempt"
  | "failover"
  | "failover-end";

export interface RunStartEvent {
  t: number;
  type: "start";
  cli?: string;
  sessionId?: string;
  model?: string;
  cwd?: string;
  paneId?: string;
  parent?: string;
  parentRunId?: string;
  pid?: number;
  depth?: number;
  [key: string]: unknown;
}

export interface RunStatusEvent {
  t: number;
  type: "status";
  status?: RunLiveStatus;
  state?: RunLiveStatus;
  reason?: string;
  message?: string;
  model?: string;
  sessionId?: string;
  subSessionId?: string;
  [key: string]: unknown;
}

export interface RunToolEvent {
  t: number;
  type: "tool";
  phase?: "start" | "done" | "error";
  status?: "start" | "done" | "error";
  tool?: string;
  summary?: string;
  command?: string;
  exitCode?: number;
  durationMs?: number;
  callId?: string;
  model?: string;
  sessionId?: string;
  subSessionId?: string;
  [key: string]: unknown;
}

export interface RunReceiptEvent {
  t: number;
  type: "receipt";
  kind?: "test" | "lint" | "build" | string;
  ok?: boolean;
  status?: "pass" | "fail" | string;
  tool?: string;
  summary?: string;
  exitCode?: number;
  [key: string]: unknown;
}

export interface RunUsageEvent {
  t: number;
  type: "usage";
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number;
  model?: string;
  [key: string]: unknown;
}

export interface RunProgressEvent {
  t: number;
  type: "progress";
  [key: string]: unknown;
}

export interface RunVerificationEvent {
  t: number;
  type: "verification";
  [key: string]: unknown;
}

export interface RunExitEvent {
  t: number;
  type: "exit";
  code?: number | null;
  reason?: string;
  outcome?: string;
  [key: string]: unknown;
}

export interface RunGenericEvent {
  t: number;
  type: "queued" | "pane" | "session" | "continued" | "out" | "timeout" | "interrupted" | "detached" | "wait" | "attempt" | "failover" | "failover-end";
  [key: string]: unknown;
}

export type RunEvent =
  | RunStartEvent
  | RunStatusEvent
  | RunToolEvent
  | RunReceiptEvent
  | RunUsageEvent
  | RunProgressEvent
  | RunVerificationEvent
  | RunExitEvent
  | RunGenericEvent;

export type NewRunEvent = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, "t"> & { t?: number } : never) : never;

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number | null;
}

export interface RunSummary {
  runId: string;
  state: RunOutcome;
  pid: number | null;
  pgid: number | null;
  exitCode: number | null;
  tail: string;
  result: string;
  detached: boolean;
  startedAt: number | null;
  endedAt: number | null;
  status: RunLiveStatus | null;
  cli: string | null;
  model: string | null;
  cwd: string | null;
  paneId: string | null;
  parent: string | null;
  parentRunId: string | null;
  depth: number | null;
  sessionId: string | null;
  resumable: boolean;
  continuedFrom: string | null;
  continuedBy: string | null;
  lastTool: string | null;
  lastToolSummary: string | null;
  toolCount: number;
  usage: RunUsage | null;
}

const LIVE_STATUSES = new Set<RunLiveStatus>(["working", "blocked", "idle", "error", "retry"]);

export function normalizeLiveStatus(value: unknown): RunLiveStatus | null {
  return typeof value === "string" && LIVE_STATUSES.has(value as RunLiveStatus) ? (value as RunLiveStatus) : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function finiteNonNeg(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

const RUN_ID = /^[A-Za-z0-9_.-]{1,64}$/;

export function safeRunId(id: string): string {
  if (!RUN_ID.test(id) || id === "." || id === "..") throw new Error(`invalid run id: ${id}`);
  return id;
}

export const stateRoot = (env: NodeJS.ProcessEnv = process.env): string => resolveStateDir(env);
export const runsDir = (env: NodeJS.ProcessEnv = process.env): string => join(stateRoot(env), "runs");
export const runDir = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(runsDir(env), safeRunId(id));
export const eventsFile = (id: string, env: NodeJS.ProcessEnv = process.env): string => join(runDir(id, env), "events.jsonl");

export function appendEvent(id: string, event: NewRunEvent, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(runDir(id, env), { recursive: true, mode: 0o700 });
  appendFileSync(eventsFile(id, env), `${JSON.stringify({ t: Date.now(), ...event })}\n`, { mode: 0o600 });
}

export function parseEvents(text: string): RunEvent[] {
  const out: RunEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && typeof parsed.type === "string") out.push(parsed);
    } catch {
      continue;
    }
  }
  return out;
}

export function readEvents(id: string, env: NodeJS.ProcessEnv = process.env): RunEvent[] {
  const file = eventsFile(id, env);
  return existsSync(file) ? parseEvents(readFileSync(file, "utf8")) : [];
}

function latestString(events: RunEvent[], key: string): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const value = nonEmptyString(events[i]![key]);
    if (value) return value;
  }
  return null;
}

function aggregateUsage(events: RunEvent[]): RunUsage | null {
  let hasUsage = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let costUsd = 0;
  let hasCost = false;
  for (const e of events) {
    if (e.type !== "usage") continue;
    const inp = finiteNonNeg(e.inputTokens);
    const out = finiteNonNeg(e.outputTokens);
    const cache = finiteNonNeg(e.cacheReadTokens);
    const cost = finiteNonNeg(e.costUsd);
    if (inp !== null) { inputTokens += inp; hasUsage = true; }
    if (out !== null) { outputTokens += out; hasUsage = true; }
    if (cache !== null) { cacheReadTokens += cache; hasUsage = true; }
    if (cost !== null) { costUsd += cost; hasCost = true; hasUsage = true; }
  }
  return hasUsage ? { inputTokens, outputTokens, cacheReadTokens, costUsd: hasCost ? costUsd : null } : null;
}

export function resolveEffectiveStatusEvent(
  events: readonly RunEvent[],
): { event: RunStatusEvent; status: RunLiveStatus } | null {
  let rootStatus: { event: RunStatusEvent; status: RunLiveStatus; index: number } | null = null;
  const childStatuses = new Map<string, { event: RunStatusEvent; status: RunLiveStatus; index: number }>();
  let lastChild: { event: RunStatusEvent; status: RunLiveStatus; index: number } | null = null;

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.type !== "status") continue;
    const status = normalizeLiveStatus(ev.status) ?? normalizeLiveStatus(ev.state);
    if (!status) continue;
    const subId = nonEmptyString(ev.subSessionId);
    const isChild = Boolean(subId && subId !== nonEmptyString(ev.sessionId));
    if (isChild && subId) {
      const rec = { event: ev, status, index: i };
      childStatuses.set(subId, rec);
      lastChild = rec;
    } else {
      rootStatus = { event: ev, status, index: i };
    }
  }

  // Child sub-session status events must never clear or overwrite an active root blocked status.
  if (rootStatus?.status === "blocked") {
    return { event: rootStatus.event, status: rootStatus.status };
  }

  // Surface an active child blocked status if root has not subsequently gone idle.
  let latestBlockedChild: { event: RunStatusEvent; status: RunLiveStatus; index: number } | null = null;
  for (const rec of childStatuses.values()) {
    if (rec.status === "blocked" && (!latestBlockedChild || rec.index > latestBlockedChild.index)) {
      latestBlockedChild = rec;
    }
  }
  if (latestBlockedChild && (!rootStatus || rootStatus.status !== "idle" || latestBlockedChild.index > rootStatus.index)) {
    return { event: latestBlockedChild.event, status: latestBlockedChild.status };
  }

  if (rootStatus) {
    return { event: rootStatus.event, status: rootStatus.status };
  }

  // Without root status events, ignore child idle so a finished sub-session doesn't mark a live root idle.
  if (lastChild && lastChild.status !== "idle") {
    return { event: lastChild.event, status: lastChild.status };
  }
  return null;
}

export function exitOutcome(exit: RunExitEvent): "done" | "failed" | "timeout" | "interrupted" {
  const outcome = exit.outcome ?? (exit.code === 0 ? "done" : "failed");
  if (outcome === "done" || outcome === "timeout" || outcome === "interrupted") return outcome;
  return "failed";
}

function sessionOf(events: RunEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]!;
    if (e.type !== "start" && e.type !== "session") continue;
    if (typeof e.sessionId === "string" && SAFE_SESSION.test(e.sessionId)) return e.sessionId;
    if (e.type === "start") break;
  }
  return null;
}

export function summarize(runId: string, events: RunEvent[]): RunSummary {
  const start = [...events].reverse().find((e) => e.type === "start");
  const exit = [...events].reverse().find((e) => e.type === "exit");
  const interrupted = events.find((e) => e.type === "interrupted");
  const timedOut = events.find((e) => e.type === "timeout");
  const hasActivity = events.some((e) => e.type === "status" || e.type === "tool");
  let state: RunOutcome = events.length === 0 || (!start && !exit && !hasActivity) ? "queued" : "running";
  if (exit) state = exitOutcome(exit);
  if (interrupted) state = "interrupted";
  else if (timedOut && exit && (exit.outcome == null || state === "failed")) state = "timeout";

  const lastLiveStatus = resolveEffectiveStatusEvent(events)?.status ?? null;
  let status: RunLiveStatus | null;
  if (state === "done") status = "idle";
  else if (state === "failed" || state === "timeout") status = "error";
  else if (state === "interrupted" || state === "queued") status = null;
  else status = lastLiveStatus ?? "working";

  const toolEvents = events.filter((e) => e.type === "tool");
  const lastToolEv = toolEvents[toolEvents.length - 1];
  const seenCallIds = new Set<string>();
  let anonStarts = 0;
  let anonFinishes = 0;
  for (const e of toolEvents) {
    const callId = nonEmptyString(e.callId);
    if (callId) {
      seenCallIds.add(callId);
    } else {
      const phase = nonEmptyString(e.phase) ?? nonEmptyString(e.status);
      if (phase === "start") anonStarts += 1;
      else anonFinishes += 1;
    }
  }
  const toolCount = seenCallIds.size + Math.max(anonStarts, anonFinishes);
  const lastTool = lastToolEv ? nonEmptyString(lastToolEv.tool) : null;
  const lastToolSummary = lastToolEv ? (nonEmptyString(lastToolEv.summary) ?? nonEmptyString(lastToolEv.command)) : null;

  const sessionId = sessionOf(events);
  const movedCli = events.some((e) => e.type === "failover" && typeof e.to === "string" && e.to !== "") || new Set(events.filter((e) => e.type === "start").map((e) => e.cli)).size > 1;
  const continuedBy = [...events].reverse().find((e) => e.type === "continued");
  const outs = events.filter((e) => e.type === "out").map((e) => String(e.line ?? ""));
  const tail = typeof exit?.tail === "string" ? exit.tail : outs.slice(-30).join("\n");
  return {
    runId,
    state,
    pid: typeof start?.pid === "number" ? start.pid : null,
    pgid: typeof start?.pgid === "number" ? start.pgid : null,
    exitCode: typeof exit?.code === "number" ? exit.code : null,
    tail,
    result: typeof exit?.result === "string" ? exit.result : "",
    detached: events.some((e) => e.type === "detached"),
    startedAt: start?.t ?? null,
    endedAt: exit?.t ?? interrupted?.t ?? null,
    status,
    cli: latestString(events, "cli"),
    model: latestString(events, "model"),
    cwd: latestString(events, "cwd"),
    paneId: latestString(events.filter((e) => e.type === "pane"), "paneId") ?? latestString(events, "paneId"),
    parent: latestString(events, "parent"),
    parentRunId: latestString(events, "parentRunId"),
    depth: typeof start?.depth === "number" ? start.depth : null,
    sessionId,
    resumable: !movedCli && (start?.resume === "always" || (start?.resume === "session" && sessionId !== null && (events.some((e) => (e.type === "out" && e.stderr !== true) || e.type === "session") || exit?.code === 0))),
    continuedFrom: latestString(events, "continuedFrom"),
    continuedBy: nonEmptyString(continuedBy?.by),
    lastTool,
    lastToolSummary,
    toolCount,
    usage: aggregateUsage(events),
  };
}

export const isFinished = (s: RunOutcome): boolean => s === "done" || s === "failed" || s === "timeout" || s === "interrupted";
