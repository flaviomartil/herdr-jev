const STAGE_EFFORTS = ["standard", "high", "xhigh"] as const;
type StageEffort = typeof STAGE_EFFORTS[number];

export interface DelegationInput {
  model?: string;
  availableModels?: string[];
  role?: "advisor" | "executor" | "reviewer";
  complexity?: string;
  effort?: string;
  availableClients?: string[];
  execution?: boolean;
}

export type HarnessStage = { model: string; client?: string; cliModel?: string; effort?: StageEffort };

export type HarnessDecision = { mode: "direct"; reason: string } | {
  mode: "delegate";
  profile: { id: string; client: string; advisor: string; route?: string; executor: HarnessStage; reviewer: HarnessStage };
  consult?: HarnessStage;
};

function validStage(value: any): boolean {
  return Boolean(value) && typeof value === "object" && typeof value.model === "string" && value.model.length > 0
    && (value.cliModel === undefined || typeof value.cliModel === "string")
    && (value.client === undefined || typeof value.client === "string" && value.client.length > 0) && (value.effort === undefined || STAGE_EFFORTS.includes(value.effort));
}

export function parseDecision(value: any): HarnessDecision | null {
  if (!value || typeof value !== "object") return null;
  if (value.mode === "direct") return { mode: "direct", reason: typeof value.reason === "string" ? value.reason : "unspecified" };
  const profile = value.profile;
  if (value.mode === "delegate" && profile && typeof profile === "object" && typeof profile.id === "string" && typeof profile.client === "string"
    && typeof profile.advisor === "string" && (profile.route === undefined || typeof profile.route === "string")
    && validStage(profile.executor) && validStage(profile.reviewer)) {
    const { consult, ...decision } = value;
    return (validStage(consult) ? { ...decision, consult } : decision) as HarnessDecision;
  }
  return null;
}
