import { scoreQuantile } from "../triage/quantile.js";
import { resolveBaseClientKind } from "../config/aliases.js";
import { loadBaseCatalog } from "../config/catalog.js";
import { resolveTierTarget } from "../config/quota-health.js";
import { resolveAntigravityModel, resolveClaudeModel } from "../herdr/launcher.js";
import type { CanonicalTier, ClientKind, ReasoningEffort } from "../types/index.js";
import {
  DEFAULT_MODELS,
  DEFAULT_TOOLS,
  type ModelTierCard,
  type ToolDef,
} from "./catalog.js";
import { GATE_IDS, INVERTED_GATES, NO_SKILL, WORK_SHAPE_CRITERIA, type WorkShape } from "./questions.js";

export interface PolicyThresholds {
  readonly gate: number;
  readonly skillConfidence: number;
  readonly toolTail: number;
  readonly difficultyQuantile: number;
  readonly scopeQuantile: number;
  readonly scopeFloorTier: number;
}

export const DEFAULT_POLICY_THRESHOLDS: PolicyThresholds = {
  gate: 0.2,
  skillConfidence: 0.6,
  toolTail: 0.25,
  difficultyQuantile: 0.6,
  scopeQuantile: 0.6,
  scopeFloorTier: 1, // 'balanced' index in [fast, balanced, deep]
};

export interface DelegationStageTarget {
  readonly client: ClientKind;
  readonly model: string;
  readonly cliModel: string;
  readonly effort: ReasoningEffort;
}

export interface RouteDelegationDecision {
  readonly mode: "direct" | "delegate";
  readonly workShape: WorkShape;
  readonly tier: CanonicalTier;
  readonly target: DelegationStageTarget;
  readonly reviewer?: DelegationStageTarget;
  readonly pinned: boolean;
  readonly fallbackReason?: string;
}

export interface RouteTurnDecision {
  readonly tier: "fast" | "balanced" | "deep";
  readonly model: string;
  readonly effort: "low" | "medium" | "high" | "xhigh" | "max";
  readonly tools: string[];
  readonly skill: string | null;
  readonly why: string[];
  readonly gateScore: number;
  readonly workShape?: WorkShape;
  readonly delegation?: RouteDelegationDecision;
}

