import type { HarnessProbe, ProbeOptions } from "../process-scope.js";

export type BackendId = "ai-harness" | "local";

export type RunAction = "claim" | "observe" | "ack" | "prompt-claim" | "settle" | "verify" | "status" | "project" | "handoff";

export type PlannedStage = {
  role: "implementer" | "reviewer";
  client: string;
  model: string;
  cliModel?: string;
  effort?: "standard" | "high" | "xhigh";
};

export interface ReviewIdentity {
  client: string;
  session: string;
  cwd: string;
}

export interface ReviewRunRequest extends ReviewIdentity {
  commandJson: string;
  scopes?: string[];
  scope?: string;
  timeoutMs?: number;
  reviewBase?: string;
}

export interface HarnessWorkerRun {
  id: string;
  kind?: string;
  client?: string;
  cwd?: string;
  createdAt?: string;
  stages?: Array<{ role?: string; state?: string; client?: string; model?: string; effort?: string; pane?: string; agent?: string }>;
  [key: string]: unknown;
}

export type ListRunsRequest = { limit: number; kind: "worker" | "pipeline" | "all"; cwd?: string };

export type WorkerCreateRequest = {
  client: string; model: string; role: string; cwd: string; branch?: string | null; forkSha?: string | null;
  pane: string; handle: string; objectiveDigest: string;
};

export type WorkerSettleRequest = { id: string; state: "done" | "failed" | "closed"; head: string | null };

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

export function runObject(value: unknown): HarnessWorkerRun | null {
  const run = value as HarnessWorkerRun | undefined;
  return run && typeof run === "object" && typeof run.id === "string" && RUN_ID.test(run.id) ? run : null;
}

export function runsFromProbe(probe: HarnessProbe<unknown>): HarnessWorkerRun[] | null {
  if (!probe.ok || !Array.isArray(probe.value)) return null;
  return (probe.value as unknown[]).flatMap((item) => {
    const run = runObject(item);
    return run ? [run] : [];
  });
}

export interface ExecutionBackend {
  readonly id: BackendId;
  create(request: Record<string, unknown>, planned: PlannedStage[]): any;
  run(action: RunAction, request: Record<string, unknown>): any;
  reviewStatus(identity: ReviewIdentity, options?: ProbeOptions): Promise<HarnessProbe<any>>;
  reviewFindings(identity: ReviewIdentity, options?: ProbeOptions & { reviewScope?: string }): Promise<HarnessProbe<any>>;
  reviewVerify(request: ReviewRunRequest, options?: ProbeOptions): Promise<HarnessProbe<any>>;
  reviewJudge(request: ReviewRunRequest, options?: ProbeOptions): Promise<HarnessProbe<any>>;
  modDelegation(request: Record<string, unknown>, action?: "record" | "status"): any;
  createWorker(request: WorkerCreateRequest): HarnessWorkerRun | null;
  settleWorker(request: WorkerSettleRequest): HarnessWorkerRun | null;
  list(request: ListRunsRequest): HarnessWorkerRun[] | null;
  listAsync(request: ListRunsRequest, options?: ProbeOptions): Promise<HarnessWorkerRun[] | null>;
}
