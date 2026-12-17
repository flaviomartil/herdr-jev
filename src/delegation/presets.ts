import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { resolveBaseClientKind } from "../config/aliases.js";
import { loadRoutingConfig } from "../config/pins.js";
import { recommendConfiguration, scanInstalledHarnesses } from "../discovery/harness-detector.js";
import type { DelegationInput, HarnessDecision, HarnessStage } from "../harness/bridge.js";
import { isTestSafeBinary } from "../herdr/client.js";
import { builtinLaunchArgs } from "../herdr/launcher.js";
import { isTestGuardActive, resolveStateDir } from "../herdr/state-dir.js";
import { resolveStageSpec } from "../pipelines/matrix.js";
import { validName } from "../routing/capability-presets.js";
import { availableDelegationClients, parseCrossHarnessConfig, type CrossHarnessConfig } from "./cross-harness.js";

export type DelegationPresetName = "solo" | "mixed";
export type DelegationSelectionSource = "env" | "user" | "setup" | "detected";

export interface DelegationPreset {
  name: DelegationPresetName;
  mix: boolean;
  description: string;
}

export interface DelegationSelection {
  name: string;
  source: DelegationSelectionSource;
}

export const DELEGATION_PRESETS: Record<DelegationPresetName, DelegationPreset> = {
  solo: {
    name: "solo",
    mix: false,
    description: "Implementer and reviewer both run on the session client.",
  },
  mixed: {
    name: "mixed",
    mix: true,
    description: "Implementer picked by task class; reviewer from a different vendor when one can review.",
  },
};

const IMPLEMENTER_ORDER: Record<"standard" | "architectural", readonly string[]> = {
  standard: ["codex", "claude", "antigravity", "kimi"],
  architectural: ["claude", "codex", "antigravity", "kimi"],
};

const SELECTION_FILE = "delegation-preset.json";

function isPresetName(name: unknown): name is DelegationPresetName {
  return typeof name === "string" && validName(name) && Object.hasOwn(DELEGATION_PRESETS, name);
}

export function readDelegationSelection(stateDir?: string): { name: DelegationPresetName; source: "user" | "setup" } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir ?? resolveStateDir(), SELECTION_FILE), "utf8"));
    if (!isPresetName(parsed?.preset) || (parsed.source !== "user" && parsed.source !== "setup")) return null;
    return { name: parsed.preset, source: parsed.source };
  } catch {
    return null;
  }
}

