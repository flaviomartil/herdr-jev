import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { markModelExhausted, resetQuotas } from "../src/config/catalog.js";
import { parseCrossHarnessConfig } from "../src/delegation/cross-harness.js";
import { DELEGATION_PRESETS, explicitDelegationSelection, ignoredDelegationPresetEnv, readDelegationSelection, recordDelegationPreset, resolveLocalDelegation, writeDelegationSelection, type DelegationSelection } from "../src/delegation/presets.js";
import { resolveHarnessDelegation, type HarnessDecision } from "../src/harness/bridge.js";
import { resolveReviewerStage } from "../src/harness/review.js";
import { runPipeline } from "../src/orchestration/pipeline.js";
import { planExecution } from "../src/pipelines/planner.js";
import type { TriageDecision } from "../src/types/index.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { prependPath, writeFakeBin } from "./helpers.js";

const REPO_DIR = resolve(import.meta.dir, "..");
const BINARY: Record<string, string> = { claude: "claude", codex: "codex", antigravity: "agy", kimi: "kimi" };
const CLIENT_BINARIES = ["claude", "codex", "agy", "antigravity", "kimi", "kimi-cli", "agent", "cursor", "opencode", "kiro-cli"];
const ENV_KEYS = ["HERDR_ENV", "HERDR_JEV_STATE_DIR", "HERDR_JEV_CONFIG_DIR", "HERDR_JEV_DELEGATION_PRESET", "HERDR_JEV_CROSS_HARNESS", "HERDR_JEV_EXCLUDE_CLIENTS"];
const mixed: DelegationSelection = { name: "mixed", source: "user" };
const solo: DelegationSelection = { name: "solo", source: "user" };
const moderate: TriageDecision = { complexity: "moderate", confidence: 1, needsResearch: false, effort: "high", recommendedPipeline: "triad", latencyMs: 0, rawAnswers: {} };

let scratch: string;
let saved: Record<string, string | undefined>;
let restoreClients: (() => void) | undefined;
let harness: FakeHarness | undefined;

function fakeBinaries(names: string[]): { dir: string; paths: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "delegation-clients-"));
  const paths: Record<string, string> = {};
  for (const name of names) paths[BINARY[name]!] = writeFakeBin(join(dir, BINARY[name]!), `#!${process.execPath}\nconsole.log("fake 1.0");\n`);
  return { dir, paths };
}

function installClients(names: string[]): void {
  restoreClients?.();
  const { dir, paths } = fakeBinaries(names);
  const original = Bun.which;
  Bun.which = ((bin: string, options?: unknown) => CLIENT_BINARIES.includes(bin) ? paths[bin] ?? null : (original as Function)(bin, options)) as typeof Bun.which;
  restoreClients = () => {
    Bun.which = original;
    rmSync(dir, { recursive: true, force: true });
    restoreClients = undefined;
  };
}

function roles(decision: HarnessDecision): { id: string; implementer?: string; reviewer?: string } {
  if (decision.mode !== "delegate") throw new Error(`expected a delegation, got ${decision.reason}`);
  return { id: decision.profile.id, implementer: decision.profile.executor.client, reviewer: decision.profile.reviewer.client };
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "delegation-presets-"));
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HERDR_JEV_STATE_DIR = join(scratch, "state");
  process.env.HERDR_JEV_CONFIG_DIR = join(scratch, "config");
});

