import { resolveBaseClientKind } from "../config/aliases.js";
import { getPinFor } from "../config/pins.js";
import { resolveTierTarget, type ResolvedTierTarget } from "../config/quota-health.js";
import type { PlannedStage } from "../harness/backend/types.js";
import { resolveAntigravityModel, resolveClaudeModel } from "../herdr/launcher.js";
import type { ClientKind, ReasoningEffort, RoleKind } from "../types/index.js";
import { parseCrossHarnessConfig } from "./cross-harness.js";

export interface PinnedTargetOptions {
  configDir?: string;
  stateDir?: string;
  crossHarnessMode?: "auto" | "mapped" | "disabled";
}

export interface ProfileTarget {
  client?: string;
  model: string;
  cliModel?: string;
  effort?: string;
}

export function stageFlagsFor(client: ClientKind, effort: ReasoningEffort): string[] {
  const base = resolveBaseClientKind(client);
  if (base === "codex") return ["-c", `model_reasoning_effort="${effort === "standard" ? "medium" : effort}"`];
  if (base === "claude") return ["--effort", effort === "standard" ? "medium" : effort];
  return [];
}

export function cliModelFor(client: ClientKind, model: string, effort: ReasoningEffort): string {
  const base = resolveBaseClientKind(client);
  if (base === "claude") return resolveClaudeModel(model);
  if (base === "antigravity") return resolveAntigravityModel(model, effort);
  return model;
}

export function plannedEffort(effort: string | undefined): NonNullable<PlannedStage["effort"]> {
  return effort === "high" ? "high" : effort === "xhigh" || effort === "max" ? "xhigh" : "standard";
}

export function resolvePinnedTarget(client: ClientKind, role: RoleKind, options?: PinnedTargetOptions): ResolvedTierTarget | null {
  try {
    if (!getPinFor(client, role, options?.configDir)) return null;
    return resolveTierTarget(client, role, { configDir: options?.configDir, stateDir: options?.stateDir, crossHarnessMode: options?.crossHarnessMode });
  } catch {
    return null;
  }
}

export function expectedStageTargets(client: ClientKind, profile: { client: string; executor: ProfileTarget; reviewer: ProfileTarget }, options?: PinnedTargetOptions): PlannedStage[] {
  const crossHarnessMode = options?.crossHarnessMode ?? parseCrossHarnessConfig(process.env.HERDR_JEV_CROSS_HARNESS ?? "auto").mode;
  return (["implementer", "reviewer"] as const).map((role) => {
    const pinned = resolvePinnedTarget(client, role, { ...options, crossHarnessMode });
    if (pinned) {
      const cliModel = cliModelFor(pinned.client, pinned.model, pinned.effort);
      return { role, client: pinned.client, model: pinned.model, ...(cliModel ? { cliModel } : {}), effort: plannedEffort(pinned.effort) };
    }
    const target = role === "implementer" ? profile.executor : profile.reviewer;
    return { role, client: target.client ?? profile.client, model: target.model, ...(target.cliModel ? { cliModel: target.cliModel } : {}), effort: plannedEffort(target.effort) };
  });
}
