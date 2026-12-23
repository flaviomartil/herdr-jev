export type BaseClientKind = "claude" | "codex" | "antigravity" | "cursor" | "opencode" | "kimi" | "kiro";
export type ClientKind = BaseClientKind | (string & {});

export type TaskComplexity = "trivial" | "routine" | "moderate" | "architectural";

export type ReasoningEffort = "standard" | "high" | "xhigh" | "max";

export const CANONICAL_TIERS = ["advisor", "reviewer", "implementer", "bulk"] as const;
export type CanonicalTier = (typeof CANONICAL_TIERS)[number];

export const CORE_ROLE_KINDS = ["advisor", "implementer", "reviewer", "researcher", "reader"] as const;
export const ROLE_KINDS = ["advisor", "implementer", "reviewer", "researcher", "reader", "bulk"] as const;
export type RoleKind = (typeof ROLE_KINDS)[number];

export function normalizeRoleToTier(role: RoleKind | string): CanonicalTier {
  const normalized = role.trim().toLowerCase();
  if (normalized === "advisor" || normalized === "architect" || normalized === "consult" || normalized === "architecture") {
    return "advisor";
  }
  if (normalized === "reviewer" || normalized === "review") {
    return "reviewer";
  }
  if (normalized === "implementer" || normalized === "executor" || normalized === "feature" || normalized === "fix") {
    return "implementer";
  }
  return "bulk";
}

export interface TriageDecision {
  complexity: TaskComplexity;
  confidence: number;
  needsResearch: boolean;
  effort: ReasoningEffort;
  recommendedPipeline: "direct" | "triad";
  latencyMs: number;
  rawAnswers: Record<string, unknown>;
}

export interface StageSpec {
  role: RoleKind;
  model: string;
  effort: ReasoningEffort;
  extraFlags: string[];
  description: string;
  client?: ClientKind;
  cliModel?: string;
  account?: string;
  allExhausted?: boolean;
  capabilityLaunch?: {
    flags: string[];
    env?: Record<string, string>;
    notes?: string[];
    presetPermission?: "ask";
    slimCleanup?: string;
  };
}

export interface PipelinePlan {
  task: string;
  client: ClientKind;
  triage: TriageDecision;
  stages: StageSpec[];
  spawnResearchSubagent: boolean;
  autoImprovement: boolean;
  delegation?: import("../harness/bridge.js").HarnessDecision;
  executionStages?: StageSpec[];
  consultStage?: StageSpec;
  routing?: { complexity: TaskComplexity; effort: ReasoningEffort; availableClients: string[] };
}

export interface HerdrCommandResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}
