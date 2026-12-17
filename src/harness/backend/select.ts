import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { explicitDelegationSelection } from "../../delegation/presets.js";
import { resolveStateDir } from "../../herdr/state-dir.js";
import { harnessDelegationInactive, isHarnessAvailable, noteDelegationInactive } from "../binary.js";
import { aiHarnessBackend } from "./ai-harness.js";
import { localBackend } from "./local/index.js";
import { modDispatchId } from "./local/mod.js";
import { hasLocalRun, hasLocalReview, reviewKey } from "./local/store.js";
import type { BackendId, ExecutionBackend, PlannedStage } from "./types.js";

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MARKER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function backendById(id: BackendId): ExecutionBackend {
  return id === "local" ? localBackend : aiHarnessBackend;
}

export function selectExecutionBackend(): ExecutionBackend {
  if (explicitDelegationSelection()) return localBackend;
  return isHarnessAvailable() && !harnessDelegationInactive() ? aiHarnessBackend : localBackend;
}

function harnessHoldsRun(id: string | undefined): boolean {
  if (id === undefined || !RUN_ID.test(id)) return false;
  try { return JSON.parse(readFileSync(markerPath(id), "utf8"))?.backend === "ai-harness"; } catch { return false; }
}

function withLocalFallback<T>(backend: ExecutionBackend, action: (backend: ExecutionBackend) => T, dispatchId?: string): { backend: ExecutionBackend; value: T } {
  try {
    return { backend, value: action(backend) };
  } catch (error) {
    if (backend.id !== "ai-harness" || !noteDelegationInactive(error) || harnessHoldsRun(dispatchId)) throw error;
    return { backend: localBackend, value: action(localBackend) };
  }
}

function modMarker(id: string): ExecutionBackend | undefined {
  return RUN_ID.test(id) ? recordedBackend(join(resolveStateDir(), "mod-backends", `${id}.json`)) : undefined;
}

export function createExecutionRun(request: Record<string, unknown>, planned: PlannedStage[]): { backend: ExecutionBackend; run: any } {
  const fixed = typeof request.dispatchId === "string" ? modMarker(request.dispatchId) : undefined;
  const { backend, value } = withLocalFallback(fixed ?? selectExecutionBackend(), (target) => target.create(request, planned),
    typeof request.dispatchId === "string" ? request.dispatchId : undefined);
  return { backend, run: value };
}

function dispatchIdOf(request: Record<string, unknown>): string | undefined {
  try { return modDispatchId(String(request.session), String(request.turn)); } catch { return undefined; }
}

export function recordModDelegation(request: Record<string, unknown>): any {
  const { stages: _stages, ...external } = request;
  const id = dispatchIdOf(request);
  const fixed = id === undefined ? undefined : modMarker(id);
  const { backend, value } = withLocalFallback(fixed ?? selectExecutionBackend(), (target) => target.modDelegation(target.id === "local" ? request : external), id);
  if (typeof value?.id === "string" && RUN_ID.test(value.id)) {
    if (fixed?.id === "ai-harness" && backend.id === "local") replaceMarker("mod-backends", `${value.id}.json`, backend.id);
    else recordFirst("mod-backends", `${value.id}.json`, backend.id);
  }
  return value;
}

function markerPath(id: string): string {
  return join(resolveStateDir(), "run-backends", `${id}.json`);
}

function replaceMarker(directory: string, name: string, backend: BackendId): void {
  const path = join(resolveStateDir(), directory, name);
  mkdirSync(join(resolveStateDir(), directory), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temporary, JSON.stringify({ backend }), { mode: 0o600 });
  renameSync(temporary, path);
}

export function recordRunBackend(id: string, backend: BackendId): void {
  if (!RUN_ID.test(id)) throw new Error("invalid_run_id");
  replaceMarker("run-backends", `${id}.json`, backend);
}

export function backendForRun(id: string, unrecorded: ExecutionBackend = aiHarnessBackend): ExecutionBackend {
  if (RUN_ID.test(id) && existsSync(markerPath(id))) {
    try {
      const recorded = JSON.parse(readFileSync(markerPath(id), "utf8"))?.backend;
      if (recorded === "ai-harness" || recorded === "local") return backendById(recorded);
    } catch {}
  }
  return RUN_ID.test(id) && hasLocalRun(id) ? localBackend : unrecorded;
}

function recordedBackend(path: string): ExecutionBackend | undefined {
  try {
    const recorded = JSON.parse(readFileSync(path, "utf8"))?.backend;
    if (recorded === "ai-harness" || recorded === "local") {
      try { utimesSync(path, new Date(), new Date()); } catch {}
      return backendById(recorded);
    }
  } catch {}
  return undefined;
}

function recordFirst(directory: string, name: string, backend: BackendId): void {
  const path = join(resolveStateDir(), directory, name);
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    mkdirSync(join(resolveStateDir(), directory), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify({ backend }), { mode: 0o600 });
    linkSync(temporary, path);
  } catch {} finally {
    try { unlinkSync(temporary); } catch {}
  }
  try {
    const cutoff = Date.now() - MARKER_TTL_MS;
    const directoryPath = join(resolveStateDir(), directory);
    for (const entry of readdirSync(directoryPath)) {
      if (entry === name) continue;
      try {
        const entryPath = join(directoryPath, entry);
        const stat = statSync(entryPath);
        if (stat.isFile() && stat.mtimeMs < cutoff) unlinkSync(entryPath);
      } catch {}
    }
  } catch {}
}

export function backendForReview(session: string, cwd: string, client: string): ExecutionBackend {
  if (RUN_ID.test(session) && (existsSync(markerPath(session)) || hasLocalRun(session))) return backendForRun(session);
  const name = `${reviewKey({ client, session, cwd })}.json`;
  const recorded = recordedBackend(join(resolveStateDir(), "review-backends", name));
  if (recorded) return recorded;
  const backend = hasLocalReview({ client, session, cwd }) ? localBackend : selectExecutionBackend();
  recordFirst("review-backends", name, backend.id);
  return backend;
}

export function backendForObservation(session: string, turn: string): ExecutionBackend {
  const recorded = modMarker(modDispatchId(session, turn));
  if (recorded) return recorded;
  return localBackend.modDelegation({ session, turn }, "status") ? localBackend : selectExecutionBackend();
}
