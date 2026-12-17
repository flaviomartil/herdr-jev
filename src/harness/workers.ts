import { aiHarnessBackend } from "./backend/ai-harness.js";
import { localBackend } from "./backend/local/index.js";
import { backendForRun, recordRunBackend, selectExecutionBackend } from "./backend/select.js";
import type { HarnessWorkerRun, ListRunsRequest, WorkerCreateRequest, WorkerSettleRequest } from "./backend/types.js";
import { harnessDelegationInactive } from "./binary.js";
import type { ProbeOptions } from "./process-scope.js";

export type { HarnessWorkerRun } from "./backend/types.js";

export function createWorkerRun(request: WorkerCreateRequest): HarnessWorkerRun | null {
  let backend = selectExecutionBackend();
  let run = backend.createWorker(request);
  if (!run && backend.id === "ai-harness" && harnessDelegationInactive()) {
    backend = localBackend;
    run = backend.createWorker(request);
  }
  if (run) {
    try { recordRunBackend(run.id, backend.id); } catch {}
  }
  return run;
}

export function settleWorkerRun(request: WorkerSettleRequest): HarnessWorkerRun | null {
  return backendForRun(request.id).settleWorker(request);
}

function mergeRuns(remote: HarnessWorkerRun[] | null, local: HarnessWorkerRun[] | null, limit: number): HarnessWorkerRun[] | null {
  if (!local?.length) return remote ?? local;
  const seen = new Set((remote ?? []).map((run) => run.id));
  const merged = [...(remote ?? []), ...local.filter((run) => !seen.has(run.id))];
  merged.sort((left, right) => {
    const a = String(left.createdAt ?? "");
    const b = String(right.createdAt ?? "");
    return a === b ? 0 : a < b ? 1 : -1;
  });
  return merged.slice(0, limit);
}

export function listHarnessRuns(request: ListRunsRequest): HarnessWorkerRun[] | null {
  return mergeRuns(aiHarnessBackend.list(request), localBackend.list(request), request.limit);
}

export async function listHarnessRunsAsync(request: ListRunsRequest, options: ProbeOptions = {}): Promise<HarnessWorkerRun[] | null> {
  return mergeRuns(await aiHarnessBackend.listAsync(request, options), localBackend.list(request), request.limit);
}
