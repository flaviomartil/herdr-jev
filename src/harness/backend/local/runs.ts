import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type { PlannedStage } from "../types.js";
import { modBinding, modDispatchId, readModObservation } from "./mod.js";
import { currentReviewStatus } from "./review.js";
import { canonicalJson, localRoot, nextCreatedAt, readRecord, runPath, sha256, withLock, writeRecord } from "./store.js";

type StageState = "queued" | "working" | "reported" | "verified" | "blocked" | "unknown" | "failed";

interface RunStage {
  id: "implementer" | "reviewer";
  role: "implementer" | "reviewer";
  client: string;
  model: string;
  cliModel?: string;
  effort?: "high" | "xhigh";
  state: StageState;
  token?: string;
  deadline?: number;
  startedAt?: string;
  endedAt?: string;
  agent?: string;
  pane?: string;
  promptPending?: boolean;
  promptAcknowledged?: boolean;
  handoffDigest?: string;
  handoffPath?: string;
  blockedReason?: string;
  history?: Array<Omit<RunStage, "history">>;
  receiptDigest?: string;
}

export interface LocalRun {
  id: string;
  kind: "pipeline";
  backend: "local";
  client: string;
  cwd: string;
  createdAt: string;
  objectiveDigest: string;
  dispatchBinding?: string;
  stages: RunStage[];
}

const MAX_HANDOFF_BYTES = 16_384;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_HISTORY = 128;
const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const MODEL = /^[a-zA-Z0-9/._:-]{1,160}$/;
const CLIENT = /^[a-z][a-z0-9_-]{0,31}$/;
const SECRET = /-----BEGIN .*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})|(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*\S+/i;
const BLOCKED_REASONS = ["repository_trust", "worker_unavailable", "worker_reported_blocked", "missing_report"];

export function identifier(value: unknown): string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) throw new Error("invalid_external_identifier");
  return value;
}

function timeout(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < MIN_TIMEOUT_MS || (value as number) > MAX_TIMEOUT_MS) throw new Error("invalid_external_timeout");
  return value as number;
}

export function boundedHandoff(path: unknown): { text: string; digest: string } {
  if (typeof path !== "string" || !path) throw new Error("invalid_handoff_file");
  let stat;
  try { stat = lstatSync(path); } catch { throw new Error("invalid_handoff_file"); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HANDOFF_BYTES) throw new Error("invalid_handoff_file");
  const text = readFileSync(path, "utf8");
  if (!text.trim() || Buffer.byteLength(text) > MAX_HANDOFF_BYTES) throw new Error("invalid_handoff_size");
  if (SECRET.test(text)) throw new Error("handoff_sensitive_content");
  return { text, digest: sha256(text) };
}

function load(id: string): LocalRun {
  const run = readRecord<LocalRun>(runPath(identifier(id)));
  if (!run) throw new Error("external_run_missing");
  if (run.id !== id || run.kind !== "pipeline" || !Array.isArray(run.stages)) throw new Error("external_run_invalid");
  return run;
}

function mutate<T>(id: string, action: (run: LocalRun) => T): T {
  identifier(id);
  return withLock(`run-${id}`, () => {
    const run = load(id);
    const result = action(run);
    writeRecord(runPath(id), run);
    return result;
  });
}

export function expire(run: LocalRun): void {
  for (const stage of run.stages) {
    if (stage.state === "working" && stage.deadline! <= Date.now()) {
      stage.state = "unknown";
      stage.endedAt = new Date().toISOString();
    }
  }
}

function reviewStatus(run: LocalRun) {
  return currentReviewStatus({ client: run.client, session: run.id, cwd: run.cwd })?.status;
}

function inspect(id: string): LocalRun {
  return mutate(id, (run) => {
    expire(run);
    if (run.stages.some((stage) => stage.state === "verified")) {
      const status = reviewStatus(run);
      for (const stage of run.stages) {
        if (stage.state === "verified" && status !== "ready" && !(stage.role === "implementer" && status === "pending_review")) stage.state = "reported";
      }
    }
    return run;
  });
}

function startWork(stage: RunStage, timeoutMs: number): void {
  Object.assign(stage, { state: "working", token: randomUUID(), deadline: Date.now() + timeoutMs });
}

