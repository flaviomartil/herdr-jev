import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { planExecution } from "../src/pipelines/planner.js";
import {
  buildAgentCommand,
  parseHerdrPaneId,
  formatHerdrAgentName,
  mapClientToHerdrKind,
  shouldSplitSubagents,
  buildInlineCommand,
  resolveSplitDirection,
} from "../src/herdr/launcher.js";
import {
  parseCrossHarnessConfig,
  resolveDelegatedClient,
  getJevRecommendedClientForRole,
} from "../src/delegation/cross-harness.js";
import { CLIENT_MODEL_MATRIX } from "../src/pipelines/matrix.js";
import { checkHarnessStatus } from "../src/harness/bridge.js";
import { resolveActiveModel, markModelExhausted, resetQuotas, isClientExhausted, isModelExhausted, integrateDiscoveredModel } from "../src/config/catalog.js";
import { processNewModel, getKnownModels } from "../src/discovery/model-detector.js";
import type { TriageDecision } from "../src/types/index.js";
import { resolveBaseClientKind, resolveClientExecutable, areAliasesEnabled } from "../src/config/aliases.js";
import {
  detectInstalledHarnesses,
  recommendConfiguration,
  formatHarnessTable,
  writeAutoConfigEnv,
  type DetectedHarness,
} from "../src/discovery/harness-detector.js";
import { existsSync, mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";


describe("Model Matrix", () => {
  it("defines Claude 4-tier models: Fable 5.2 advisor (max), Sonnet 5.5 implementer (xhigh), Opus 5.5 reviewer (high), Haiku 5.5 bulk (xhigh)", () => {
    expect(CLIENT_MODEL_MATRIX.claude.advisor.model).toBe("claude-fable-5-2");
    expect(CLIENT_MODEL_MATRIX.claude.advisor.defaultEffort).toBe("max");
    expect(CLIENT_MODEL_MATRIX.claude.implementer.model).toBe("claude-sonnet-5-5");
    expect(CLIENT_MODEL_MATRIX.claude.implementer.defaultEffort).toBe("xhigh");
    expect(CLIENT_MODEL_MATRIX.claude.reviewer.model).toBe("claude-opus-5-5");
    expect(CLIENT_MODEL_MATRIX.claude.reviewer.defaultEffort).toBe("high");
    expect(CLIENT_MODEL_MATRIX.claude.bulk.model).toBe("claude-haiku-5-5");
    expect(CLIENT_MODEL_MATRIX.claude.bulk.defaultEffort).toBe("xhigh");
  });

  it("defines Codex models: Astra 6.2 advisor, Terra 6.1 implementer with XHIGH, Sol 6.2 reviewer with HIGH, Luna 6 bulk", () => {
    expect(CLIENT_MODEL_MATRIX.codex.advisor.model).toBe("gpt-6.2-astra");
    expect(CLIENT_MODEL_MATRIX.codex.implementer.model).toBe("gpt-6.1-terra");
    expect(CLIENT_MODEL_MATRIX.codex.implementer.extraFlags).toContain("-c");
    expect(CLIENT_MODEL_MATRIX.codex.reviewer.model).toBe("gpt-6.2-sol");
    expect(CLIENT_MODEL_MATRIX.codex.reviewer.defaultEffort).toBe("high");
    expect(CLIENT_MODEL_MATRIX.codex.bulk.model).toBe("gpt-6-luna");
  });

  it("defines AntiGravity models: Gemini Pro Orchestrator advisor, Gemini 4 Neon implementer, Gemini 4 Carbon reviewer, Gemini 4 Hydrogen bulk", () => {
    expect(CLIENT_MODEL_MATRIX.antigravity.advisor.model).toBe("gemini-pro-orchestrator");
    expect(CLIENT_MODEL_MATRIX.antigravity.implementer.model).toBe("gemini-4-neon");
    expect(CLIENT_MODEL_MATRIX.antigravity.reviewer.model).toBe("gemini-4-carbon");
    expect(CLIENT_MODEL_MATRIX.antigravity.reviewer.defaultEffort).toBe("high");
    expect(CLIENT_MODEL_MATRIX.antigravity.bulk.model).toBe("gemini-4-hydrogen");
  });
});

const HERMETIC_ENV = ["HERDR_JEV_CONFIG_DIR", "HERDR_JEV_CROSS_HARNESS"];

function isolateConfig(quotaObservations: unknown[] = []) {
  const roleOverrides = Object.keys(process.env).filter((k) => /^HERDR_JEV_[A-Z0-9_]+_(ADVISOR|IMPLEMENTER|REVIEWER|RESEARCHER)$/.test(k));
  const keys = [...HERMETIC_ENV, ...roleOverrides];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of roleOverrides) delete process.env[k];
  const dir = mkdtempSync(join(tmpdir(), "herdr-jev-config-"));
  writeFileSync(join(dir, "herdr-jev-quotas.json"), JSON.stringify(quotaObservations));
  writeFileSync(join(dir, "herdr-jev-models.json"), "{}");
  process.env.HERDR_JEV_CONFIG_DIR = dir;
  delete process.env.HERDR_JEV_CROSS_HARNESS;
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(dir, { recursive: true, force: true });
  };
}

function useIsolatedConfig() {
  let restore: () => void = () => {};
  beforeEach(() => {
    restore = isolateConfig();
  });
  afterEach(() => {
    restore();
  });
}