afterEach(() => {
  harness?.restore();
  harness = undefined;
  restoreClients?.();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("delegation presets", () => {
  it("solo keeps implementer and reviewer on the session client with the catalog models", () => {
    installClients(["claude", "codex"]);
    const decision = resolveLocalDelegation("claude", true, { complexity: "moderate" }, solo);
    expect(roles(decision)).toEqual({ id: "preset:solo", implementer: "claude", reviewer: "claude" });
    expect(decision).toMatchObject({ profile: { client: "claude", executor: { model: "claude-sonnet-5-5", effort: "xhigh" }, reviewer: { model: "claude-opus-5-5", effort: "high" } } });
    expect(roles(resolveLocalDelegation("codex", true, { complexity: "moderate" }, solo))).toEqual({ id: "preset:solo", implementer: "codex", reviewer: "codex" });
  });

  it("mixed reviews with a different vendor than the implementer", () => {
    installClients(["claude", "codex"]);
    expect(roles(resolveLocalDelegation("claude", true, { complexity: "moderate" }, mixed))).toEqual({ id: "preset:mixed", implementer: "codex", reviewer: "claude" });
    expect(roles(resolveLocalDelegation("claude", true, { complexity: "architectural" }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "codex" });
    expect(roles(resolveLocalDelegation("codex", true, { complexity: "architectural" }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "codex" });
  });

  it("mixed falls back to a same-client reviewer when only one available client can review", () => {
    installClients(["claude", "antigravity", "kimi"]);
    expect(roles(resolveLocalDelegation("claude", true, { complexity: "moderate" }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "claude" });
    installClients(["codex", "antigravity"]);
    expect(roles(resolveLocalDelegation("antigravity", true, { complexity: "moderate" }, mixed))).toEqual({ id: "preset:mixed", implementer: "codex", reviewer: "codex" });
  });

  it("drops clients that are not installed, excluded or not offered", () => {
    installClients(["claude", "kimi"]);
    expect(roles(resolveLocalDelegation("claude", true, { complexity: "moderate" }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "claude" });
    installClients(["claude", "codex"]);
    process.env.HERDR_JEV_EXCLUDE_CLIENTS = "codex";
    expect(roles(resolveLocalDelegation("claude", true, { complexity: "moderate" }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "claude" });
    delete process.env.HERDR_JEV_EXCLUDE_CLIENTS;
    expect(roles(resolveLocalDelegation("claude", true, { complexity: "moderate", availableClients: ["kimi"] }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "claude" });
    process.env.HERDR_JEV_CROSS_HARNESS = "off";
    expect(roles(resolveLocalDelegation("claude", true, { complexity: "moderate" }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "claude" });
  });

  it("never uses Antigravity or Kimi as reviewer and keeps them last as implementers", () => {
    installClients(["claude", "codex", "antigravity", "kimi"]);
    for (const session of ["claude", "codex", "antigravity", "kimi"]) {
      for (const complexity of ["moderate", "architectural"]) {
        const picked = roles(resolveLocalDelegation(session, true, { complexity }, mixed));
        expect(["claude", "codex"]).toContain(picked.reviewer!);
        expect(["claude", "codex"]).toContain(picked.implementer!);
      }
    }
    installClients(["claude", "antigravity", "kimi"]);
    expect(roles(resolveLocalDelegation("kimi", true, { complexity: "architectural" }, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "claude" });
    installClients(["antigravity", "kimi"]);
    expect(resolveLocalDelegation("kimi", true, { complexity: "moderate" }, mixed)).toEqual({ mode: "direct", reason: "preset:mixed:no_reviewer" });
    expect(resolveLocalDelegation("antigravity", true, { complexity: "moderate" }, solo)).toEqual({ mode: "direct", reason: "preset:solo:no_reviewer" });
    expect(resolveLocalDelegation("kimi", true, { complexity: "moderate" }, solo)).toEqual({ mode: "direct", reason: "preset:solo:no_reviewer" });
  });

  it("keeps simple work direct and reports why", () => {
    installClients(["claude", "codex"]);
    expect(resolveLocalDelegation("claude", false, {}, mixed)).toEqual({ mode: "direct", reason: "preset:mixed:simple_work" });
    expect(resolveLocalDelegation("claude", false, {}, solo)).toEqual({ mode: "direct", reason: "preset:solo:simple_work" });
  });

  it("answers direct when no client is available or the preset name is unknown", () => {
    installClients([]);
    expect(resolveLocalDelegation("claude", true, {}, mixed)).toEqual({ mode: "direct", reason: "preset:mixed:no_available_client" });
    expect(resolveLocalDelegation("claude", true, {}, { name: "budget", source: "env" })).toEqual({ mode: "direct", reason: "invalid_delegation_preset" });
  });

  it("describes both builtin presets", () => {
    expect(Object.keys(DELEGATION_PRESETS)).toEqual(["solo", "mixed"]);
  });
});

describe("delegation precedence", () => {
  it("an explicit preset from the environment wins over the AI Harness answer", () => {
    installClients(["claude", "codex"]);
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate" }))).toEqual({ id: "preset:solo", implementer: "claude", reviewer: "claude" });
    expect(harness.callsFor("delegation-plan")).toHaveLength(0);
  });

  it("an explicit preset stored by the user wins over the AI Harness answer, a setup default does not", () => {
    installClients(["claude", "codex"]);
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    writeDelegationSelection("mixed", "user");
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate" })).id).toBe("preset:mixed");
    expect(harness.callsFor("delegation-plan")).toHaveLength(0);
    writeDelegationSelection("solo", "setup");
    const decision = resolveHarnessDelegation("claude", true, { complexity: "moderate" });
    expect(decision).toMatchObject({ mode: "delegate", profile: { id: "fake-profile" } });
    expect(harness.callsFor("delegation-plan")).toHaveLength(1);
  });

  it("the AI Harness answer is kept as is when it responds, even when it says direct", () => {
    installClients(["claude", "codex"]);
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    expect(resolveHarnessDelegation("codex", true)).toMatchObject({ mode: "delegate", profile: { id: "fake-profile" } });
    harness.restore();
    harness = createFakeHarness("contract");
    expect(resolveHarnessDelegation("codex", true)).toEqual({ mode: "direct", reason: "no_profile" });
    harness.restore();
    harness = createFakeHarness("contract", { FAKE_EMPTY_COMMAND: "delegation-plan" });
    expect(resolveHarnessDelegation("codex", true)).toEqual({ mode: "direct", reason: "invalid_harness_output" });
  });

  it("without the AI Harness it picks mixed for two or more clients and solo for one", () => {
    installClients(["claude", "codex"]);
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate" }))).toEqual({ id: "preset:mixed", implementer: "codex", reviewer: "claude" });
    installClients(["claude"]);
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate" }))).toEqual({ id: "preset:solo", implementer: "claude", reviewer: "claude" });
    installClients([]);
    expect(resolveHarnessDelegation("claude", true)).toEqual({ mode: "direct", reason: "harness_unavailable" });
  });

  it("without the AI Harness a preset recorded by setup replaces the detected default", () => {
    installClients(["claude", "codex"]);
    writeDelegationSelection("solo", "setup");
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate" })).id).toBe("preset:solo");
  });

  it("without the AI Harness the planner's peer list limits the mix", () => {
    installClients(["claude", "codex"]);
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate", availableClients: ["codex"] })).id).toBe("preset:mixed");
    process.env.HERDR_JEV_CROSS_HARNESS = "0";
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate" })).id).toBe("preset:solo");
  });

  it("ignores an unknown preset name from the environment and warns once", () => {
    installClients(["claude", "codex"]);
    process.env.HERDR_JEV_DELEGATION_PRESET = "budget";
    expect(explicitDelegationSelection()).toBeUndefined();
    expect(ignoredDelegationPresetEnv()).toBe("budget");
    expect(roles(resolveHarnessDelegation("claude", true, { complexity: "moderate" })).id).toBe("preset:mixed");
  });
});

describe("delegation consumers", () => {
  const stageClients = (plan: ReturnType<typeof planExecution>) => (plan.executionStages ?? []).map((stage) => `${stage.role}:${stage.client}`);

  it("the planner mixes vendors by default when no peer policy was configured", () => {
    installClients(["claude", "codex"]);
    const plan = planExecution("add retry with backoff", "claude", moderate, { requestDelegation: true });
    expect(plan.delegation).toMatchObject({ mode: "delegate", profile: { id: "preset:mixed" } });
    expect(stageClients(plan)).toEqual(["implementer:codex", "reviewer:claude"]);
  });

  it("the planner keeps an explicit disabled cross-harness mode definitive", () => {
    installClients(["claude", "codex"]);
    const plan = planExecution("add retry with backoff", "claude", moderate, { crossHarness: parseCrossHarnessConfig("disabled"), requestDelegation: true });
    expect(plan.delegation).toMatchObject({ mode: "delegate", profile: { id: "preset:solo" } });
    expect(stageClients(plan)).toEqual(["implementer:claude", "reviewer:claude"]);
    expect(plan.routing?.availableClients).toEqual([]);
  });

  it("the planner never picks a peer whose reviewer models are exhausted, with configured peers", () => {
    installClients(["claude", "codex"]);
    const reviewerModels = ["gpt-6.2-sol", "gpt-6.1-sol"];
    for (const model of reviewerModels) markModelExhausted("codex", model);
    try {
      const architectural: TriageDecision = { ...moderate, complexity: "architectural" };
      const plan = planExecution("redesign the sync worker", "claude", architectural, { crossHarness: parseCrossHarnessConfig("codex"), requestDelegation: true });
      expect(stageClients(plan)).toEqual(["implementer:claude", "reviewer:claude"]);
    } finally {
      for (const model of reviewerModels) resetQuotas("codex", model);
    }
  });

  it("the planner keeps the peer list the quota loop reduced to nothing definitive", () => {
    installClients(["claude", "codex"]);
    harness = createFakeHarness("contract", { FAKE_PROFILE: "routed" });
    markModelExhausted("codex", "gpt-5.6-luna");
    try {
      const plan = planExecution("redesign the sync worker", "claude", moderate, { crossHarness: parseCrossHarnessConfig("codex"), requestDelegation: true });
      expect(plan.routing?.availableClients).toEqual([]);
      expect(stageClients(plan)).toEqual(["implementer:claude", "reviewer:claude"]);
      expect(harness.callsFor("delegation-plan")).toHaveLength(2);
    } finally {
      resetQuotas("codex", "gpt-5.6-luna");
    }
  });

  it("the resolver swaps the reviewer when the reviewer model of the other vendor is exhausted and no peers were configured", () => {
    installClients(["claude", "codex"]);
    const architectural: TriageDecision = { ...moderate, complexity: "architectural" };
    expect(stageClients(planExecution("redesign the sync worker", "claude", architectural, { requestDelegation: true }))).toEqual(["implementer:claude", "reviewer:codex"]);
    const reviewerModels = ["gpt-6.2-sol", "gpt-6.1-sol"];
    for (const model of reviewerModels) markModelExhausted("codex", model);
    try {
      const plan = planExecution("redesign the sync worker", "claude", architectural, { requestDelegation: true });
      expect(plan.delegation).toMatchObject({ mode: "delegate", profile: { id: "preset:mixed" } });
      expect(stageClients(plan)).toEqual(["implementer:claude", "reviewer:claude"]);
    } finally {
      for (const model of reviewerModels) resetQuotas("codex", model);
    }
  });

  it("the planner honors the chosen preset even when the AI Harness is installed", () => {
    installClients(["claude", "codex"]);
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    const plan = planExecution("add retry with backoff", "claude", moderate, { requestDelegation: true });
    expect(plan.delegation).toMatchObject({ mode: "delegate", profile: { id: "preset:solo" } });
    expect(harness.callsFor("delegation-plan")).toHaveLength(0);
  });

  it("the planner honors the chosen preset when the AI Harness is not installed", () => {
    installClients(["claude", "codex"]);
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    const plan = planExecution("add retry with backoff", "claude", moderate, { requestDelegation: true });
    expect(plan.delegation).toMatchObject({ mode: "delegate", profile: { id: "preset:solo" } });
    expect(stageClients(plan)).toEqual(["implementer:claude", "reviewer:claude"]);
  });

  it("the reviewer stage keeps the client asked for and its own catalog model", () => {
    installClients(["claude", "codex", "antigravity"]);
    const codex = resolveReviewerStage("codex");
    expect(codex).toMatchObject({ source: "profile", stage: { client: "codex", model: "gpt-6.2-sol" } });
    expect(resolveReviewerStage("claude")).toMatchObject({ source: "profile", stage: { client: "claude", model: "claude-opus-5-5" } });
    process.env.HERDR_JEV_DELEGATION_PRESET = "mixed";
    expect(resolveReviewerStage("codex")).toMatchObject({ source: "profile", stage: { client: "codex", model: "gpt-6.2-sol" } });
    expect(resolveReviewerStage("antigravity")).toMatchObject({ source: "matrix", stage: { client: "antigravity" } });
  });

  it("the reviewer stage keeps the profile client of the AI Harness and only a preset names another one", () => {
    installClients(["claude", "codex"]);
    harness = createFakeHarness("contract", { FAKE_PROFILE: "routed" });
    expect(resolveReviewerStage("codex")).toMatchObject({ source: "profile", stage: { client: "codex", model: "opus-5", cliModel: "claude-opus-5-5" } });
    process.env.HERDR_JEV_DELEGATION_PRESET = "mixed";
    expect(resolveReviewerStage("codex")).toMatchObject({ source: "profile", stage: { client: "codex", model: "gpt-6.2-sol" } });
  });
});

describe("delegation preset state", () => {
  it("round trips the stored choice and rejects unsafe names and corrupt files", () => {
    const dir = join(scratch, "explicit");
    const path = writeDelegationSelection("mixed", "user", dir);
    expect(readDelegationSelection(dir)).toEqual({ name: "mixed", source: "user" });
    for (const name of ["../escape", "budget", "best", "", "Mixed"]) expect(() => writeDelegationSelection(name, "user", dir)).toThrow();
    writeFileSync(path, "{");
    expect(readDelegationSelection(dir)).toBeNull();
    writeFileSync(path, JSON.stringify({ preset: "budget", source: "user" }));
    expect(readDelegationSelection(dir)).toBeNull();
    writeFileSync(path, JSON.stringify({ preset: "solo", source: "other" }));
    expect(readDelegationSelection(dir)).toBeNull();
    expect(readDelegationSelection(join(scratch, "missing"))).toBeNull();
  });

  it("setup records the detected preset, refreshes its own record and never overwrites a user choice", () => {
    const dir = join(scratch, "recorded");
    expect(recordDelegationPreset([], { stateDir: dir })).toEqual({ preset: null, source: null, changed: false, applied: false });
    expect(existsSync(join(dir, "delegation-preset.json"))).toBe(false);
    expect(recordDelegationPreset(["claude", "codex"], { stateDir: dir, dryRun: true })).toEqual({ preset: "mixed", source: "setup", changed: true, applied: false });
    expect(readDelegationSelection(dir)).toBeNull();
    expect(recordDelegationPreset(["claude", "codex"], { stateDir: dir })).toEqual({ preset: "mixed", source: "setup", changed: true, applied: true });
    expect(recordDelegationPreset(["claude", "codex"], { stateDir: dir })).toEqual({ preset: "mixed", source: "setup", changed: false, applied: false });
    expect(recordDelegationPreset(["claude"], { stateDir: dir })).toEqual({ preset: "solo", source: "setup", changed: true, applied: true });
    writeDelegationSelection("mixed", "user", dir);
    expect(recordDelegationPreset(["claude"], { stateDir: dir })).toEqual({ preset: "mixed", source: "user", changed: false, applied: false });
    expect(readDelegationSelection(dir)).toEqual({ name: "mixed", source: "user" });
  });
});

describe("delegation preset state that is damaged", () => {
  const damaged = { preset: null, source: null, changed: false, applied: false, error: "delegation_preset_unreadable" };

  it("setup keeps a corrupt, unknown or unreadable preset file and reports it", () => {
    const dir = join(scratch, "damaged");
    const path = writeDelegationSelection("mixed", "setup", dir);
    for (const content of ["{", "", "[]", JSON.stringify({ preset: "turbo", source: "user" }), JSON.stringify({ preset: "solo", source: "other" })]) {
      writeFileSync(path, content);
      expect(recordDelegationPreset(["claude", "codex"], { stateDir: dir })).toEqual(damaged);
      expect(recordDelegationPreset(["claude", "codex"], { stateDir: dir, dryRun: true })).toEqual(damaged);
      expect(readFileSync(path, "utf8")).toBe(content);
      expect(readDelegationSelection(dir)).toBeNull();
    }
    rmSync(path);
    mkdirSync(path);
    expect(recordDelegationPreset(["claude", "codex"], { stateDir: dir })).toEqual(damaged);
    expect(statSync(path).isDirectory()).toBe(true);
  });

  it("setup still records the default when the file is missing or valid", () => {
    const dir = join(scratch, "intact");
    expect(recordDelegationPreset(["claude", "codex"], { stateDir: dir })).toEqual({ preset: "mixed", source: "setup", changed: true, applied: true });
    expect(recordDelegationPreset(["claude"], { stateDir: dir })).toEqual({ preset: "solo", source: "setup", changed: true, applied: true });
    expect(readDelegationSelection(dir)).toEqual({ name: "solo", source: "setup" });
  });
});

describe("delegation CLI", () => {
  function runCli(args: string[], clients: string[], harnessBin?: string, extraEnv: Record<string, string> = {}) {
    const { dir } = fakeBinaries(clients);
    try {
      return spawnSync(process.execPath, ["run", "src/cli.ts", ...args], {
        cwd: REPO_DIR,
        encoding: "utf8",
        env: { ...process.env, PATH: prependPath(dir, harnessBin ?? ""), HOME: join(scratch, "home"), HERDR_JEV_TEST_GUARD: "1", AI_HARNESS_TEST_GUARD: "1", NO_COLOR: "1", ...extraEnv },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const stateFile = () => join(process.env.HERDR_JEV_STATE_DIR!, "delegation-preset.json");

  it("setup writes the preset from the detected clients, honors --dry-run and keeps a user choice", () => {
    const dry = runCli(["setup", "--dry-run", "--no-sync", "--no-statusline", "--json"], ["claude", "codex"]);
    expect(dry.status).toBe(0);
    expect(JSON.parse(dry.stdout).delegation).toEqual({ preset: "mixed", source: "setup", changed: true, applied: false });
    expect(existsSync(stateFile())).toBe(false);

    const written = runCli(["setup", "--no-sync", "--no-statusline", "--json"], ["claude", "codex"]);
    expect(written.status).toBe(0);
    expect(JSON.parse(written.stdout).delegation).toEqual({ preset: "mixed", source: "setup", changed: true, applied: true });
    expect(JSON.parse(readFileSync(stateFile(), "utf8"))).toEqual({ preset: "mixed", source: "setup" });

    const single = runCli(["setup", "--no-sync", "--no-statusline"], ["claude"]);
    expect(single.status).toBe(0);
    expect(single.stdout).toContain("Delegation: solo (setup, updated)");

    expect(runCli(["delegation", "use", "mixed"], ["claude"]).status).toBe(0);
    const kept = runCli(["setup", "--no-sync", "--no-statusline", "--json"], ["claude"]);
    expect(JSON.parse(kept.stdout).delegation).toEqual({ preset: "mixed", source: "user", changed: false, applied: false });
    expect(JSON.parse(readFileSync(stateFile(), "utf8"))).toEqual({ preset: "mixed", source: "user" });
  });

  it("shows and switches the preset and prints the resolved plan", () => {
    const initial = runCli(["delegation", "show", "--json"], ["claude", "codex"]);
    expect(initial.status).toBe(0);
    expect(JSON.parse(initial.stdout)).toMatchObject({ active: { name: "mixed", source: "detected" }, available: ["claude", "codex"] });

    const plan = runCli(["delegation", "plan", "add retry with backoff to the sync worker", "--complexity", "moderate", "--json"], ["claude", "codex"]);
    expect(plan.status).toBe(0);
    const decision = JSON.parse(plan.stdout).decision as HarnessDecision;
    expect(roles(decision)).toEqual({ id: "preset:mixed", implementer: "codex", reviewer: "claude" });

    expect(runCli(["delegation", "use", "solo"], ["claude", "codex"]).status).toBe(0);
    expect(JSON.parse(runCli(["delegation", "show", "--json"], ["claude", "codex"]).stdout).active).toEqual({ name: "solo", source: "user" });
    const text = runCli(["delegation", "plan", "add retry with backoff to the sync worker", "--complexity", "moderate"], ["claude", "codex"]);
    expect(text.stdout).toContain("Delegate: preset:solo (moderate)");
    expect(text.stdout).toContain("Implementer: claude/claude-sonnet-5-5 (xhigh)");
    expect(text.stdout).toContain("Reviewer: claude/claude-opus-5-5 (high)");

    const unknown = runCli(["delegation", "use", "budget"], ["claude"]);
    expect(unknown.status).not.toBe(0);
    expect(JSON.parse(readFileSync(stateFile(), "utf8"))).toEqual({ preset: "solo", source: "user" });
  });

  it("states which backend executes the plan", () => {
    const local = runCli(["delegation", "show", "--json"], ["claude", "codex"]);
    expect(JSON.parse(local.stdout).execution).toBe("local");
    expect(runCli(["delegation", "plan", "add retry with backoff", "--complexity", "moderate"], ["claude", "codex"]).stdout).toContain("runs locally");

    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    const delegated = runCli(["delegation", "show", "--json"], ["claude", "codex"], harness.bin);
    expect(JSON.parse(delegated.stdout).execution).toBe("ai-harness");
    expect(runCli(["delegation", "plan", "add retry with backoff", "--complexity", "moderate"], ["claude", "codex"], harness.bin).stdout).toContain("runs on ai-harness");

    expect(runCli(["delegation", "use", "solo"], ["claude", "codex"], harness.bin).status).toBe(0);
    expect(JSON.parse(runCli(["delegation", "show", "--json"], ["claude", "codex"], harness.bin).stdout).execution).toBe("local");
  });

  it("shows the backend that would really run when ai-harness reports delegation inactive", () => {
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1", FAKE_INACTIVE: "1" });
    const shown = runCli(["delegation", "show", "--json"], ["claude", "codex"], harness.bin);
    expect(JSON.parse(shown.stdout)).toMatchObject({ execution: "local", active: { name: "mixed" } });
    expect(runCli(["delegation", "show"], ["claude", "codex"], harness.bin).stdout).toContain("ai-harness reports delegation inactive");
    const planned = runCli(["delegation", "plan", "add retry with backoff", "--complexity", "moderate", "--json"], ["claude", "codex"], harness.bin);
    expect(JSON.parse(planned.stdout)).toMatchObject({ execution: "local", decision: { mode: "delegate", profile: { id: "preset:mixed" } } });
  });

  it("reports a mistyped preset variable instead of changing the execution backend", () => {
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    const shown = runCli(["delegation", "show", "--json"], ["claude", "codex"], harness.bin, { HERDR_JEV_DELEGATION_PRESET: "sollo" });
    expect(JSON.parse(shown.stdout)).toMatchObject({ execution: "ai-harness", ignoredEnv: "sollo" });
    expect(shown.stderr).toContain("ignoring HERDR_JEV_DELEGATION_PRESET");
    const text = runCli(["delegation", "show"], ["claude", "codex"], harness.bin, { HERDR_JEV_DELEGATION_PRESET: "sollo" });
    expect(text.stdout).toContain('Ignored HERDR_JEV_DELEGATION_PRESET="sollo"');
  });
});

describe("reviewer quota in the local preset", () => {
  const exhausted: Array<[string, string]> = [];
  afterEach(() => {
    for (const [client, model] of exhausted.splice(0)) resetQuotas(client, model);
  });

  it("swaps the reviewer when its tier is exhausted while the implementer tier is still available", () => {
    installClients(["claude", "codex"]);
    const architectural = { complexity: "architectural" } as const;
    expect(roles(resolveLocalDelegation("claude", true, architectural, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "codex" });
    for (const model of ["gpt-6.2-sol", "gpt-6.1-sol"]) {
      markModelExhausted("codex", model);
      exhausted.push(["codex", model]);
    }
    expect(roles(resolveLocalDelegation("claude", true, architectural, mixed))).toEqual({ id: "preset:mixed", implementer: "claude", reviewer: "claude" });
    expect(resolveLocalDelegation("codex", true, architectural, solo)).toMatchObject({ mode: "direct", reason: "preset:solo:no_reviewer" });
  });

  it("falls back to direct when no available client can review", () => {
    installClients(["claude", "codex"]);
    for (const client of ["claude", "codex"]) {
      markModelExhausted(client, "*");
      exhausted.push([client, "*"]);
    }
    expect(resolveLocalDelegation("claude", true, { complexity: "moderate" }, mixed)).toMatchObject({ mode: "direct", reason: expect.stringMatching(/^preset:mixed:/) });
  });
});