function stageOf(run: LocalRun, id: unknown): RunStage | undefined {
  return run.stages.find((entry) => entry.id === id);
}

function plannedStage(value: PlannedStage, role: "implementer" | "reviewer"): RunStage {
  const effort = value.effort === "high" || value.effort === "xhigh" ? value.effort : undefined;
  if (value.role !== role || !CLIENT.test(value.client) || !MODEL.test(value.model) || (value.cliModel !== undefined && !MODEL.test(value.cliModel))
    || (value.effort !== undefined && !["standard", "high", "xhigh"].includes(value.effort))) throw new Error("invalid_external_request");
  return { id: role, role, client: value.client, model: value.model, ...(value.cliModel ? { cliModel: value.cliModel } : {}), ...(effort ? { effort } : {}), state: "queued" };
}

function sameTarget(stage: RunStage, target: { client?: string; model: string; cliModel?: string; effort?: string }, fallback: string): boolean {
  return stage.client === (target.client ?? fallback) && stage.model === target.model && stage.cliModel === target.cliModel
    && (stage.effort ?? "standard") === (target.effort ?? "standard");
}

function dispatchedRun(request: Record<string, any>, repository: string, objectiveDigest: string, stages: RunStage[]): string {
  const id = request.dispatchId;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("invalid_dispatch_id");
  if (typeof request.session !== "string" || typeof request.turn !== "string" || modDispatchId(request.session, request.turn) !== id) throw new Error("external_dispatch_unbound");
  if (request.client !== "claude" || request.role !== "advisor") throw new Error("external_dispatch_unbound");
  const recorded = readModObservation(id);
  if (!recorded || recorded.activation !== "active" || recorded.decision.mode !== "delegate") throw new Error("external_dispatch_unbound");
  if (recorded.binding !== modBinding(request.model, objectiveDigest, sha256(repository)) || recorded.objectiveDigest !== objectiveDigest
    || recorded.repositoryDigest !== sha256(repository)) throw new Error("external_dispatch_conflict");
  const profile = recorded.decision.profile;
  if (profile.client !== request.client || !sameTarget(stages[0]!, profile.executor, profile.client) || !sameTarget(stages[1]!, profile.reviewer, profile.client)) throw new Error("external_dispatch_conflict");
  return id;
}

