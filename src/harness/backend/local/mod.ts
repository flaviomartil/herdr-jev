import { createHash } from "node:crypto";
import { resolveLocalDelegation } from "../../../delegation/presets.js";
import type { HarnessDecision } from "../../decision.js";
import { canonicalJson, modPath, readRecord, sha256, withLock, writeRecord } from "./store.js";

export interface ModObservation {
  schemaVersion: 1;
  id: string;
  binding: string;
  requestDigest: string;
  objectiveDigest: string;
  repositoryDigest: string;
  createdAt: string;
  complexity: string;
  activation: "active" | "shadow";
  advisorModel: string | null;
  decision: HarnessDecision;
  decisionDigest: string;
}

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const COMPLEXITY = ["trivial", "routine", "moderate", "architectural"];

export function modDispatchId(session: string, turn: string): string {
  if (!IDENTIFIER.test(session) || !IDENTIFIER.test(turn)) throw new Error("invalid_external_identifier");
  const hex = createHash("sha256").update(`herdr-jev-mod\0${session}\0${turn}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function readModObservation(id: string): ModObservation | null {
  const observation = readRecord<ModObservation>(modPath(id));
  if (observation && (observation.id !== id || observation.decisionDigest !== sha256(canonicalJson(observation.decision)))) throw new Error("invalid_mod_delegation_record");
  return observation;
}

export function modBinding(model: string | undefined, objectiveDigest: string, repositoryDigest: string): string {
  return sha256(canonicalJson({ model: model ?? null, objective: objectiveDigest, repository: repositoryDigest }));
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
  const id = modDispatchId(input.session, input.turn);
  const binding = modBinding(input.model, input.objectiveDigest, input.repositoryDigest);
  const requestDigest = sha256(canonicalJson({ shadow: input.shadow === true, work: input.work, complexity: input.complexity, effort: input.effort ?? "standard" }));
  return withLock(`mod-${id}`, () => {
    const existing = readModObservation(id);
    if (existing) {
      if (existing.binding !== binding || existing.requestDigest !== requestDigest || existing.objectiveDigest !== input.objectiveDigest
        || existing.repositoryDigest !== input.repositoryDigest) throw new Error("mod_delegation_conflict");
      return existing;
    }
    const decision = resolveLocalDelegation("claude", input.work === "substantive", { model: input.model, availableModels, role: "advisor",
      complexity: input.complexity, effort: input.effort, availableClients: input.availableClients });
    const observation: ModObservation = { schemaVersion: 1, id, binding, requestDigest, objectiveDigest: input.objectiveDigest, repositoryDigest: input.repositoryDigest,
      createdAt: new Date().toISOString(), complexity: input.complexity, activation: input.shadow ? "shadow" : "active",
      advisorModel: typeof input.model === "string" ? input.model : null, decision, decisionDigest: sha256(canonicalJson(decision)) };
    writeRecord(modPath(id), observation);
    return observation;
  });
}

export function inspectLocalMod(input: Record<string, any>): ModObservation | null {
  return readModObservation(modDispatchId(input.session, input.turn));
}
