import { resolveTypeSafeApiKey } from "./client.js";
import { assertSafeState, DEFAULT_JEV_MODEL, getResolvedDeadlineMs } from "./jev-client.js";
import { normalizeRoleToTier, type CanonicalTier, type RoleKind, type ReasoningEffort } from "../types/index.js";

const TYPESAFE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";

const VALID_TIERS = new Set(["frontier", "workhorse", "lightweight"]);
const VALID_EFFORTS = new Set<ReasoningEffort>(["standard", "high", "xhigh", "max"]);

export interface ModelClassificationResult {
  modelName: string;
  client: string;
  role: CanonicalTier;
  tier: "frontier" | "workhorse" | "lightweight";
  effort: ReasoningEffort;
  replacePrimary: boolean;
  confidence: number;
  rationale: string;
  latencyMs: number;
}

export interface ModelClassifierOptions {
  timeoutMs?: number;
  fetch?: typeof fetch;
}

function normalizeClassifiedRole(raw?: string): CanonicalTier {
  if (!raw || typeof raw !== "string") return "implementer";
  return normalizeRoleToTier(raw as RoleKind);
}

function normalizeClassifiedEffort(raw: string | undefined, role: CanonicalTier): ReasoningEffort {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "medium") return "standard";
    if (VALID_EFFORTS.has(lower as ReasoningEffort)) return lower as ReasoningEffort;
  }
  if (role === "advisor") return "max";
  if (role === "reviewer") return "high";
  return "xhigh";
}

export async function classifyModelWithJev(
  client: string,
  modelName: string,
  apiKey?: string | null,
  options: ModelClassifierOptions = {},
): Promise<ModelClassificationResult> {
  const resolvedKey = apiKey ?? resolveTypeSafeApiKey();
  const startTime = Date.now();

  if (!resolvedKey) {
    return createDeterministicModelFallback(client, modelName, Date.now() - startTime);
  }

  const payload = {
    state: `You are the model evaluator for an AI development harness. A new LLM model named "${modelName}" has been detected for the client "${client}". Evaluate its naming conventions, architecture tier, and provider patterns to determine its optimal role in an autonomous 4-tier software development pipeline.`,
    model: process.env.TYPESAFE_DEFAULT_MODEL ?? DEFAULT_JEV_MODEL,
    questions: {
      optimal_role: {
        type: "choice",
        instructions: "What is the optimal role for this model in a 4-tier multi-model software development harness?",
        criteria: {
          advisor: "High-level architectural reasoning, strategic design, planning, and task breakdown.",
          reviewer: "Independent code critique, bug finding, invariant checking, and contract verification.",
          implementer: "Core code generation, feature development, heavy refactoring, and test writing.",
          bulk: "High-throughput codebase exploration, parallel fan-out, summarization, and mechanical edits.",
        },
      },
      tier: {
        type: "choice",
        instructions: "What capability tier does this model belong to based on provider naming conventions?",
        criteria: {
          frontier: "Flagship top-tier reasoning model (e.g. Fable, Opus, Astra, Sol, Orchestrator, Carbon, K3.1 Pro).",
          workhorse: "High-speed high-accuracy balanced model (e.g. Sonnet, Terra, Neon, Kimi-for-Coding).",
          lightweight: "Ultra-fast low-cost model for bulk parallel work (e.g. Haiku, Luna, Hydrogen, Highspeed, Flash Lite, Mini, Nano).",
        },
      },
      recommended_effort: {
        type: "choice",
        instructions: "What reasoning effort level should be default for this model?",
        criteria: {
          standard: "Standard baseline inference with low reasoning overhead.",
          high: "High reasoning effort for complex validation, review, and debugging.",
          xhigh: "Extra-high reasoning effort for thorough implementation and parallel bulk execution.",
          max: "Maximum reasoning effort for frontier architectural planning and critical invariants.",
        },
      },
      replace_primary: {
        type: "noul",
        instructions: "Does this model appear to be a newer flagship generation that should become the new primary default in its role, pushing older models down the fallback chain?",
      },
    },
  };

  try {
    assertSafeState({ state: payload.state, client, modelName });
  } catch {
    return createDeterministicModelFallback(client, modelName, Date.now() - startTime);
  }

  const timeoutMs = options.timeoutMs ?? Math.max(getResolvedDeadlineMs(), 5000);
  const fetchImpl = options.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(TYPESAFE_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resolvedKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const latencyMs = Date.now() - startTime;
    if (!response.ok) {
      return createDeterministicModelFallback(client, modelName, latencyMs);
    }

    const data = (await response.json()) as {
      answers?: {
        optimal_role?: { choice?: string; confidence?: number };
        tier?: { choice?: string; confidence?: number };
        recommended_effort?: { choice?: string; confidence?: number };
        replace_primary?: { noul?: number };
      };
    };

    const answers = data?.answers;
    if (!answers) {
      return createDeterministicModelFallback(client, modelName, latencyMs);
    }

    const role = normalizeClassifiedRole(answers.optimal_role?.choice);
    const rawTier = answers.tier?.choice ?? "workhorse";
    const tier = (VALID_TIERS.has(rawTier) ? rawTier : "workhorse") as "frontier" | "workhorse" | "lightweight";
    const effort = normalizeClassifiedEffort(answers.recommended_effort?.choice, role);
    const replacePrimary = (answers.replace_primary?.noul ?? 0) > 0.5;
    const confidence = answers.optimal_role?.confidence ?? 0.85;

    return {
      modelName,
      client,
      role,
      tier,
      effort,
      replacePrimary,
      confidence,
      rationale: `TypeSafe Jev identified ${modelName} as ${tier} ${role} (effort: ${effort}, promote to primary: ${replacePrimary})`,
      latencyMs,
    };
  } catch {
    return createDeterministicModelFallback(client, modelName, Date.now() - startTime);
  } finally {
    clearTimeout(timer);
  }
}