export const localRuns = {
  create(request: Record<string, any>, planned: PlannedStage[]): LocalRun {
    if (typeof request.client !== "string" || !CLIENT.test(request.client) || typeof request.cwd !== "string") throw new Error("invalid_external_request");
    if (typeof request.objectiveDigest !== "string" || !/^[a-f0-9]{64}$/.test(request.objectiveDigest)) throw new Error("invalid_objective_digest");
    if (request.work === "simple") throw new Error("external_run_direct:simple_work");
    if (planned.length !== 2) throw new Error("invalid_external_request");
    const stages = [plannedStage(planned[0]!, "implementer"), plannedStage(planned[1]!, "reviewer")];
    const repository = realpathSync(resolve(request.cwd));
    const dispatched = request.dispatchId !== undefined;
    const id = dispatched ? dispatchedRun(request, repository, request.objectiveDigest, stages) : randomUUID();
    const dispatchBinding = dispatched ? modBinding(request.model, request.objectiveDigest, sha256(repository)) : undefined;
    return withLock(`run-${id}`, () => {
      const existing = readRecord<LocalRun>(runPath(id));
      if (existing) {
        if (!dispatched || existing.dispatchBinding !== dispatchBinding || existing.cwd !== repository || existing.objectiveDigest !== request.objectiveDigest
          || existing.client !== request.client || existing.stages.length !== 2
          || !existing.stages.every((stage, index) => sameTarget(stage, stages[index]!, request.client))) throw new Error("external_dispatch_conflict");
        return existing;
      }
      const run: LocalRun = { id, kind: "pipeline", backend: "local", client: request.client, cwd: repository, createdAt: nextCreatedAt(),
        objectiveDigest: request.objectiveDigest, ...(dispatchBinding ? { dispatchBinding } : {}), stages };
      writeRecord(runPath(id), run);
      return run;
    });
  },

  claim(request: Record<string, any>): RunStage {
    const timeoutMs = timeout(request.timeoutMs);
    return mutate(request.id, (run) => {
      const index = run.stages.findIndex((entry) => entry.id === request.stage);
      const stage = run.stages[index];
      if (!stage || stage.state !== "queued") throw new Error("external_stage_not_queued");
      if (index > 0) {
        if (run.stages[index - 1]!.state !== "verified") throw new Error("external_dependency_unverified");
        if (reviewStatus(run) !== "pending_review") throw new Error("external_verification_stale");
      }
      startWork(stage, timeoutMs);
      stage.startedAt = new Date().toISOString();
      stage.agent = `jev-${stage.role === "implementer" ? "impl" : "review"}-${stage.token!.slice(0, 12)}`;
      return stage;
    });
  },

  ack(request: Record<string, any>): RunStage {
    const promptPending = request.promptPending ?? false;
    const promptAcknowledged = request.promptAcknowledged ?? !promptPending;
    if (typeof promptPending !== "boolean" || typeof promptAcknowledged !== "boolean" || (promptPending && promptAcknowledged)) throw new Error("invalid_external_prompt_state");
    return mutate(request.id, (run) => {
      const stage = stageOf(run, request.stage);
      if (!stage || !request.token || stage.token !== request.token || stage.state !== "working" || stage.deadline! <= Date.now()) throw new Error("external_receipt_fenced");
      const pane = identifier(request.pane);
      if (stage.pane && stage.pane !== pane) throw new Error("external_ack_conflict");
      if (stage.pane && Boolean(stage.promptPending) !== promptPending) throw new Error("external_prompt_conflict");
      if (stage.pane && stage.promptAcknowledged && !promptAcknowledged) throw new Error("external_prompt_conflict");
      stage.pane = pane;
      stage.promptPending = promptPending;
      stage.promptAcknowledged = promptAcknowledged;
      return stage;
    });
  },

  promptClaim(request: Record<string, any>): RunStage {
    return mutate(request.id, (run) => {
      const stage = stageOf(run, request.stage);
      if (!stage || !request.token || stage.token !== request.token || stage.role !== "implementer" || stage.state !== "working" || !stage.pane
        || !stage.promptPending || stage.deadline! <= Date.now()) throw new Error("external_prompt_fenced");
      stage.promptPending = false;
      return stage;
    });
  },

  observe(request: Record<string, any>): RunStage {
    const timeoutMs = timeout(request.timeoutMs);
    return mutate(request.id, (run) => {
      const stage = stageOf(run, request.stage);
      if (!stage || !request.token || stage.token !== request.token
        || !(["unknown", "blocked"].includes(stage.state) || (stage.role === "reviewer" && stage.state === "failed"))) throw new Error("external_observation_fenced");
      if (stage.role === "implementer") {
        if (!stage.pane || stage.pane !== request.pane) throw new Error("external_observation_unbound");
      } else if (reviewStatus(run) !== "ready") throw new Error("external_review_unsettled");
      const { history, ...previous } = stage;
      if ((history?.length ?? 0) >= MAX_HISTORY) throw new Error("external_history_limit");
      stage.history = [...(history ?? []), previous];
      startWork(stage, timeoutMs);
      delete stage.endedAt;
      delete stage.receiptDigest;
      delete stage.blockedReason;
      return stage;
    });
  },

  settle(request: Record<string, any>): RunStage {
    const state = request.state;
    if (!["done", "blocked", "unknown", "failed"].includes(state)) throw new Error("invalid_external_observation");
    if (request.blockedReason !== undefined && (state !== "blocked" || !BLOCKED_REASONS.includes(request.blockedReason))) throw new Error("invalid_external_blocked_reason");
    const artifact = request.handoff ? boundedHandoff(request.handoff) : undefined;
    const receiptDigest = sha256(canonicalJson({ token: request.token, state, handoffDigest: artifact?.digest ?? null, ...(request.blockedReason ? { blockedReason: request.blockedReason } : {}) }));
    return mutate(request.id, (run) => {
      const stage = stageOf(run, request.stage);
      if (!stage || !request.token || stage.token !== request.token) throw new Error("external_receipt_fenced");
      if (stage.receiptDigest === receiptDigest) return stage;
      if (stage.state !== "working" || stage.deadline! <= Date.now()) throw new Error("external_receipt_fenced");
      if (state === "done" && !artifact) throw new Error("external_handoff_required");
      if (artifact) {
        const directory = join(localRoot(), "reports", run.id);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (realpathSync(directory) !== resolve(directory)) throw new Error("external_report_symlink");
        const path = join(directory, `${stage.id}-${stage.token}.md`);
        try { writeFileSync(path, artifact.text, { mode: 0o600, flag: "wx" }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          if (boundedHandoff(path).digest !== artifact.digest) throw new Error("external_report_conflict");
        }
        stage.handoffPath = path;
      }
      stage.state = state === "done" ? "reported" : state;
      stage.blockedReason = state === "blocked" ? request.blockedReason ?? "worker_reported_blocked" : undefined;
      stage.handoffDigest = artifact?.digest;
      stage.receiptDigest = receiptDigest;
      stage.endedAt = new Date().toISOString();
      return stage;
    });
  },

  verify(request: Record<string, any>): RunStage {
    return mutate(request.id, (run) => {
      const stage = stageOf(run, request.stage);
      if (!stage || stage.state !== "reported") throw new Error("external_stage_not_reported");
      const expected = stage.role === "implementer" ? "pending_review" : "ready";
      if (reviewStatus(run) !== expected) throw new Error("external_review_evidence_required");
      stage.state = "verified";
      return stage;
    });
  },

  status(request: Record<string, any>): LocalRun {
    return inspect(request.id);
  },

  project(request: Record<string, any>) {
    const run = inspect(request.id);
    return {
      dagr: 1,
      run: { id: run.id, title: "Herdr-Jev execution", started_at: run.createdAt },
      generated_at: new Date().toISOString(),
      tasks: run.stages.map((stage, index) => {
        const state = stage.state === "verified" ? "done" : stage.state === "reported" ? "settled_unverified" : stage.state === "unknown" ? "blocked" : stage.state;
        const attemptState = state === "blocked" ? "settled_unverified" : state;
        const attempts = [...(stage.history ?? []), ...(stage.token ? [stage] : [])];
        return {
          id: stage.id, title: stage.role, kind: stage.role === "reviewer" ? "review" : "impl", state,
          deps: index ? [run.stages[index - 1]!.id] : [],
          ...(state === "blocked" ? { unblock: "Reconcile the existing agent before any new execution" } : {}),
          blocked_reason: stage.blockedReason,
          report_path: stage.handoffPath,
          attempts: attempts.map((attempt, attemptIndex) => {
            const current = attemptIndex === (stage.history?.length ?? 0);
            const historical = attempt.state === "verified" ? "done" : ["reported", "blocked", "unknown"].includes(attempt.state) ? "settled_unverified" : attempt.state;
            const projected = current ? attemptState : historical;
            return {
              id: `${stage.id}-a${attemptIndex + 1}`, n: attemptIndex + 1,
              cause: attemptIndex ? { type: "superseded", ref: `${stage.id}-a${attemptIndex}`, reason: "Reconciliation of the existing worker" } : { type: "initial" },
              actor: attempt.agent, model: attempt.model, state: projected, started_at: attempt.startedAt, ...(attempt.endedAt ? { ended_at: attempt.endedAt } : {}),
              report_path: attempt.handoffPath, blocked_reason: attempt.blockedReason,
              ...(current && state === "working" ? { locator: { agent: stage.agent, ...(stage.pane ? { pane: stage.pane } : {}) },
                liveness: { prompt_acknowledged: Boolean(stage.pane) && stage.promptAcknowledged !== false } } : {}),
              ...(projected !== "working" && projected !== "queued" ? { outcome: { result: projected, evidence: attempt.state === "verified" ? "verified" : "reported" } } : {}),
            };
          }),
        };
      }),
    };
  },

  handoff(request: Record<string, any>) {
    return boundedHandoff(request.path);
  },
};
