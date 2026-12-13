import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import type { ClientKind, ReasoningEffort, RoleKind, StageSpec } from "../types/index.js";
import { resolveBaseClientKind, resolveClientExecutable } from "../config/aliases.js";
import { resolveStateDir } from "../herdr/state-dir.js";
import { resolveStageSpec } from "../pipelines/matrix.js";

/**
 * Capability presets = named, reusable bundles of (model, role, effort,
 * tools, permission mode, env, preflight). This is the terminal-first
 * translation of cc-haha's "model presets + SubAgent capability picker".
 *
 * Preset JSON lives at <stateDir>/capability-presets/<name>.json so the
 * desktop/mobile layer can read/write the same set through MCP/HTTP.
 */

export type PermissionMode = "ask" | "skip" | "auto";

export interface CapabilityPreset {
  name: string;
  role: RoleKind;
  client?: ClientKind;
  model?: string;
  effort: ReasoningEffort;
  permission: PermissionMode;
  tools?: string[];
  flags?: string[];
  env?: Record<string, string>;
  preflight?: CapabilityPreflightRule[];
  description?: string;
}

export type CapabilityPreflightRule =
  | "git_root"
  | "model_key"
  | "executable"
  | "present";

export const DEFAULT_CAPABILITY_PRESET = "triage";

export const BUILTIN_PRESETS: Record<string, CapabilityPreset> = {
  triage: {
    name: "triage",
    role: "advisor",
    effort: "standard",
    permission: "ask",
    tools: ["Read", "Glob", "Grep"],
    description: "Classify + delegate with Jev (read-only advisor).",
    preflight: ["git_root", "model_key", "executable"],
  },
  implementer: {
    name: "implementer",
    role: "implementer",
    effort: "high",
    permission: "skip",
    tools: ["Read", "Write", "Edit", "Bash", "Grep", "Glob"],
    description: "Full-edit implementer with skip-permissions.",
    preflight: ["git_root", "model_key", "executable"],
  },
  reviewer: {
    name: "reviewer",
    role: "reviewer",
    effort: "standard",
    permission: "ask",
    tools: ["Read", "Grep", "Glob"],
    flags: ["--sandbox", "read-only"],
    description: "Read-only reviewer / second opinion.",
    preflight: ["git_root", "model_key"],
  },
  researcher: {
    name: "researcher",
    role: "researcher",
    effort: "high",
    permission: "auto",
    tools: ["Read", "Grep", "Bash"],
    description: "Isolated research subagent via captured exec.",
    preflight: ["git_root"],
  },
  fast: {
    name: "fast",
    role: "implementer",
    effort: "standard",
    permission: "skip",
    tools: ["Read", "Write", "Edit", "Bash"],
    description: "Low-latency direct run (default preflight).",
    preflight: ["git_root"],
  },
};

function presetsDir(stateDir?: string): string {
  return join(resolveStateDir(), "capability-presets");
}

export function listCapabilityPresetFiles(stateDir?: string): string[] {
  const dir = presetsDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
}

export function readCustomCapabilityPreset(name: string, stateDir?: string): CapabilityPreset | null {
  const path = join(presetsDir(stateDir), `${name}.json`);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as CapabilityPreset;
    return parsed && parsed.name ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveCapabilityPreset(
  nameOrPreset: string | CapabilityPreset,
  stateDir?: string,
): CapabilityPreset | null {
  const name = typeof nameOrPreset === "string" ? nameOrPreset : nameOrPreset.name;
  if (name && Object.hasOwn(BUILTIN_PRESETS, name)) return BUILTIN_PRESETS[name];
  const custom = name ? readCustomCapabilityPreset(name, stateDir) : null;
  return custom ?? (typeof nameOrPreset === "object" ? nameOrPreset : null);
}

export function listCapabilityPresets(stateDir?: string): CapabilityPreset[] {
  const custom = listCapabilityPresetFiles(stateDir).map(
    (file: string): CapabilityPreset => readCustomCapabilityPreset(file.slice(0, -5), stateDir) ?? BUILTIN_PRESETS[file.slice(0, -5)],
  );
  return [...Object.values(BUILTIN_PRESETS), ...custom];
}

export function writeCapabilityPreset(preset: CapabilityPreset, stateDir?: string): string {
  const dir = presetsDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${preset.name}.json`);
  writeFileSync(path, JSON.stringify(preset, null, 2) + "\n", { mode: 0o600 });
  return path;
}

export interface CapabilityPreflightCheck {
  rule: CapabilityPreflightRule;
  ok: boolean;
  detail: string;
}

export interface CapabilityPreflightOutcome {
  preset: CapabilityPreset;
  ok: boolean;
  checks: CapabilityPreflightCheck[];
  problems: string[];
}

function hasGitRoot(cwd: string): boolean {
  try {
    const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return result.status === 0 && typeof result.stdout === "string" && result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

function hasModelEnv(model?: string): boolean {
  const base = (model ?? "implementer").trim().toLowerCase();
  const name = base.replace(/[^a-z0-9]/g, "_").toUpperCase();
  const env = process.env[`HERDR_JEV_${name}_KEY`] ?? process.env[`${name}_KEY`];
  return Boolean(env && env.trim());
}

function hasExecutable(client: ClientKind): boolean {
  const bin = resolveClientExecutable(client);
  try {
    const result = spawnSync(bin, ["--version"], { stdio: "ignore", timeout: 3000 });
    return result.status === 0 || result.status === undefined;
  } catch {
    return true;
  }
}

export function preflightCapabilityPreset(
  preset: CapabilityPreset,
  cwd: string = process.cwd(),
): CapabilityPreflightOutcome {
  const checks: CapabilityPreflightCheck[] = [];
  const problems: string[] = [];

  const push = (rule: CapabilityPreflightRule, ok: boolean, detail: string) => {
    checks.push({ rule, ok, detail });
    if (!ok) problems.push(`${rule}: ${detail}`);
  };

  for (const rule of preset.preflight ?? []) {
    if (rule === "git_root") {
      const ok = hasGitRoot(resolvePath(cwd));
      push("git_root", ok, ok ? "repo root found" : "not a git repository");
    } else if (rule === "model_key") {
      const ok = hasModelEnv(preset.model);
      push("model_key", ok, ok ? "model key present" : "missing API key");
    } else if (rule === "executable") {
      const ok = hasExecutable(preset.client ?? "claude");
      push("executable", ok, ok ? `${resolveBaseClientKind(preset.client ?? "claude")} binary present` : "binary missing");
    } else if (rule === "present") {
      const ok = existsSync(resolvePath(cwd));
      push("present", ok, ok ? "cwd present" : "cwd missing");
    }
  }

  return { preset, ok: problems.length === 0, checks, problems };
}

export function capabilityPresetStage(
  preset: CapabilityPreset,
  client?: ClientKind,
  role?: RoleKind,
): StageSpec {
  const base = resolveBaseClientKind(client ?? preset.client ?? "claude");
  const resolved: StageSpec = resolveStageSpec(
    client ?? preset.client ?? base,
    role ?? preset.role,
    preset.effort,
  );
  const flags = [...(preset.flags ?? []), ...(resolved.extraFlags ?? [])];
  return { ...resolved, extraFlags: flags, capabilityLaunch: preset.env ? { flags, env: preset.env } : { flags } };
}
