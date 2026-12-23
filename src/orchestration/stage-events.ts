import { existsSync, statSync } from "node:fs";
import type { ExecutionBackend } from "../harness/backend/types.js";
import { appendEvent, eventsFile, readEvents, safeRunId, type NewRunEvent } from "../panes/events.js";

interface TrackedRun {
  id: string;
  cwd: string;
  stages?: Array<Record<string, any>>;
}

export const STAGE_HEARTBEAT_MS = 60_000;

const heartbeats = new Map<string, ReturnType<typeof setInterval>>();

export function stageEventId(runId: string, role: string): string {
  return safeRunId(`${runId}-${role}`);
}

function siblingParent(runId: string, role: string): string | undefined {
  for (const other of ["implementer", "reviewer"]) {
    if (other === role) continue;
    try {
      const parent = readEvents(stageEventId(runId, other)).find((event) => event.type === "start")?.parent;
      if (typeof parent === "string" && parent) return parent;
    } catch {}
  }
  return undefined;
}

function emit(id: string, event: NewRunEvent): void {
  try { appendEvent(id, event); } catch {}
}

function startHeartbeat(id: string, common: Record<string, any>, heartbeatMs: number): void {
  if (heartbeats.has(id)) return;
  const timer = setInterval(() => emit(id, { type: "status", status: "working", ...common }), heartbeatMs);
  timer.unref?.();
  heartbeats.set(id, timer);
}

function stopHeartbeat(id: string): void {
  const timer = heartbeats.get(id);
  if (!timer) return;
  clearInterval(timer);
  heartbeats.delete(id);
}

export function stopStageHeartbeats(runId: string): void {
  for (const role of ["implementer", "reviewer"]) stopHeartbeat(stageEventId(runId, role));
}

export function refreshStageHeartbeats(run: TrackedRun, heartbeatMs: number = STAGE_HEARTBEAT_MS): void {
  for (const stage of run.stages ?? []) {
    if (stage.state !== "working" && stage.state !== "claimed") continue;
    const id = stageEventId(run.id, stage.role);
    try {
      if (Date.now() - statSync(eventsFile(id)).mtimeMs < heartbeatMs) continue;
    } catch { continue; }
    emit(id, { type: "status", status: "working", role: stage.role, stage: stage.role, runId: run.id, ...(stage.effort ? { effort: stage.effort } : {}) });
  }
}

function settledState(request: Record<string, any>, result: Record<string, any> | undefined): string {
  if (typeof result?.state === "string") return result.state;
  return request.state === "done" ? "reported" : String(request.state);
}

function announce(run: TrackedRun, parent: string | undefined, action: string, request: Record<string, any>, result: Record<string, any> | undefined, heartbeatMs: number): void {
  const role = request?.stage;
  if (role !== "implementer" && role !== "reviewer") return;
  const entry = run.stages?.find((stage) => stage.role === role) ?? {};
  const id = stageEventId(run.id, role);
  const pane = typeof result?.pane === "string" ? result.pane : typeof request.pane === "string" ? request.pane : undefined;
  const common = { role, stage: role, runId: run.id, ...(entry.effort ? { effort: entry.effort } : {}) };
  if (action === "settle-fenced") {
    stopHeartbeat(id);
    emit(id, { type: "status", status: "error", reason: "deadline", ...common });
    return;
  }
  if (action === "claim" || action === "observe") {
    if (!existsSync(eventsFile(id))) {
      const owner = parent ?? siblingParent(run.id, role);
      emit(id, { type: "start", cli: entry.client, model: entry.model, cwd: run.cwd, ...(owner ? { parent: owner } : {}), ...(pane ? { paneId: pane } : {}), ...common });
    }
    emit(id, { type: "status", status: "working", ...(pane ? { paneId: pane } : {}), ...common });
    startHeartbeat(id, common, heartbeatMs);
    return;
  }
  if (action === "ack") {
    emit(id, { type: "status", status: "working", ...(pane ? { paneId: pane } : {}), ...common });
    startHeartbeat(id, common, heartbeatMs);
    return;
  }
  if (action === "verify") {
    stopHeartbeat(id);
    emit(id, { type: "exit", code: 0, outcome: "done", ...common });
    return;
  }
  if (action !== "settle") return;
  stopHeartbeat(id);
  const state = settledState(request, result);
  const reason = typeof result?.blockedReason === "string" ? result.blockedReason : typeof request.blockedReason === "string" ? request.blockedReason : typeof request.errorReason === "string" ? request.errorReason : state;
  if (state === "failed") emit(id, { type: "exit", code: 1, outcome: "failed", reason, ...common });
  else if (state === "blocked") emit(id, { type: "status", status: "blocked", reason, ...common });
  else if (state === "unknown") emit(id, { type: "status", status: "error", reason, ...common });
  else if (state === "reported") emit(id, { type: "status", status: "idle", reason: "reported", ...common });
}

export function withStageEvents(backend: ExecutionBackend, run: TrackedRun, parent: string | undefined, heartbeatMs: number = STAGE_HEARTBEAT_MS): ExecutionBackend {
  return {
    ...backend,
    run: (action, request) => {
      const { errorReason, ...forwarded } = request ?? {};
      let result;
      try {
        result = backend.run(action, forwarded);
      } catch (error) {
        if (action === "settle" && (error as Error)?.message?.includes("external_receipt_fenced")) announce(run, parent, "settle-fenced", request, undefined, heartbeatMs);
        throw error;
      }
      announce(run, parent, action, request, result, heartbeatMs);
      return result;
    },
  };
}