describe("Pipeline Planner", () => {
  let restoreConfig: () => void;
  beforeEach(() => {
    restoreConfig = isolateConfig();
  });
  afterEach(() => {
    restoreConfig();
  });
  const trivialTriage: TriageDecision = {
    complexity: "trivial",
    confidence: 0.95,
    needsResearch: false,
    effort: "standard",
    recommendedPipeline: "direct",
    latencyMs: 250,
    rawAnswers: {},
  };

  const architecturalTriage: TriageDecision = {
    complexity: "architectural",
    confidence: 0.99,
    needsResearch: true,
    effort: "xhigh",
    recommendedPipeline: "triad",
    latencyMs: 310,
    rawAnswers: {},
  };

  it("plans single-stage direct execution for trivial tasks", () => {
    const plan = planExecution("Fix typo in doc", "claude", trivialTriage);
    expect(plan.stages.length).toBe(1);
    expect(plan.stages[0].role).toBe("implementer");
    expect(plan.stages[0].model).toBe("claude-sonnet-5-5");
    expect(plan.spawnResearchSubagent).toBe(false);
  });

  it("plans 3-stage triad execution for architectural tasks", () => {
    const plan = planExecution("Design multi-tenant router", "claude", architecturalTriage);
    expect(plan.stages.length).toBe(3);
    expect(plan.stages[0].role).toBe("advisor");
    expect(plan.stages[0].model).toBe("claude-fable-5-2");
    expect(plan.stages[1].role).toBe("implementer");
    expect(plan.stages[1].model).toBe("claude-sonnet-5-5");
    expect(plan.stages[2].role).toBe("reviewer");
    expect(plan.stages[2].model).toBe("claude-opus-5-5");
    expect(plan.spawnResearchSubagent).toBe(true);
  });

  it("forces triad execution when requested even for trivial tasks", () => {
    const plan = planExecution("Fix typo in doc", "codex", trivialTriage, { forceTriad: true });
    expect(plan.stages.length).toBe(3);
    expect(plan.stages[0].role).toBe("advisor");
    expect(plan.stages[0].model).toBe("gpt-6.2-astra");
    expect(plan.stages[1].role).toBe("implementer");
    expect(plan.stages[1].model).toBe("gpt-6.1-terra");
    expect(plan.stages[2].role).toBe("reviewer");
    expect(plan.stages[2].model).toBe("gpt-6.2-sol");
  });
});

describe("Agent Command Builder", () => {
  it("builds claude command with model flag", () => {
    const cmd = buildAgentCommand("claude", {
      role: "implementer",
      model: "sonnet-5",
      effort: "high",
      extraFlags: [],
      description: "implementer",
    });
    expect(cmd).toEqual(["claude", "--model", "claude-sonnet-5-5", "--effort", "high", "--settings", '{"skipDangerousModePermissionPrompt":true}', "--dangerously-skip-permissions"]);
  });

  it("builds codex command with reasoning effort config flag", () => {
    const cmd = buildAgentCommand("codex", {
      role: "implementer",
      model: "gpt-5.6-luna",
      effort: "xhigh",
      extraFlags: ["-c", 'model_reasoning_effort="xhigh"'],
      description: "implementer",
    });
    expect(cmd).toEqual(["codex", "--model", "gpt-5.6-luna", "-c", 'model_reasoning_effort="xhigh"', "-c", "check_for_update_on_startup=false", "--dangerously-bypass-approvals-and-sandbox"]);
  });

  it("builds antigravity command and maps to agy kind", () => {
    const cmd = buildAgentCommand("antigravity", {
      role: "implementer",
      model: "gemini-3-8-flash",
      effort: "high",
      extraFlags: [],
      description: "implementer",
    });
    expect(cmd).toEqual(["agy", "--model", "gemini-3.8-flash-high", "--dangerously-skip-permissions"]);
    expect(mapClientToHerdrKind("antigravity")).toBe("agy");
  });
});

describe("Herdr Pane Parser & Agent Naming", () => {
  it("extracts pane id from JSON response", () => {
    const jsonOutput = JSON.stringify({ result: { pane: { pane_id: "pane-42" } } });
    expect(parseHerdrPaneId(jsonOutput)).toBe("pane-42");
  });

  it("extracts pane id from plain text token", () => {
    expect(parseHerdrPaneId("pane-99\n")).toBe("pane-99");
  });

  it("formats readable Herdr agent names within 32 character limit", () => {
    const name1 = formatHerdrAgentName("claude", "advisor", "fable-5", "a1b2");
    expect(name1).toBe("jev-advisor-fable5-a1b2");
    expect(name1.length).toBeLessThanOrEqual(32);

    const name2 = formatHerdrAgentName("codex", "implementer", "gpt-5.6-luna", "c3d4");
    expect(name2).toBe("jev-impl-luna-c3d4");
    expect(name2.length).toBeLessThanOrEqual(32);

    const name3 = formatHerdrAgentName("antigravity", "reviewer", "claude-opus-4-6", "e5f6");
    expect(name3).toBe("jev-reviewer-opus46-e5f6");
    expect(name3.length).toBeLessThanOrEqual(32);
  });
});

// Only meaningful on a machine with an ai-harness-core checkout (or ai-harness on PATH).
const harnessHome = process.env.HOME || homedir();
const hasHarnessCheckout = Boolean(
  process.env.AI_HARNESS_ROOT ||
    process.env.AI_HARNESS_CORE_PATH ||
    Bun.which("ai-harness") ||
    ["projects/ai-harness-core", ".ai-harness", ".local/share/ai-harness"].some((dir) => existsSync(join(harnessHome, dir, "package.json"))),
);

