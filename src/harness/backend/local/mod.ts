import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { expectedStageTargets, plannedEffort } from "../../../delegation/pinned-targets.js";
import { DELEGATION_PRESETS, IMPLEMENTER_ORDER, resolveLocalDelegation } from "../../../delegation/presets.js";
import type { HarnessDecision } from "../../decision.js";
import type { PlannedStage } from "../types.js";
import { canonicalJson, hasDatabase, inTransaction, insertBody, loadBody, sha256, withDatabase } from "./store.js";

export interface ModObservation {
  schemaVersion: 1;
  id: string;
  binding: string;
  requestDigest: string;
  policyDigest: string;
  objectiveDigest: string;
  repositoryDigest: string;
  createdAt: string;
  complexity: string;
  activation: "active" | "shadow";
  advisorModel: string | null;
  decision: HarnessDecision;
  decisionDigest: string;
  targets?: PlannedStage[];
}

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const COMPLEXITY = ["trivial", "routine", "moderate", "architectural"];
const TARGET_CLIENT = /^[a-z][a-z0-9_-]{0,31}$/;
const TARGET_MODEL = /^[a-zA-Z0-9/._:-]{1,160}$/;

function parseTargets(value: unknown): PlannedStage[] {
  if (!Array.isArray(value) || value.length !== 2) throw new Error("invalid_mod_delegation");
  return value.map((entry: Record<string, unknown>, index) => {
    const role = index === 0 ? "implementer" : "reviewer";
    if (!entry || typeof entry !== "object" || entry.role !== role || typeof entry.client !== "string" || !TARGET_CLIENT.test(entry.client)
      || typeof entry.model !== "string" || !TARGET_MODEL.test(entry.model)
      || (entry.cliModel !== undefined && (typeof entry.cliModel !== "string" || !TARGET_MODEL.test(entry.cliModel)))
      || (entry.effort !== undefined && !["standard", "high", "xhigh"].includes(entry.effort as string))) throw new Error("invalid_mod_delegation");
    return { role, client: entry.client, model: entry.model, ...(entry.cliModel ? { cliModel: entry.cliModel as string } : {}),
      ...(entry.effort ? { effort: entry.effort as PlannedStage["effort"] } : {}) };
  });
}

export function modDispatchId(session: string, turn: string): string {
  if (!IDENTIFIER.test(session) || !IDENTIFIER.test(turn)) throw new Error("invalid_external_identifier");
  const hex = createHash("sha256").update(`herdr-jev-mod\0${session}\0${turn}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function modBinding(model: string | undefined, objectiveDigest: string, repositoryDigest: string): string {
  return sha256(canonicalJson({ model: model ?? null, objective: objectiveDigest, repository: repositoryDigest }));
}

export function modRequestDigest(input: { shadow?: boolean; work?: unknown; complexity?: unknown; effort?: unknown }): string {
  return sha256(canonicalJson({ shadow: input.shadow === true, work: input.work, complexity: input.complexity, effort: input.effort ?? "standard" }));
}

export function localPolicyDigest(profileId: string): string {
  return sha256(canonicalJson({ profile: profileId, presets: DELEGATION_PRESETS, orders: IMPLEMENTER_ORDER }));
}

function observationDigest(decision: HarnessDecision, targets: PlannedStage[] | undefined): string {
  return sha256(canonicalJson(targets ? { decision, targets } : decision));
}

function canonicalTargets(targets: readonly PlannedStage[]): string {
  return canonicalJson(targets.map((target) => ({ role: target.role, client: target.client, model: target.model,
    ...(target.cliModel ? { cliModel: target.cliModel } : {}), effort: plannedEffort(target.effort) })));
}

export function readModObservation(db: Database, id: string): ModObservation | null {
  const observation = loadBody<ModObservation>(db, "mods", id);
  if (observation && (observation.id !== id || observation.decisionDigest !== observationDigest(observation.decision, observation.targets))) throw new Error("invalid_mod_delegation_record");
  return observation;
}

export function recordLocalMod(input: Record<string, any>): ModObservation {
  const availableModels = input.availableModels ?? [];
  if (input.client !== "claude" || input.role !== "advisor" || !["simple", "substantive"].includes(input.work) || !COMPLEXITY.includes(input.complexity)
    || [input.objectiveDigest, input.repositoryDigest].some((value) => typeof value !== "string" || !DIGEST.test(value))
    || (input.model !== undefined && (typeof input.model !== "string" || input.model.length > 160))
    || (input.shadow !== undefined && typeof input.shadow !== "boolean")
    || (input.effort !== undefined && !["standard", "high", "xhigh"].includes(input.effort))
    || !Array.isArray(availableModels) || availableModels.length > 512 || availableModels.some((model: unknown) => typeof model !== "string" || model.length > 160)
    || (input.availableClients !== undefined && (!Array.isArray(input.availableClients) || input.availableClients.some((client: unknown) => typeof client !== "string")))) {
    throw new Error("invalid_mod_delegation");
  }
  const received = input.stages === undefined ? undefined : parseTargets(input.stages);
  const id = modDispatchId(input.session, input.turn);
  const binding = modBinding(input.model, input.objectiveDigest, input.repositoryDigest);
  const requestDigest = modRequestDigest(input);
  return inTransaction("runs", (db) => {
    const existing = readModObservation(db, id);
    if (existing) {
      if (existing.binding !== binding || existing.requestDigest !== requestDigest || existing.objectiveDigest !== input.objectiveDigest
        || existing.repositoryDigest !== input.repositoryDigest) throw new Error("mod_delegation_conflict");
      return existing;
    }
    const decision = resolveLocalDelegation("claude", input.work === "substantive", { model: input.model, availableModels, role: "advisor",
      complexity: input.complexity, effort: input.effort, availableClients: input.availableClients });
    const targets = decision.mode === "delegate" ? expectedStageTargets("claude", decision.profile) : undefined;
    if (targets && received && canonicalTargets(received) !== canonicalTargets(targets)) throw new Error("mod_delegation_targets_mismatch");
    const observation: ModObservation = { schemaVersion: 1, id, binding, requestDigest,
      policyDigest: localPolicyDigest(decision.mode === "delegate" ? decision.profile.id : "direct"), objectiveDigest: input.objectiveDigest, repositoryDigest: input.repositoryDigest,
      createdAt: new Date().toISOString(), complexity: input.complexity, activation: input.shadow ? "shadow" : "active",
      advisorModel: typeof input.model === "string" ? input.model : null, decision, decisionDigest: observationDigest(decision, targets),
      ...(targets ? { targets } : {}) };
    insertBody(db, "mods", id, observation);
    return observation;
  });
}

export function inspectLocalMod(input: Record<string, any>): ModObservation | null {
  const id = modDispatchId(input.session, input.turn);
  return hasDatabase("runs") ? withDatabase("runs", (db) => readModObservation(db, id)) : null;
}
