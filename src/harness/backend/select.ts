import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { explicitDelegationSelection } from "../../delegation/presets.js";
import { resolveStateDir } from "../../herdr/state-dir.js";
import { harnessDelegationInactive, isHarnessAvailable, noteDelegationInactive } from "../binary.js";
import { aiHarnessBackend } from "./ai-harness.js";
import { localBackend } from "./local/index.js";
import { hasLocalRun, hasLocalReview } from "./local/store.js";
import type { BackendId, ExecutionBackend, PlannedStage } from "./types.js";

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

function backendById(id: BackendId): ExecutionBackend {
  return id === "local" ? localBackend : aiHarnessBackend;
}

export function selectExecutionBackend(): ExecutionBackend {
  if (explicitDelegationSelection()) return localBackend;
  return isHarnessAvailable() && !harnessDelegationInactive() ? aiHarnessBackend : localBackend;
}

function withLocalFallback<T>(backend: ExecutionBackend, action: (backend: ExecutionBackend) => T): { backend: ExecutionBackend; value: T } {
  try {
    return { backend, value: action(backend) };
  } catch (error) {
    if (backend.id !== "ai-harness" || !noteDelegationInactive(error)) throw error;
    return { backend: localBackend, value: action(localBackend) };
  }
}

export function createExecutionRun(request: Record<string, unknown>, planned: PlannedStage[]): { backend: ExecutionBackend; run: any } {
  const { backend, value } = withLocalFallback(selectExecutionBackend(), (target) => target.create(request, planned));
  return { backend, run: value };
}

export function recordModDelegation(request: Record<string, unknown>): any {
  return withLocalFallback(selectExecutionBackend(), (target) => target.modDelegation(request)).value;
}

function markerPath(id: string): string {
  return join(resolveStateDir(), "run-backends", `${id}.json`);
}

export function recordRunBackend(id: string, backend: BackendId): void {
  if (!RUN_ID.test(id)) throw new Error("invalid_run_id");
  const path = markerPath(id);
  mkdirSync(join(resolveStateDir(), "run-backends"), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temporary, JSON.stringify({ backend }), { mode: 0o600 });
  renameSync(temporary, path);
}

export function backendForRun(id: string): ExecutionBackend {
  if (RUN_ID.test(id) && existsSync(markerPath(id))) {
    try {
      const recorded = JSON.parse(readFileSync(markerPath(id), "utf8"))?.backend;
      if (recorded === "ai-harness" || recorded === "local") return backendById(recorded);
    } catch {}
  }
  return RUN_ID.test(id) && hasLocalRun(id) ? localBackend : aiHarnessBackend;
}

export function backendForReview(session: string, cwd: string, client: string): ExecutionBackend {
  if (RUN_ID.test(session) && (existsSync(markerPath(session)) || hasLocalRun(session))) return backendForRun(session);
  return hasLocalReview({ client, session, cwd }) ? localBackend : selectExecutionBackend();
}

export function backendForObservation(session: string, turn: string): ExecutionBackend {
  return localBackend.modDelegation({ session, turn }, "status") ? localBackend : selectExecutionBackend();
}
