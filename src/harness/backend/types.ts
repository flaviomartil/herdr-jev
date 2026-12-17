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

export interface ExecutionBackend {
  readonly id: BackendId;
  create(request: Record<string, unknown>, planned: PlannedStage[]): any;
  run(action: RunAction, request: Record<string, unknown>): any;
  reviewStatus(identity: ReviewIdentity, options?: ProbeOptions): Promise<HarnessProbe<any>>;
  reviewFindings(identity: ReviewIdentity, options?: ProbeOptions & { reviewScope?: string }): Promise<HarnessProbe<any>>;
  reviewVerify(request: ReviewRunRequest, options?: ProbeOptions): Promise<HarnessProbe<any>>;
  reviewJudge(request: ReviewRunRequest, options?: ProbeOptions): Promise<HarnessProbe<any>>;
  modDelegation(request: Record<string, unknown>, action?: "record" | "status"): any;
}