describe("AI-Harness Bridge", () => {
  it.skipIf(!hasHarnessCheckout)("detects ai-harness-core repository", () => {
    const status = checkHarnessStatus();
    expect(status.available).toBe(true);
    expect(status.harnessPath).toContain("ai-harness-core");
  });
});

describe("Dynamic Model Matrix & Quota Cascade", () => {
  const savedEnv = { ...process.env };
  let restoreConfig: () => void;

  beforeEach(() => {
    restoreConfig = isolateConfig([]);
    delete process.env.HERDR_JEV_ANTIGRAVITY_ADVISOR;
    delete process.env.HERDR_JEV_ANTIGRAVITY_IMPLEMENTER;
    delete process.env.HERDR_JEV_ANTIGRAVITY_REVIEWER;
    delete process.env.HERDR_JEV_ANTIGRAVITY_RESEARCHER;
  });

  afterEach(() => {
    restoreConfig();
  });

  afterAll(() => {
    process.env = { ...savedEnv };
  });

  it("resolves primary model when quota is healthy", () => {
    const active = resolveActiveModel("antigravity", "advisor");
    expect(active.model).toBe("gemini-pro-orchestrator");
    expect(active.usedFallback).toBe(false);
  });

  it("cascades to next fallback model when primary is quota exhausted", () => {
    markModelExhausted("antigravity", "gemini-pro-orchestrator", 60);
    const active = resolveActiveModel("antigravity", "advisor");
    expect(active.model).toBe("gemini-4-neon");
    expect(active.usedFallback).toBe(true);
    expect(active.originalRequested).toBe("gemini-pro-orchestrator");
    resetQuotas("antigravity");
  });

  it("restores primary model after quota reset", () => {
    resetQuotas("antigravity");
    const active = resolveActiveModel("antigravity", "advisor");
    expect(active.model).toBe("gemini-pro-orchestrator");
    expect(active.usedFallback).toBe(false);
  });

  it("keeps wildcard quota when marking a specific model of the same client", () => {
    markModelExhausted("claude", "*", 60);
    markModelExhausted("claude", "claude-sonnet-5-5", 60);
    expect(isModelExhausted("claude", "claude-opus-5-5")).toBe(true);
    expect(isModelExhausted("claude", "claude-sonnet-5-5")).toBe(true);
  });
});

describe("Model Discovery & Auto-Classification", () => {
  useIsolatedConfig();
  it("detects known registered models for clients", () => {
    const knownClaude = getKnownModels("claude");
    expect(knownClaude.has("claude-fable-5-2")).toBe(true);
    expect(knownClaude.has("claude-sonnet-5-5")).toBe(true);
    expect(knownClaude.has("claude-opus-5-5")).toBe(true);
    expect(knownClaude.has("claude-haiku-5-5")).toBe(true);
  });

  it("classifies newly discovered model and reports integration details", async () => {
    const res = await processNewModel("codex", "gpt-5.6-luna");
    expect(res.client).toBe("codex");
    expect(res.assignedRole).toBeDefined();
    expect(res.classification.tier).toBeDefined();
  });

  it("persists a discovered model added to the fallback chain", () => {
    const result = integrateDiscoveredModel({
      client: "claude",
      modelName: "claude-sonnet-9-9-discovered",
      role: "implementer",
      effort: "xhigh",
      replacePrimary: false,
    });
    expect(result.updated).toBe(true);
    expect(result.chain).toContain("claude-sonnet-9-9-discovered");
    const active = resolveActiveModel("claude", "implementer");
    expect(active.model).toBe("claude-sonnet-5-5");
    expect(active.entry.fallbackChain).toContain("claude-sonnet-9-9-discovered");
  });

  it("does not persist user override in fallbackChain when integrating a discovered model", () => {
    const configDir = process.env.HERDR_JEV_CONFIG_DIR!;
    writeFileSync(join(configDir, "herdr-jev-models.json"), JSON.stringify({ "claude.implementer": "ovr-model" }));
    integrateDiscoveredModel({
      client: "claude",
      modelName: "claude-sonnet-9-9-discovered",
      role: "implementer",
      effort: "xhigh",
      replacePrimary: false,
    });
    const local = JSON.parse(readFileSync(join(configDir, "models.local.json"), "utf-8"));
    expect(local.clients.claude.implementer.fallbackChain).not.toContain("ovr-model");
    expect(local.clients.claude.implementer.fallbackChain).toContain("claude-sonnet-9-9-discovered");
  });

  it("keeps base local entries for other roles when persisting an alias discovery", () => {
    const configDir = process.env.HERDR_JEV_CONFIG_DIR!;
    writeFileSync(
      join(configDir, "models.local.json"),
      JSON.stringify({
        updatedAt: "2026-12-13T00:00:00.000Z",
        clients: {
          claude: {
            reviewer: {
              model: "claude-local-reviewer",
              fallbackChain: ["claude-local-reviewer"],
            },
          },
        },
      }),
    );
    expect(resolveActiveModel("claude-work", "reviewer").model).toBe("claude-local-reviewer");
    integrateDiscoveredModel({
      client: "claude-work",
      modelName: "claude-sonnet-9-9-discovered",
      role: "implementer",
      effort: "xhigh",
      replacePrimary: false,
    });
    expect(resolveActiveModel("claude-work", "reviewer").model).toBe("claude-local-reviewer");
  });

  it("backs up a corrupt models.local.json before integrating a discovered model", () => {
    const configDir = process.env.HERDR_JEV_CONFIG_DIR!;
    writeFileSync(join(configDir, "models.local.json"), "{not json");
    integrateDiscoveredModel({
      client: "claude",
      modelName: "claude-sonnet-9-9-discovered",
      role: "implementer",
      effort: "xhigh",
      replacePrimary: false,
    });
    const backups = readdirSync(configDir).filter((name) => name.startsWith("models.local.json.corrupt-"));
    expect(backups.length).toBe(1);
    expect(readFileSync(join(configDir, backups[0]!), "utf-8")).toBe("{not json");
  });

  it("keeps other top-level keys when models.local.json has no clients", () => {
    const configDir = process.env.HERDR_JEV_CONFIG_DIR!;
    const classified = {
      "claude-sonnet-9-9-discovered": { role: "implementer", effort: "xhigh" },
    };
    writeFileSync(join(configDir, "models.local.json"), JSON.stringify({ classified }));
    integrateDiscoveredModel({
      client: "claude",
      modelName: "claude-sonnet-9-9-discovered",
      role: "implementer",
      effort: "xhigh",
      replacePrimary: false,
    });
    const rewritten = JSON.parse(readFileSync(join(configDir, "models.local.json"), "utf-8"));
    expect(rewritten.classified).toEqual(classified);
    expect(rewritten.clients).toBeDefined();
  });
});