export function writeDelegationSelection(name: string, source: "user" | "setup", stateDir?: string): string {
  if (!isPresetName(name)) throw new Error("Invalid delegation preset name");
  const dir = stateDir ?? resolveStateDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, SELECTION_FILE);
  const temporary = join(dir, `.${SELECTION_FILE}.${randomBytes(16).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try { writeFileSync(fd, JSON.stringify({ preset: name, source }, null, 2) + "\n"); }
    finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally {
    if (created && existsSync(temporary)) unlinkSync(temporary);
  }
  return path;
}

export function explicitDelegationSelection(): DelegationSelection | undefined {
  const fromEnv = process.env.HERDR_JEV_DELEGATION_PRESET?.trim();
  if (fromEnv) return { name: fromEnv, source: "env" };
  const stored = readDelegationSelection();
  return stored?.source === "user" ? stored : undefined;
}

export function defaultDelegationPreset(available: readonly string[]): DelegationPresetName {
  return available.length >= 2 ? "mixed" : "solo";
}

export function activeDelegationSelection(available: readonly string[]): DelegationSelection {
  return explicitDelegationSelection() ?? readDelegationSelection() ?? { name: defaultDelegationPreset(available), source: "detected" };
}

export interface DelegationSetupResult {
  preset: DelegationPresetName | null;
  source: "user" | "setup" | null;
  changed: boolean;
  applied: boolean;
  error?: string;
}

export function recordDelegationPreset(healthy: readonly string[], options: { dryRun?: boolean; stateDir?: string } = {}): DelegationSetupResult {
  const existing = readDelegationSelection(options.stateDir);
  if (existing?.source === "user" || !healthy.length) {
    return { preset: existing?.name ?? null, source: existing?.source ?? null, changed: false, applied: false };
  }
  const preset = defaultDelegationPreset(healthy);
  const changed = existing?.name !== preset;
  const applied = changed && !options.dryRun;
  if (applied) writeDelegationSelection(preset, "setup", options.stateDir);
  return { preset, source: "setup", changed, applied };
}

function peerConfig(): CrossHarnessConfig {
  const configured = process.env.HERDR_JEV_CROSS_HARNESS !== undefined || loadRoutingConfig().crossHarness !== undefined;
  return parseCrossHarnessConfig(configured ? undefined : "auto");
}

export function localDelegationClients(client: string, input: DelegationInput = {}): string[] {
  try {
    const installed = scanInstalledHarnesses()
      .filter((harness) => !isTestGuardActive() || (harness.binaryPath !== null && isTestSafeBinary(harness.binaryPath)));
    const healthy: string[] = recommendConfiguration(installed).healthyClients;
    const peers = input.availableClients?.length ? input.availableClients : availableDelegationClients(client, peerConfig());
    return Array.from(new Set([resolveBaseClientKind(client), ...peers])).filter((name) => healthy.includes(name));
  } catch {
    return [];
  }
}

function canReview(client: string): boolean {
  return (builtinLaunchArgs().readonly_args[client]?.length ?? 0) > 0;
}

function pickRoles(preset: DelegationPreset, base: string, available: readonly string[], order: readonly string[]): { implementer: string; reviewer: string } | "no_available_client" | "no_reviewer" {
  if (!preset.mix) {
    if (!available.includes(base)) return "no_available_client";
    return canReview(base) ? { implementer: base, reviewer: base } : "no_reviewer";
  }
  const implementer = order.find((candidate) => available.includes(candidate));
  if (!implementer) return "no_available_client";
  const reviewers = order.filter((candidate) => available.includes(candidate) && canReview(candidate));
  const reviewer = reviewers.find((candidate) => candidate !== implementer) ?? reviewers.find((candidate) => candidate === implementer);
  return reviewer ? { implementer, reviewer } : "no_reviewer";
}

function stageFor(client: string, role: "implementer" | "reviewer"): HarnessStage {
  const spec = resolveStageSpec(client, role);
  return { client, model: spec.model, effort: spec.effort === "max" ? "xhigh" : spec.effort };
}

export function resolveLocalDelegation(client: string, substantive: boolean, input: DelegationInput = {}, explicit?: DelegationSelection): HarnessDecision {
  const available = localDelegationClients(client, input);
  const selection = explicit ?? activeDelegationSelection(available);
  if (!isPresetName(selection.name)) return { mode: "direct", reason: "invalid_delegation_preset" };
  const id = `preset:${selection.name}`;
  if (!available.length) return { mode: "direct", reason: explicit ? `${id}:no_available_client` : "harness_unavailable" };
  if (!substantive) return { mode: "direct", reason: `${id}:simple_work` };
  const base = resolveBaseClientKind(client);
  const label = (name: string) => name === base ? client : name;
  const order = IMPLEMENTER_ORDER[input.complexity === "architectural" ? "architectural" : "standard"];
  const roles = pickRoles(DELEGATION_PRESETS[selection.name], base, available, order);
  if (typeof roles === "string") return { mode: "direct", reason: `${id}:${roles}` };
  try {
    return {
      mode: "delegate",
      profile: {
        id,
        client,
        advisor: input.model ?? resolveStageSpec(client, "advisor").model,
        executor: stageFor(label(roles.implementer), "implementer"),
        reviewer: stageFor(label(roles.reviewer), "reviewer"),
      },
    };
  } catch {
    return { mode: "direct", reason: `${id}:model_unavailable` };
  }
}
