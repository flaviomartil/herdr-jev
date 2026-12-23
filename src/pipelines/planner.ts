import type { ClientKind, PipelinePlan, ReasoningEffort, RoleKind, StageSpec, TriageDecision } from "../types/index.js";
import { resolveStageSpec } from "./matrix.js";
import { isModelExhausted } from "../config/catalog.js";
import { resolveBaseClientKind } from "../config/aliases.js";
import { clientTierHealth } from "../config/quota-health.js";
import { resolveHarnessDelegation, type DelegationInput } from "../harness/bridge.js";
import { cliModelFor, resolvePinnedTarget, stageFlagsFor } from "../delegation/pinned-targets.js";
import { availableDelegationClients, isCrossHarnessConfigured, resolveDelegatedClient, parseCrossHarnessConfig, type CrossHarnessConfig } from "../delegation/cross-harness.js";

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

  const resolvePinned = (role: RoleKind) => resolvePinnedTarget(client, role, {
    configDir: options?.configDir,
    stateDir: options?.stateDir,
    crossHarnessMode: crossHarness.mode,
  });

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
      if (pinned.account) spec.account = pinned.account;
      return spec;
    }

    const target = resolveDelegatedClient(client, role, { config: crossHarness, triage, configDir: options?.configDir });
    const spec = resolveStageSpec(target.client, role, target.delegated ? undefined : triage.effort, options?.configDir);
    spec.client = target.client;
    if (target.account) spec.account = target.account;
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
    availableClients: peersConfigured ? availableClients : undefined });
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
          ...(pinned.account ? { account: pinned.account } : {}),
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