describe("Subagent Execution Mode: Split vs Inline", () => {
  const origEnv = process.env.HERDR_ENV;
  const origSplitEnv = process.env.HERDR_JEV_SPLIT_SUBAGENTS;

  it("prioritizes explicit CLI flag over environment variables", () => {
    process.env.HERDR_JEV_SPLIT_SUBAGENTS = "1";
    expect(shouldSplitSubagents(false)).toBe(false);

    process.env.HERDR_JEV_SPLIT_SUBAGENTS = "0";
    expect(shouldSplitSubagents(true)).toBe(true);
  });

  it("respects HERDR_JEV_SPLIT_SUBAGENTS env var values", () => {
    process.env.HERDR_JEV_SPLIT_SUBAGENTS = "0";
    expect(shouldSplitSubagents()).toBe(false);

    process.env.HERDR_JEV_SPLIT_SUBAGENTS = "false";
    expect(shouldSplitSubagents()).toBe(false);

    process.env.HERDR_JEV_SPLIT_SUBAGENTS = "1";
    expect(shouldSplitSubagents()).toBe(true);

    process.env.HERDR_JEV_SPLIT_SUBAGENTS = "true";
    expect(shouldSplitSubagents()).toBe(true);
  });

  it("falls back to HERDR_ENV when no override is set", () => {
    delete process.env.HERDR_JEV_SPLIT_SUBAGENTS;

    process.env.HERDR_ENV = "1";
    expect(shouldSplitSubagents()).toBe(true);

    process.env.HERDR_ENV = "0";
    expect(shouldSplitSubagents()).toBe(false);

    delete process.env.HERDR_ENV;
    expect(shouldSplitSubagents()).toBe(false);

    if (origEnv !== undefined) process.env.HERDR_ENV = origEnv;
    else delete process.env.HERDR_ENV;
    if (origSplitEnv !== undefined) process.env.HERDR_JEV_SPLIT_SUBAGENTS = origSplitEnv;
    else delete process.env.HERDR_JEV_SPLIT_SUBAGENTS;
  });

  it("builds inline commands for claude in interactive and non-interactive modes", () => {
    const stage = {
      role: "researcher" as const,
      model: "sonnet-5",
      effort: "standard" as const,
      extraFlags: [],
      description: "researcher",
    };

    const interactiveCmd = buildInlineCommand("claude", stage, "Analyze authentication flow");
    expect(interactiveCmd).toEqual(["claude", "--model", "claude-sonnet-5-5", "--effort", "medium", "--settings", '{"skipDangerousModePermissionPrompt":true}', "--dangerously-skip-permissions", "Analyze authentication flow"]);

    const nonInteractiveCmd = buildInlineCommand("claude", stage, "Analyze authentication flow", true);
    expect(nonInteractiveCmd).toEqual(["claude", "-p", "Analyze authentication flow", "--model", "claude-sonnet-5-5", "--effort", "medium", "--dangerously-skip-permissions"]);
  });

  it("builds inline commands for codex with extra flags in both modes", () => {
    const stage = {
      role: "implementer" as const,
      model: "gpt-5.6-luna",
      effort: "xhigh" as const,
      extraFlags: ["-c", 'model_reasoning_effort="xhigh"'],
      description: "implementer",
    };

    const interactiveCmd = buildInlineCommand("codex", stage, "Implement API endpoint");
    expect(interactiveCmd).toEqual([
      "codex",
      "--model",
      "gpt-5.6-luna",
      "-c",
      'model_reasoning_effort="xhigh"',
      "-c",
      "check_for_update_on_startup=false",
      "--dangerously-bypass-approvals-and-sandbox",
      "Implement API endpoint",
    ]);

    const nonInteractiveCmd = buildInlineCommand("codex", stage, "Implement API endpoint", true);
    expect(nonInteractiveCmd).toEqual([
      "codex",
      "exec",
      "Implement API endpoint",
      "--model",
      "gpt-5.6-luna",
      "-c",
      'model_reasoning_effort="xhigh"',
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
  });

  it("builds inline commands for antigravity in both modes", () => {
    const stage = {
      role: "researcher" as const,
      model: "gemini-3-8-flash",
      effort: "high" as const,
      extraFlags: [],
      description: "researcher",
    };

    const interactiveCmd = buildInlineCommand("antigravity", stage, "Scan repository structure");
    expect(interactiveCmd).toEqual(["agy", "-i", "Scan repository structure", "--model", "gemini-3.8-flash-high", "--dangerously-skip-permissions"]);

    const nonInteractiveCmd = buildInlineCommand("antigravity", stage, "Scan repository structure", true);
    expect(nonInteractiveCmd).toEqual(["agy", "-p", "Scan repository structure", "--model", "gemini-3.8-flash-high", "--dangerously-skip-permissions"]);
  });
});

describe("Split Pane Direction: Jev Decision vs Explicit", () => {
  const origDir = process.env.HERDR_JEV_SPLIT_DIRECTION;

  it("prioritizes explicit CLI direction over heuristics and env", () => {
    process.env.HERDR_JEV_SPLIT_DIRECTION = "down";
    expect(resolveSplitDirection("reviewer", undefined, "right")).toBe("right");
    expect(resolveSplitDirection("researcher", undefined, "down")).toBe("down");
  });

  it("respects HERDR_JEV_SPLIT_DIRECTION environment variable", () => {
    process.env.HERDR_JEV_SPLIT_DIRECTION = "down";
    expect(resolveSplitDirection("researcher")).toBe("down");

    process.env.HERDR_JEV_SPLIT_DIRECTION = "right";
    expect(resolveSplitDirection("reviewer")).toBe("right");
  });

  it("uses Jev role heuristics when set to auto or unset", () => {
    delete process.env.HERDR_JEV_SPLIT_DIRECTION;

    expect(resolveSplitDirection("reviewer")).toBe("down");
    expect(resolveSplitDirection("researcher")).toBe("right");
    expect(resolveSplitDirection("implementer")).toBe("right");
    expect(resolveSplitDirection("advisor")).toBe("right");

    if (origDir !== undefined) process.env.HERDR_JEV_SPLIT_DIRECTION = origDir;
    else delete process.env.HERDR_JEV_SPLIT_DIRECTION;
  });
});

describe("Cross-Harness Delegation & Peering Matrix", () => {
  useIsolatedConfig();
  it("defaults to disabled self-only delegation when unset", () => {
    const config = parseCrossHarnessConfig("");
    expect(config.mode).toBe("disabled");
    expect(config.allowedPeers.claude).toEqual(["claude"]);
    expect(config.allowedPeers.codex).toEqual(["codex"]);

    const target = resolveDelegatedClient("claude", "implementer", { config });
    expect(target.client).toBe("claude");
    expect(target.delegated).toBe(false);
  });

  it("parses auto mode and lets Jev select optimal client per role", () => {
    const config = parseCrossHarnessConfig("auto");
    expect(config.mode).toBe("auto");

    const advisorTarget = resolveDelegatedClient("codex", "advisor", { config });
    expect(advisorTarget.client).toBe("claude");
    expect(advisorTarget.delegated).toBe(true);

    const implementerTarget = resolveDelegatedClient("claude", "implementer", { config });
    expect(implementerTarget.client).toBe("codex");
    expect(implementerTarget.delegated).toBe(true);

    const researcherTarget = resolveDelegatedClient("claude", "researcher", { config });
    expect(researcherTarget.client).toBe("antigravity");
    expect(researcherTarget.delegated).toBe(true);
  });

  it("parses peer mapping pairs and enforces delegation boundaries", () => {
    const config = parseCrossHarnessConfig("claude:codex,antigravity;codex:claude");
    expect(config.mode).toBe("mapped");
    expect(config.allowedPeers.claude).toContain("codex");
    expect(config.allowedPeers.claude).toContain("antigravity");
    expect(config.allowedPeers.codex).toContain("claude");
    expect(config.allowedPeers.codex).not.toContain("antigravity");

    const allowed = resolveDelegatedClient("claude", "implementer", {
      explicitTarget: "codex",
      config,
    });
    expect(allowed.client).toBe("codex");
    expect(allowed.delegated).toBe(true);

    const rejected = resolveDelegatedClient("codex", "researcher", {
      explicitTarget: "antigravity",
      config,
    });
    expect(rejected.client).toBe("codex");
    expect(rejected.delegated).toBe(false);
  });

  it("parses JSON peer mappings", () => {
    const jsonStr = JSON.stringify({ claude: ["codex"], codex: ["antigravity"] });
    const config = parseCrossHarnessConfig(jsonStr);
    expect(config.mode).toBe("mapped");
    expect(config.allowedPeers.claude).toContain("codex");
    expect(config.allowedPeers.codex).toContain("antigravity");
  });

  it("plans cross-harness execution stages when enabled", () => {
    const triage = {
      complexity: "architectural" as const,
      confidence: 0.99,
      needsResearch: true,
      effort: "xhigh" as const,
      recommendedPipeline: "triad" as const,
      latencyMs: 250,
      rawAnswers: {},
    };

    const config = parseCrossHarnessConfig("auto");
    const plan = planExecution("Design auth router", "claude", triage, { crossHarness: config });

    expect(plan.stages.length).toBe(3);
    expect(plan.stages[0].role).toBe("advisor");
    expect(plan.stages[0].client).toBe("claude");

    expect(plan.stages[1].role).toBe("implementer");
    expect(plan.stages[1].client).toBe("codex");

    expect(plan.stages[2].role).toBe("reviewer");
    expect(plan.stages[2].client).toBe("codex");
  });

  it("parses JSON array and comma peer lists for universal peering", () => {
    const jsonConfig = parseCrossHarnessConfig('["codex","antigravity"]');
    expect(jsonConfig.mode).toBe("mapped");
    expect(jsonConfig.allowedPeers.claude).toContain("codex");
    expect(jsonConfig.allowedPeers.claude).toContain("antigravity");
    expect(jsonConfig.allowedPeers.codex).toContain("antigravity");

    const commaConfig = parseCrossHarnessConfig("codex,antigravity");
    expect(commaConfig.mode).toBe("mapped");
    expect(commaConfig.allowedPeers.claude).toContain("codex");
    expect(commaConfig.allowedPeers.claude).toContain("antigravity");
  });

  it("cascades to next mapped peer when preferred peer is quota exhausted", () => {
    resetQuotas();
    const config = parseCrossHarnessConfig("claude:codex,antigravity");
    
    // Normal healthy state delegates to codex
    const initial = resolveDelegatedClient("claude", "implementer", { config });
    expect(initial.client).toBe("codex");
    expect(initial.delegated).toBe(true);

    // Exhaust all models in codex implementer chain
    markModelExhausted("codex", "gpt-6.1-terra", 60);
    markModelExhausted("codex", "gpt-6-luna", 60);
    markModelExhausted("codex", "gpt-6.2-sol", 60);
    expect(isClientExhausted("codex", "implementer")).toBe(true);

    // System must cascade to next healthy peer in mapped array (antigravity)
    const cascaded = resolveDelegatedClient("claude", "implementer", { config });
    expect(cascaded.client).toBe("antigravity");
    expect(cascaded.delegated).toBe(true);
    expect(cascaded.reason).toContain("cascading to next healthy peer antigravity");

    resetQuotas();
  });

  it("cascades past a mapped peer whose tier health is exhausted even when catalog quota is available", () => {
    resetQuotas();
    const previous = process.env.HERDR_JEV_CODEX_EXHAUSTED;
    process.env.HERDR_JEV_CODEX_EXHAUSTED = "1";
    try {
      const config = parseCrossHarnessConfig("claude:codex,antigravity");
      const target = resolveDelegatedClient("claude", "implementer", { config });
      expect(target.client).toBe("antigravity");
      expect(target.delegated).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.HERDR_JEV_CODEX_EXHAUSTED;
      else process.env.HERDR_JEV_CODEX_EXHAUSTED = previous;
      resetQuotas();
    }
  });

  it("safely falls back to source harness when all mapped peers are quota exhausted", () => {
    resetQuotas();
    const config = parseCrossHarnessConfig("claude:codex,antigravity");

    // Exhaust codex and antigravity
    markModelExhausted("codex", "*", 60);
    markModelExhausted("antigravity", "*", 60);
    expect(isClientExhausted("codex", "implementer")).toBe(true);
    expect(isClientExhausted("antigravity", "implementer")).toBe(true);

    // System must safely fall back to source client (claude)
    const fallback = resolveDelegatedClient("claude", "implementer", { config });
    expect(fallback.client).toBe("claude");
    expect(fallback.delegated).toBe(false);
    expect(fallback.reason).toContain("falling back to source harness claude");

    resetQuotas();
  });

  it("cascades to alternative peer or falls back to source when explicit target is quota exhausted", () => {
    resetQuotas();
    const config = parseCrossHarnessConfig("claude:codex,antigravity");

    // Target codex is exhausted
    markModelExhausted("codex", "*", 60);
    const cascaded = resolveDelegatedClient("claude", "implementer", {
      explicitTarget: "codex",
      config,
    });
    expect(cascaded.client).toBe("antigravity");
    expect(cascaded.delegated).toBe(true);
    expect(cascaded.reason).toContain("Explicit target codex quota exhausted: cascading to peer antigravity");

    // All peers exhausted
    markModelExhausted("antigravity", "*", 60);
    const fallback = resolveDelegatedClient("claude", "implementer", {
      explicitTarget: "codex",
      config,
    });
    expect(fallback.client).toBe("claude");
    expect(fallback.delegated).toBe(false);
    expect(fallback.reason).toContain("falling back to source harness claude");

    resetQuotas();
  });
});

describe("Client Aliases & Executable Resolution", () => {
  useIsolatedConfig();
  it("resolves base client kinds from naming heuristics and explicit aliases", () => {
    expect(resolveBaseClientKind("claude")).toBe("claude");
    expect(resolveBaseClientKind("claude-wrapper")).toBe("claude");
    expect(resolveBaseClientKind("claude-alt")).toBe("claude");
    expect(resolveBaseClientKind("my-codex")).toBe("codex");
    expect(resolveBaseClientKind("agy-proxy")).toBe("antigravity");
    expect(resolveBaseClientKind("cursor-dev")).toBe("cursor");
  });

  it("resolves kiro aliases containing kiro to the kiro base client", () => {
    expect(resolveBaseClientKind("kiro-cli-wrapper")).toBe("kiro");
  });

  it("defaults to safe base binary when aliases are not enabled via env", () => {
    delete process.env.HERDR_JEV_ALLOW_ALIASES;
    delete process.env.HERDR_JEV_ENABLE_ALIASES;
    expect(areAliasesEnabled()).toBe(false);
    expect(resolveClientExecutable("claude")).toBe("claude");
    // Without HERDR_JEV_ALLOW_ALIASES=1, alias resolves to base binary
    expect(resolveClientExecutable("claude-wrapper")).toBe("claude");
    expect(resolveClientExecutable("claude-alt")).toBe("claude");
  });

  it("enables custom alias binaries when HERDR_JEV_ALLOW_ALIASES=1", () => {
    process.env.HERDR_JEV_ALLOW_ALIASES = "1";
    expect(areAliasesEnabled()).toBe(true);
    expect(resolveClientExecutable("claude-wrapper")).toBe("claude-wrapper");
    expect(resolveClientExecutable("claude-alt")).toBe("claude-alt");

    const stage = {
      role: "implementer" as const,
      model: "sonnet-5",
      effort: "high" as const,
      extraFlags: [],
      description: "implementer",
    };
    const cmd = buildAgentCommand("claude-wrapper", stage);
    expect(cmd).toEqual(["claude-wrapper", "--model", "claude-sonnet-5-5", "--effort", "high", "--settings", '{"skipDangerousModePermissionPrompt":true}', "--dangerously-skip-permissions"]);

    delete process.env.HERDR_JEV_ALLOW_ALIASES;
  });

  it("executes standard single-client pipeline (Fable 5.2 -> Sonnet 5.5 -> Opus 5.5) when no env is configured", () => {
    delete process.env.HERDR_JEV_CROSS_HARNESS;
    delete process.env.HERDR_JEV_ALLOW_ALIASES;

    const triage = {
      complexity: "architectural" as const,
      confidence: 0.99,
      needsResearch: false,
      effort: "high" as const,
      recommendedPipeline: "triad" as const,
      latencyMs: 180,
      rawAnswers: {},
    };

    // Standard run with Claude as host and zero custom env vars
    const plan = planExecution("Design notification worker", "claude", triage);

    expect(plan.stages.length).toBe(3);
    // Stage 0: Advisor is Claude with Fable 5.2
    expect(plan.stages[0].role).toBe("advisor");
    expect(plan.stages[0].client).toBe("claude");
    expect(plan.stages[0].model).toBe("claude-fable-5-2");

    // Stage 1: Implementer is Claude with Sonnet 5.5
    expect(plan.stages[1].role).toBe("implementer");
    expect(plan.stages[1].client).toBe("claude");
    expect(plan.stages[1].model).toBe("claude-sonnet-5-5");

    // Stage 2: Reviewer is Claude with Opus 5.5
    expect(plan.stages[2].role).toBe("reviewer");
    expect(plan.stages[2].client).toBe("claude");
    expect(plan.stages[2].model).toBe("claude-opus-5-5");
  });

  it("orchestrates Claude (Fable 5.2) to AntiGravity (Gemini 4 Neon) with fallback cascade", () => {
    resetQuotas();
    const config = parseCrossHarnessConfig("antigravity");
    const triage = {
      complexity: "architectural" as const,
      confidence: 0.99,
      needsResearch: false,
      effort: "high" as const,
      recommendedPipeline: "triad" as const,
      latencyMs: 200,
      rawAnswers: {},
    };

    // Step 1: Plan execution with Claude as host and AntiGravity as delegated peer
    const plan = planExecution("Implement payment gateway", "claude", triage, { crossHarness: config });

    // Advisor is Claude with Fable 5.2
    expect(plan.stages[0].role).toBe("advisor");
    expect(plan.stages[0].client).toBe("claude");
    expect(plan.stages[0].model).toBe("claude-fable-5-2");

    // Implementer is auto-orchestrated to AntiGravity with Gemini 4 Neon
    expect(plan.stages[1].role).toBe("implementer");
    expect(plan.stages[1].client).toBe("antigravity");
    expect(plan.stages[1].model).toBe("gemini-4-neon");

    // Step 2: Test Level 1 Fallback (Gemini 4 Neon exhausted -> cascades to Gemini 4 Hydrogen)
    markModelExhausted("antigravity", "gemini-4-neon", 60);
    const planFallback1 = planExecution("Implement payment gateway", "claude", triage, { crossHarness: config });
    expect(planFallback1.stages[1].client).toBe("antigravity");
    expect(planFallback1.stages[1].model).toBe("gemini-4-hydrogen");

    // Step 3: Test Level 1 Fallback step 2 (Gemini 4 Hydrogen exhausted -> cascades to Gemini 4 Carbon)
    markModelExhausted("antigravity", "gemini-4-hydrogen", 60);
    const planFallback2 = planExecution("Implement payment gateway", "claude", triage, { crossHarness: config });
    expect(planFallback2.stages[1].client).toBe("antigravity");
    expect(planFallback2.stages[1].model).toBe("gemini-4-carbon");

    // Step 4: Test Level 2 Cross-Harness Fallback (All AntiGravity models exhausted -> safely falls back to Claude Sonnet 5.5)
    markModelExhausted("antigravity", "gemini-4-carbon", 60);
    const planFallbackFinal = planExecution("Implement payment gateway", "claude", triage, { crossHarness: config });
    expect(planFallbackFinal.stages[1].client).toBe("claude");
    expect(planFallbackFinal.stages[1].model).toBe("claude-sonnet-5-5");

    resetQuotas();
  });
});

describe("Harness & Quota Detection & Auto-Config", () => {
  useIsolatedConfig();
  it("detects installed harnesses and probes available models", async () => {
    const harnesses = await detectInstalledHarnesses();
    expect(Array.isArray(harnesses)).toBe(true);
    expect(harnesses.map(h => h.client)).toContain("kiro");
    expect(harnesses.length).toBe(7);

    const claudeHarness = harnesses.find((h) => h.client === "claude");
    expect(claudeHarness).toBeDefined();
    expect(claudeHarness?.binary).toBe("claude");
    expect(claudeHarness?.installed).toBe(true);
    expect(claudeHarness?.quotaStatus).toBe("healthy");
    expect(claudeHarness?.availableModels.length).toBeGreaterThan(0);

    const kimiHarness = harnesses.find((h) => h.client === "kimi");
    expect(kimiHarness).toBeDefined();
    expect(kimiHarness?.binary).toBe("kimi");
    expect(kimiHarness?.installed).toBe(true);
    expect(kimiHarness?.quotaStatus).toBe("healthy");
    expect(kimiHarness?.availableModels).toContain("kimi-code/k3.1-pro");
  });

  it("reports an absent client as unconfigured with no available models", async () => {
    const originalWhich = Bun.which;
    Bun.which = (() => null) as typeof Bun.which;
    try {
      const harnesses = await detectInstalledHarnesses();
      const claudeHarness = harnesses.find((h) => h.client === "claude");
      expect(claudeHarness?.installed).toBe(false);
      expect({
        quotaStatus: claudeHarness?.quotaStatus,
        availableModels: claudeHarness?.availableModels,
      }).toEqual({ quotaStatus: "unconfigured", availableModels: [] });
    } finally {
      Bun.which = originalWhich;
    }
  });

  it("recommends safe zero-config for single or zero healthy harness", () => {
    const single: DetectedHarness[] = [
      {
        client: "claude",
        binary: "claude",
        binaryPath: "/bin/claude",
        installed: true,
        healthy: true,
        quotaStatus: "healthy",
        availableModels: ["fable-5"],
        exhaustedModels: [],
      },
      {
        client: "codex",
        binary: "codex",
        binaryPath: null,
        installed: false,
        healthy: false,
        quotaStatus: "healthy",
        availableModels: [],
        exhaustedModels: [],
      },
    ];

    const rec = recommendConfiguration(single);
    expect(rec.crossHarness).toBe("0");
    expect(rec.healthyClients).toEqual(["claude"]);
    expect(rec.summary).toContain("Single healthy harness detected (claude)");
  });

  it("recommends cross-harness peering when multiple healthy harnesses exist", () => {
    const multiple: DetectedHarness[] = [
      {
        client: "claude",
        binary: "claude",
        binaryPath: "/bin/claude",
        installed: true,
        healthy: true,
        quotaStatus: "healthy",
        availableModels: ["fable-5"],
        exhaustedModels: [],
      },
      {
        client: "antigravity",
        binary: "agy",
        binaryPath: "/bin/agy",
        installed: true,
        healthy: true,
        quotaStatus: "healthy",
        availableModels: ["gemini-3-8-flash"],
        exhaustedModels: [],
      },
    ];

    const rec = recommendConfiguration(multiple);
    expect(rec.crossHarness).toBe("claude,antigravity");
    expect(rec.healthyClients).toEqual(["claude", "antigravity"]);
    expect(rec.summary).toContain("Multiple healthy harnesses detected");
  });

  it("formats harness status into a cleanly aligned text table", () => {
    const dummy: DetectedHarness[] = [
      {
        client: "claude",
        binary: "claude",
        binaryPath: "/bin/claude",
        installed: true,
        healthy: true,
        quotaStatus: "healthy",
        availableModels: ["fable-5", "sonnet-5"],
        exhaustedModels: [],
      },
    ];

    const table = formatHarnessTable(dummy);
    expect(table).toContain("Client");
    expect(table).toContain("Binary");
    expect(table).toContain("Installed");
    expect(table).toContain("Quota Status");
    expect(table).toContain("claude");
    expect(table).toContain("HEALTHY");
  });

  it("writes and updates .env file with recommended configuration", () => {
    const tmp = mkdtempSync(join(tmpdir(), "herdr-jev-autoconfig-"));
    const envFile = join(tmp, ".env");

    const rec = {
      crossHarness: "claude,codex,antigravity",
      splitSubagents: "1",
      splitDirection: "auto",
      allowAliases: "0",
      summary: "Test recommendation",
      healthyClients: ["claude" as const, "codex" as const, "antigravity" as const],
    };

    writeAutoConfigEnv(envFile, rec);

    const content = readFileSync(envFile, "utf-8");
    expect(content).toContain("HERDR_JEV_CROSS_HARNESS=claude,codex,antigravity");
    expect(content).toContain("HERDR_JEV_SPLIT_SUBAGENTS=1");
    expect(content).toContain("HERDR_JEV_SPLIT_DIRECTION=auto");
    expect(content).toContain("HERDR_JEV_ALLOW_ALIASES=0");

    // Clean up
    rmSync(tmp, { recursive: true, force: true });
  });

  it("rewrites every active occurrence when updating .env", () => {
    const tmp = mkdtempSync(join(tmpdir(), "herdr-jev-autoconfig-"));
    const envFile = join(tmp, ".env");
    writeFileSync(
      envFile,
      "# HERDR_JEV_ALLOW_ALIASES=9\nHERDR_JEV_ALLOW_ALIASES=1\nHERDR_JEV_SPLIT_SUBAGENTS=1\n\nHERDR_JEV_ALLOW_ALIASES=2\n",
    );

    const rec = {
      crossHarness: "",
      splitSubagents: "0",
      splitDirection: "auto",
      allowAliases: "0",
      summary: "Test recommendation",
      healthyClients: [],
    };

    writeAutoConfigEnv(envFile, rec);

    const content = readFileSync(envFile, "utf-8");
    expect(content).toEqual(
      "# HERDR_JEV_ALLOW_ALIASES=9\n" +
        "HERDR_JEV_ALLOW_ALIASES=0\n" +
        "HERDR_JEV_SPLIT_SUBAGENTS=0\n" +
        "\n" +
        "HERDR_JEV_ALLOW_ALIASES=0\n" +
        "\n" +
        "HERDR_JEV_CROSS_HARNESS=\n" +
        "HERDR_JEV_SPLIT_DIRECTION=auto\n",
    );

    rmSync(tmp, { recursive: true, force: true });
  });
});