export interface RoutePolicyOptions {
  readonly client?: ClientKind;
  readonly configDir?: string;
  readonly stateDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

function resolveCliModelFast(client: ClientKind, model: string, effort: ReasoningEffort): string {
  const base = resolveBaseClientKind(client);
  if (base === "claude") return resolveClaudeModel(model);
  if (base === "antigravity") return resolveAntigravityModel(model, effort);
  return model;
}

function tierForWorkShape(workShape: WorkShape): CanonicalTier {
  switch (workShape) {
    case "architecture":
      return "advisor";
    case "review":
      return "reviewer";
    case "implement":
      return "implementer";
    case "bulk_parallel":
    case "direct":
      return "bulk";
  }
}

export function resolveRouteDelegation(
  workShape: WorkShape,
  options: RoutePolicyOptions = {},
): RouteDelegationDecision {
  const sourceClient: ClientKind = options.client ?? "claude";
  const tier = tierForWorkShape(workShape);
  const resolveSafe = (t: CanonicalTier) => {
    try {
      const resolved = resolveTierTarget(sourceClient, t, {
        configDir: options.configDir,
        stateDir: options.stateDir,
        env: options.env,
      });
      return {
        target: {
          client: resolved.client,
          model: resolved.model,
          cliModel: resolveCliModelFast(resolved.client, resolved.model, resolved.effort),
          effort: resolved.effort,
        },
        pinned: resolved.pinned,
        fallbackReason: resolved.fallbackReason,
      };
    } catch {
      const base = resolveBaseClientKind(sourceClient);
      const catalog = loadBaseCatalog();
      const entry = catalog.clients[base]?.[t] ?? catalog.clients.claude[t];
      return {
        target: {
          client: sourceClient,
          model: entry.model,
          cliModel: resolveCliModelFast(sourceClient, entry.model, entry.defaultEffort),
          effort: entry.defaultEffort,
        },
        pinned: false,
        fallbackReason: undefined,
      };
    }
  };

  if (workShape === "direct") {
    const primary = resolveSafe("bulk");
    return {
      mode: "direct",
      workShape,
      tier: "bulk",
      target: primary.target,
      pinned: false,
    };
  }

  const primary = resolveSafe(tier);
  const reviewer = workShape === "implement" ? resolveSafe("reviewer").target : undefined;
  return {
    mode: "delegate",
    workShape,
    tier,
    target: primary.target,
    ...(reviewer ? { reviewer } : {}),
    pinned: primary.pinned,
    ...(primary.fallbackReason ? { fallbackReason: primary.fallbackReason } : {}),
  };
}

function inferWorkShapeFromAnswers(
  answers: Record<string, any>,
  diffLevel: number,
  scopeLevel: number,
  gateScore: number,
): WorkShape {
  const explicit = answers["turn::work_shape"]?.choice;
  if (typeof explicit === "string" && Object.hasOwn(WORK_SHAPE_CRITERIA, explicit)) {
    return explicit as WorkShape;
  }
  const intent = answers["turn::intent"]?.choice;
  if (diffLevel >= 3) return "architecture";
  if (intent === "meta") return "direct";
  if (diffLevel === 0 && scopeLevel === 0) return "direct";
  if (intent === "explain" && scopeLevel < 2 && gateScore < 0.5) return "direct";
  if (scopeLevel >= 2 && (intent === "locate" || intent === "explain")) return "bulk_parallel";
  if (intent === "modify") return diffLevel >= 1 || scopeLevel >= 1 ? "implement" : "direct";
  if (intent === "operate" && diffLevel >= 1) return "implement";
  if (diffLevel >= 2) return "implement";
  return "direct";
}

export function computeGateScore(answers: Record<string, any>): {
  score: number;
  values: Record<string, number>;
} {
  const values: Record<string, number> = {};
  let sum = 0;
  for (const id of GATE_IDS) {
    const raw = answers[`gate::${id}`]?.noul ?? 0.5;
    values[id] = raw;
    sum += INVERTED_GATES.has(id) ? 1 - raw : raw;
  }
  return { score: sum / GATE_IDS.length, values };
}

export function decideRoute(
  answers: Record<string, any>,
  toolsCatalog: Record<string, ToolDef> = DEFAULT_TOOLS,
  modelsCatalog: readonly ModelTierCard[] = DEFAULT_MODELS,
  thresholds: PolicyThresholds = DEFAULT_POLICY_THRESHOLDS,
  options: RoutePolicyOptions = {},
): RouteTurnDecision {
  const why: string[] = [];

  const diffAns = answers["turn::difficulty"] ?? {};
  const scopeAns = answers["turn::scope"] ?? {};

  // 1. Model Tier & Effort via Quantile (never expectation)
  const diffLevel = scoreQuantile(diffAns.probabilities, thresholds.difficultyQuantile);
  const scopeLevel = scoreQuantile(scopeAns.probabilities, thresholds.scopeQuantile);

  const tiers: ("fast" | "balanced" | "deep")[] = ["fast", "balanced", "deep"];
  const efforts: ("low" | "medium" | "high" | "xhigh")[] = ["low", "medium", "high", "xhigh"];

  let tierIdx = Math.min(diffLevel, tiers.length - 1);
  let effortIdx = Math.min(diffLevel, efforts.length - 1);

  why.push(`difficulty level ${diffLevel} (via quantile ${thresholds.difficultyQuantile}) -> tier:${tiers[tierIdx]}/effort:${efforts[effortIdx]}`);

  // Broad scope floors the model tier
  if (scopeLevel >= 2) {
    const floorIdx = thresholds.scopeFloorTier;
    if (floorIdx > tierIdx) {
      why.push(`broad scope level ${scopeLevel} floors tier at ${tiers[floorIdx]}`);
      tierIdx = floorIdx;
    }
  }

  const tier = tiers[tierIdx];
  const modelCard = modelsCatalog.find((m) => m.tier === tier) ?? modelsCatalog[tierIdx] ?? modelsCatalog[0];
  const model = modelCard.id;
  const effort = efforts[effortIdx];

  // 2. Tools Selection: Absolute Nouls + Read-only Choice Tail
  const selectedTools: string[] = [];
  for (const [toolName, def] of Object.entries(toolsCatalog)) {
    const p = answers[`tool::${toolName}`]?.noul ?? 0;
    const bar = def.threshold ?? 0.6;
    if (p >= bar) {
      selectedTools.push(toolName);
    }
  }

  const toolWhich = answers["tool::which"] ?? {};
  if (toolWhich.probabilities) {
    for (const [toolName, p] of Object.entries(toolWhich.probabilities as Record<string, number>)) {
      if (toolName === NO_SKILL || !toolsCatalog[toolName]) continue;
      if (selectedTools.includes(toolName)) continue;
      if (p >= thresholds.toolTail) {
        if (toolsCatalog[toolName].risk === "read") {
          selectedTools.push(toolName);
          why.push(`${toolName} added from ranking tail (p=${p.toFixed(2)})`);
        } else {
          why.push(`${toolName} ranked high (p=${p.toFixed(2)}) but risk is ${toolsCatalog[toolName].risk}; held back`);
        }
      }
    }
  }

  // 3. Skill Selection with 4 Gates
  const gate = computeGateScore(answers);
  const skillAns = answers["skill::which"];
  let skill: string | null = null;

  if (skillAns && skillAns.choice && skillAns.choice !== NO_SKILL) {
    const confidence = skillAns.confidence ?? 0;
    if (gate.score < thresholds.gate) {
      why.push(`gate score ${gate.score.toFixed(2)} below ${thresholds.gate}; skill "${skillAns.choice}" suppressed`);
    } else if (confidence < thresholds.skillConfidence) {
      why.push(`skill "${skillAns.choice}" confidence ${confidence.toFixed(2)} below ${thresholds.skillConfidence}`);
    } else {
      skill = skillAns.choice;
      why.push(`skill "${skill}" selected (confidence ${confidence.toFixed(2)}, gate ${gate.score.toFixed(2)})`);
    }
  }

  const workShape = inferWorkShapeFromAnswers(answers, diffLevel, scopeLevel, gate.score);
  const delegation = resolveRouteDelegation(workShape, options);
  why.push(
    delegation.mode === "direct"
      ? `work shape ${workShape} -> direct inline`
      : `work shape ${workShape} -> delegate ${delegation.tier} (${delegation.target.client}/${delegation.target.model} ${delegation.target.effort}${delegation.pinned ? ", pinned" : ""})`,
  );

  return {
    tier,
    model,
    effort,
    tools: selectedTools,
    skill,
    why,
    gateScore: gate.score,
    workShape,
    delegation,
  };
}
