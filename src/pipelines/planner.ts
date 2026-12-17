import type { ClientKind, PipelinePlan, ReasoningEffort, RoleKind, StageSpec, TriageDecision } from "../types/index.js";
import { resolveStageSpec } from "./matrix.js";
import { isModelExhausted } from "../config/catalog.js";
import { resolveBaseClientKind } from "../config/aliases.js";
import { getPinFor } from "../config/pins.js";
import { clientTierHealth, resolveTierTarget } from "../config/quota-health.js";
import { resolveHarnessDelegation, type DelegationInput } from "../harness/bridge.js";
import { resolveAntigravityModel, resolveClaudeModel } from "../herdr/launcher.js";
import { availableDelegationClients, isCrossHarnessConfigured, resolveDelegatedClient, parseCrossHarnessConfig, type CrossHarnessConfig } from "../delegation/cross-harness.js";

function stageFlagsFor(client: ClientKind, effort: ReasoningEffort): string[] {
  const base = resolveBaseClientKind(client);
  if (base === "codex") return ["-c", `model_reasoning_effort="${effort === "standard" ? "medium" : effort}"`];
  if (base === "claude") return ["--effort", effort === "standard" ? "medium" : effort];
  return [];
}

function cliModelFor(client: ClientKind, model: string, effort: ReasoningEffort): string {
  const base = resolveBaseClientKind(client);
  if (base === "claude") return resolveClaudeModel(model);
  if (base === "antigravity") return resolveAntigravityModel(model, effort);
  return model;
}

