import type { Database } from "bun:sqlite";
import { resolveBaseClientKind } from "../../../config/aliases.js";
import { canReview, explicitDelegationSelection, healthyLocalClients, resolveLocalDelegation } from "../../../delegation/presets.js";
import type { LocalRun, RunStage } from "./runs.js";
import { localPolicyDigest, modBinding, modDispatchId, modRequestDigest, readModObservation, type ModObservation } from "./mod.js";
import { canonicalJson, sha256 } from "./store.js";

export type DelegatedObservation = ModObservation & { decision: Extract<ModObservation["decision"], { mode: "delegate" }> };

export function decisionStillCurrent(recorded: DelegatedObservation, resolve: typeof resolveLocalDelegation = resolveLocalDelegation): boolean {
  const profile = recorded.decision.profile;
  const targets = [profile.executor, profile.reviewer];
  const input = { model: recorded.advisorModel ?? undefined, role: "advisor" as const, complexity: recorded.complexity,
    availableModels: [...targets, ...(recorded.decision.consult ? [recorded.decision.consult] : [])].map((target) => target.cliModel ?? target.model),
    availableClients: targets.map((target) => target.client ?? profile.client) };
  return ["standard", "high", "xhigh"].some((effort) =>
    modRequestDigest({ work: "substantive", complexity: recorded.complexity, effort }) === recorded.requestDigest
    && canonicalJson(resolve("claude", true, { ...input, effort }, { name: profile.id.replace(/^preset:/, ""), source: "detected" })) === canonicalJson(recorded.decision));
}

export function sameTarget(stage: RunStage, target: { client?: string; model: string; cliModel?: string; effort?: string }, fallback: string): boolean {
  return stage.client === (target.client ?? fallback) && stage.model === target.model && stage.cliModel === target.cliModel
    && (stage.effort ?? "standard") === (target.effort ?? "standard");
}

function recordedTargets(recorded: DelegatedObservation): ReadonlyArray<{ client?: string; model: string; cliModel?: string; effort?: string }> {
  return recorded.targets ?? [recorded.decision.profile.executor, recorded.decision.profile.reviewer];
}

function assertPolicy(recorded: DelegatedObservation): void {
  const profile = recorded.decision.profile;
  if (recorded.policyDigest !== localPolicyDigest(profile.id)) throw new Error("external_run_direct:policy_changed");
  const explicit = explicitDelegationSelection();
  if (explicit && profile.id !== `preset:${explicit.name}`) throw new Error("external_run_direct:policy_changed");
  const healthy = healthyLocalClients();
  const clients = [profile.client, ...recordedTargets(recorded).map((target) => target.client ?? profile.client)];
  if (!clients.every((client) => healthy.includes(resolveBaseClientKind(client)))) throw new Error("external_run_direct:models_unavailable");
}

function assertTargets(recorded: DelegatedObservation, stages: readonly RunStage[]): void {
  const targets = recordedTargets(recorded);
  if (stages.length !== 2 || !sameTarget(stages[0]!, targets[0]!, recorded.decision.profile.client) || !sameTarget(stages[1]!, targets[1]!, recorded.decision.profile.client)) throw new Error("external_dispatch_conflict");
}

export function assertPlannedStages(stages: readonly RunStage[]): void {
  const healthy = healthyLocalClients();
  if (!stages.every((stage) => healthy.includes(resolveBaseClientKind(stage.client)))) throw new Error("external_run_direct:models_unavailable");
  if (!canReview(resolveBaseClientKind(stages[1]!.client))) throw new Error("external_run_direct:no_reviewer");
}

export function bindDispatch(db: Database, request: Record<string, any>, repository: string, objectiveDigest: string, stages: readonly RunStage[]): string {
  const id = request.dispatchId;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("invalid_dispatch_id");
  if (typeof request.session !== "string" || typeof request.turn !== "string" || modDispatchId(request.session, request.turn) !== id) throw new Error("external_dispatch_unbound");
  if (request.client !== "claude" || request.role !== "advisor") throw new Error("external_dispatch_unbound");
  const recorded = readModObservation(db, id);
  if (!recorded || recorded.activation !== "active" || recorded.decision.mode !== "delegate" || recorded.requestDigest !== modRequestDigest(request)) throw new Error("external_dispatch_unbound");
  const repositoryDigest = sha256(repository);
  if (recorded.binding !== modBinding(request.model, objectiveDigest, repositoryDigest) || recorded.objectiveDigest !== objectiveDigest || recorded.repositoryDigest !== repositoryDigest) {
    throw new Error("external_dispatch_conflict");
  }
  assertTargets(recorded as DelegatedObservation, stages);
  return id;
}

export function assertNewDispatch(db: Database, id: string): void {
  const recorded = readModObservation(db, id) as DelegatedObservation;
  assertPolicy(recorded);
  if (!decisionStillCurrent(recorded)) throw new Error("external_dispatch_conflict");
}

export function assertDispatch(db: Database, run: LocalRun): void {
  const recorded = readModObservation(db, run.id);
  if (!run.dispatchBinding && !recorded) return;
  if (!recorded || recorded.activation !== "active" || recorded.decision.mode !== "delegate" || run.client !== "claude"
    || recorded.binding !== run.dispatchBinding || recorded.objectiveDigest !== run.objectiveDigest || recorded.repositoryDigest !== sha256(run.cwd)) throw new Error("external_dispatch_conflict");
  assertPolicy(recorded as DelegatedObservation);
  assertTargets(recorded as DelegatedObservation, run.stages);
}