export function classifyModelOffline(client: string, modelName: string): ModelClassificationResult {
  return createDeterministicModelFallback(client, modelName, 0);
}

export function createDeterministicModelFallback(
  client: string,
  modelName: string,
  latencyMs: number,
): ModelClassificationResult {
  const lower = modelName.toLowerCase();
  const isAdvisor =
    lower.includes("fable")
    || lower.includes("astra")
    || lower.includes("orchestrator")
    || lower.includes("k3.1-pro")
    || lower.includes("think")
    || lower.includes("plan");
  const isReviewer =
    lower.includes("opus")
    || lower.includes("sol")
    || lower.includes("carbon")
    || lower.includes("audit")
    || lower.includes("critic")
    || lower.includes("review");
  const isBulk =
    lower.includes("haiku")
    || lower.includes("luna")
    || lower.includes("hydrogen")
    || lower.includes("highspeed")
    || lower.includes("lite")
    || lower.includes("mini")
    || lower.includes("nano")
    || lower.includes("fast");

  const role: CanonicalTier = isAdvisor
    ? "advisor"
    : isReviewer
      ? "reviewer"
      : isBulk
        ? "bulk"
        : "implementer";

  const tier: "frontier" | "workhorse" | "lightweight" =
    isAdvisor || isReviewer || lower.includes("ultra") || lower.includes("max")
      ? "frontier"
      : isBulk
        ? "lightweight"
        : "workhorse";

  const effort: ReasoningEffort =
    role === "advisor"
      ? "max"
      : role === "reviewer"
        ? "high"
        : "xhigh";

  return {
    modelName,
    client,
    role,
    tier,
    effort,
    replacePrimary:
      lower.includes("v2")
      || lower.includes("new")
      || /(?:^|[-_.])(?:5\.5|5-5|6(?:\.\d+)?|4-|k3\.1)(?:$|[-_.])/.test(lower)
      || lower.includes("latest"),
    confidence: 0.65,
    rationale: `Deterministic heuristic classified ${modelName} as ${tier} ${role}`,
    latencyMs,
  };
}