export function planExecution(
  task: string,
  client: ClientKind,
  triage: TriageDecision,
  options?: {
    forceTriad?: boolean;
    forceDirect?: boolean;
    requestDelegation?: boolean;
    crossHarness?: CrossHarnessConfig;
    delegation?: DelegationInput;
    configDir?: string;
    stateDir?: string;
  },
): PipelinePlan {
  const isTriad = options?.forceTriad
    ? true
    : options?.forceDirect
      ? false
      : triage.recommendedPipeline === "triad";

  const crossHarness = options?.crossHarness ?? parseCrossHarnessConfig(undefined, { configDir: options?.configDir });

  const resolvePinned = (role: RoleKind) => {
    try {
      const hit = getPinFor(client, role, options?.configDir);
      if (!hit) return null;
      return resolveTierTarget(client, role, {
        configDir: options?.configDir,
        stateDir: options?.stateDir,
        crossHarnessMode: crossHarness.mode,
      });
    } catch {
      return null;
    }
  };

  const resolveStage = (role: RoleKind): StageSpec => {
    const pinned = resolvePinned(role);
    if (pinned) {
      const spec = resolveStageSpec(pinned.client, role, pinned.effort, options?.configDir);
      spec.client = pinned.client;
      spec.model = pinned.model;
      spec.cliModel = cliModelFor(pinned.client, pinned.model, pinned.effort);
      spec.effort = pinned.effort;
      spec.extraFlags = stageFlagsFor(pinned.client, pinned.effort);
      const tag = pinned.pinned ? `[PINNED: ${pinned.client.toUpperCase()}]` : `[FALLBACK: ${pinned.client.toUpperCase()}]`;
      spec.description = `${tag} ${spec.description}${pinned.fallbackReason ? ` (${pinned.fallbackReason})` : ""}`;
      if (pinned.allExhausted) spec.allExhausted = true;
      return spec;
    }

    const target = resolveDelegatedClient(client, role, { config: crossHarness, triage, configDir: options?.configDir });
    const spec = resolveStageSpec(target.client, role, target.delegated ? undefined : triage.effort, options?.configDir);
    spec.client = target.client;
    if (target.delegated) {
      spec.description = `[CROSS-HARNESS: ${target.client.toUpperCase()}] ${spec.description}`;
    }
    return spec;
  };

  const stages = isTriad
    ? [resolveStage("advisor"), resolveStage("implementer"), resolveStage("reviewer")]
    : [resolveStage("implementer")];

  const wantsDelegation = !options?.forceDirect && (options?.requestDelegation === true || isTriad || triage.complexity === "moderate");
  const peersConfigured = isCrossHarnessConfigured(options?.crossHarness, options?.configDir);
  let availableClients = availableDelegationClients(client, crossHarness);
  const attempts = availableClients.length + 1;
  let routing = { complexity: triage.complexity, effort: triage.effort, availableClients };
  const decide = () => resolveHarnessDelegation(client, wantsDelegation, { ...options?.delegation, ...routing,
    availableClients: peersConfigured ? availableClients : undefined, execution: true });
  let delegation = decide();
  for (let attempt = 1; attempt < attempts && delegation.mode === "delegate"; attempt++) {
    const peers: string[] = availableClients;
    const exhausted = (
      [
        { role: "implementer" as const, target: delegation.profile.executor },
        { role: "reviewer" as const, target: delegation.profile.reviewer },
      ]
    ).find(({ role, target }) => target.client && peers.includes(target.client)
      && (isModelExhausted(target.client, target.model)
        || (target.cliModel !== undefined && isModelExhausted(target.client, target.cliModel))
        || clientTierHealth(target.client, role, { configDir: options?.configDir, stateDir: options?.stateDir }) === "exhausted"));
    if (!exhausted) break;
    availableClients = availableClients.filter((peer) => peer !== exhausted.target.client);
    routing = { complexity: triage.complexity, effort: triage.effort, availableClients };
    delegation = decide();
  }

  const executionStages: StageSpec[] = delegation.mode === "delegate"
    ? (["implementer", "reviewer"] as const).map((role) => {
      const pinned = resolvePinned(role);
      if (pinned) {
        return {
          role,
          client: pinned.client,
          model: pinned.model,
          cliModel: cliModelFor(pinned.client, pinned.model, pinned.effort),
          effort: pinned.effort,
          extraFlags: stageFlagsFor(pinned.client, pinned.effort),
          description: pinned.pinned
            ? `Pinned route (${pinned.pinKey}): ${pinned.client}/${pinned.model}`
            : `Quota fallback (${pinned.fallbackReason ?? "auto"}): ${pinned.client}/${pinned.model}`,
          ...(pinned.allExhausted ? { allExhausted: true } : {}),
        };
      }
      const target = role === "implementer" ? delegation.profile.executor : delegation.profile.reviewer;
      const stageClient = target.client ?? delegation.profile.client;
      return { role, client: stageClient, model: target.model, ...(target.cliModel ? { cliModel: target.cliModel } : {}), effort: target.effort ?? "standard",
        extraFlags: target.effort && stageClient === "codex" ? ["-c", `model_reasoning_effort="${target.effort}"`] : [],
        description: `AI Harness profile: ${delegation.profile.id}` };
    }) : [];

  const consult = delegation.mode === "delegate" ? delegation.consult : undefined;
  const pinnedConsult = consult ? resolvePinned("advisor") : null;
  const consultClient = pinnedConsult
    ? pinnedConsult.client
    : delegation.mode === "delegate" ? consult?.client ?? delegation.profile.client : undefined;
  const consultStage: StageSpec | undefined = consult && consultClient ? (pinnedConsult ? {
    role: "advisor",
    client: pinnedConsult.client,
    model: pinnedConsult.model,
    cliModel: cliModelFor(pinnedConsult.client, pinnedConsult.model, pinnedConsult.effort),
    effort: pinnedConsult.effort,
    extraFlags: stageFlagsFor(pinnedConsult.client, pinnedConsult.effort),
    description: `Pinned consult (${pinnedConsult.pinKey}): ${pinnedConsult.client}/${pinnedConsult.model}`,
  } : { role: "advisor", client: consultClient, model: consult.model,
    ...(consult.cliModel ? { cliModel: consult.cliModel } : {}), effort: consult.effort ?? "standard",
    extraFlags: consult.effort && consultClient === "codex" ? ["-c", `model_reasoning_effort="${consult.effort}"`] : [],
    description: "AI Harness consult: read-only recommendation before the implementer; the advisor decides" }) : undefined;

  return {
    task,
    client,
    triage,
    stages,
    spawnResearchSubagent: triage.needsResearch,
    autoImprovement: true,
    delegation,
    executionStages,
    ...(consultStage ? { consultStage } : {}),
    routing,
  };
}
