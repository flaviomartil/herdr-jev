import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, join, resolve as resolvePath } from "node:path";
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
  mcps?: string[];
  skills?: string[];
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
    preflight: ["git_root", "executable"],
  },
  implementer: {
    name: "implementer",
    role: "implementer",
    effort: "high",
    permission: "ask",
    tools: ["Read", "Write", "Edit", "Bash", "Grep", "Glob"],
    description: "Full-edit implementer with permission prompts.",
    preflight: ["git_root", "executable"],
  },
  reviewer: {
    name: "reviewer",
    role: "reviewer",
    effort: "standard",
    permission: "ask",
    tools: ["Read", "Grep", "Glob"],
    description: "Read-only reviewer / second opinion.",
    preflight: ["git_root", "executable"],
  },
  researcher: {
    name: "researcher",
    role: "researcher",
    effort: "high",
    permission: "ask",
    tools: ["Read", "Grep", "Bash"],
    description: "Isolated research subagent via captured exec.",
    preflight: ["git_root", "executable"],
  },
  fast: {
    name: "fast",
    role: "implementer",
    effort: "standard",
    permission: "ask",
    tools: ["Read", "Write", "Edit", "Bash"],
    description: "Low-latency direct run (default preflight).",
    preflight: ["git_root", "executable"],
  },
};

function presetsDir(stateDir?: string): string {
  return join(stateDir ?? resolveStateDir(), "capability-presets");
}

const PRESET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function validName(name: string): boolean {
  return PRESET_NAME.test(name);
}

function validateCapabilityPreset(preset: CapabilityPreset): string[] {
  const allowedKeys = new Set(["name", "role", "client", "model", "effort", "permission", "tools", "flags", "env", "preflight", "description", "mcps", "skills"]);
  if (Object.keys(preset).some((key) => !allowedKeys.has(key))) throw new Error("Unsupported capability preset field");
  if (!["advisor", "implementer", "reviewer", "researcher", "reader", "bulk"].includes(preset.role)) throw new Error("Invalid capability preset role");
  if (!["standard", "high", "xhigh", "max"].includes(preset.effort)) throw new Error("Invalid capability preset effort");
  if (preset.permission !== "ask") throw new Error("Capability preset permission must be ask; permission escalation is unsupported");
  if (preset.client !== undefined && (typeof preset.client !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(preset.client))) throw new Error("Invalid capability preset client");
  if (preset.client !== undefined && resolveBaseClientKind(preset.client) !== "claude") throw new Error("Capability presets are supported only for Claude");
  if (preset.model !== undefined && (typeof preset.model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*(?:\[1m\])?$/.test(preset.model))) throw new Error("Invalid capability preset model");
  if (preset.description !== undefined && typeof preset.description !== "string") throw new Error("Invalid capability preset description");
  if (preset.flags !== undefined && (!Array.isArray(preset.flags) || preset.flags.length > 0)) throw new Error("Capability preset flags are unsupported");
  if (preset.env !== undefined) throw new Error("Capability preset env is unsupported");
  if (preset.mcps !== undefined || preset.skills !== undefined) throw new Error("Capability preset MCP and skill selection is unsupported");
  if (preset.preflight !== undefined && (!Array.isArray(preset.preflight) || Array.from(preset.preflight).some((rule) => !["git_root", "model_key", "executable", "present"].includes(rule)))) throw new Error("Invalid capability preset preflight");
  const tools = preset.tools;
  const allowedTools = new Set(["Read", "Glob", "Grep", "Write", "Edit", "Bash"]);
  if (!Array.isArray(tools) || tools.length === 0 || Array.from(tools).some((tool) => typeof tool !== "string" || !allowedTools.has(tool))) throw new Error("Invalid or unsupported capability preset tools");
  if ((preset.role === "reviewer" || preset.role === "reader") && tools.some((tool) => !["Read", "Glob", "Grep"].includes(tool))) throw new Error("Read-only capability preset contains a write tool");
  return tools;
}

export function listCapabilityPresetFiles(stateDir?: string): string[] {
  const dir = presetsDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
}

export function readCustomCapabilityPreset(name: string, stateDir?: string): CapabilityPreset | null {
  if (!validName(name)) return null;
  const path = join(presetsDir(stateDir), `${name}.json`);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as CapabilityPreset;
    if (!parsed || parsed.name !== name) return null;
    validateCapabilityPreset(parsed);
    return parsed;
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
  const custom = listCapabilityPresetFiles(stateDir).flatMap((file) => {
    const name = file.slice(0, -5);
    const preset = readCustomCapabilityPreset(name, stateDir);
    return preset && !Object.hasOwn(BUILTIN_PRESETS, name) ? [preset] : [];
  });
  return [...Object.values(BUILTIN_PRESETS), ...custom];
}

export function writeCapabilityPreset(preset: CapabilityPreset, stateDir?: string): string {
  if (!preset || typeof preset.name !== "string" || !validName(preset.name)) throw new Error("Invalid capability preset name");
  if (Object.hasOwn(BUILTIN_PRESETS, preset.name)) throw new Error("Cannot overwrite a builtin capability preset");
  validateCapabilityPreset(preset);
  const dir = presetsDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${preset.name}.json`);
  const temporary = join(dir, `.${preset.name}.${randomBytes(16).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try { writeFileSync(fd, JSON.stringify(preset, null, 2) + "\n"); }
    finally { closeSync(fd); }
    renameSync(temporary, path);
  } finally {
    if (created && existsSync(temporary)) unlinkSync(temporary);
  }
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
    const result = spawnSync(Bun.which("git", { PATH: process.env.PATH ?? "" }) ?? "git", ["rev-parse", "--show-toplevel"], {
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
  const base = (model ?? "").trim().toLowerCase();
  if (!base) return false;
  const name = base.replace(/[^a-z0-9]/g, "_").toUpperCase();
  const env = process.env[`HERDR_JEV_${name}_KEY`] ?? process.env[`${name}_KEY`];
  return Boolean(env && env.trim());
}

function hasExecutable(client: ClientKind): boolean {
  const bin = resolveClientExecutable(client);
  const candidates = isAbsolute(bin) || bin.includes("/") ? [bin] : (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir || ".", bin));
  return candidates.some((path) => {
    try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
  });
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
    } else {
      push(rule, false, "unknown preflight rule");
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
  return applyCapabilityPreset(preset, client ?? preset.client ?? base, resolved, process.cwd());
}

export function prepareCapabilityPresetLaunch(client: ClientKind, stage: StageSpec, cwd = process.cwd(), name = process.env.HERDR_JEV_CAPABILITY_PRESET): StageSpec {
  if (name === undefined) return stage;
  if (!validName(name)) throw new Error("Invalid capability preset name");
  const preset = resolveCapabilityPreset(name);
  if (!preset || typeof preset !== "object" || Array.isArray(preset)) throw new Error(`Capability preset not found or invalid: ${name}`);
  return applyCapabilityPreset(preset, client, stage, cwd);
}

function applyCapabilityPreset(preset: CapabilityPreset, client: ClientKind, stage: StageSpec, cwd: string): StageSpec {
  const tools = validateCapabilityPreset(preset);
  if (stage.role !== preset.role) throw new Error("Capability preset role does not match the requested role");
  if ((stage.client && stage.client !== client) || (preset.client && preset.client !== client)) throw new Error("Capability preset client does not match the requested client");
  if (stage.extraFlags.length || stage.capabilityLaunch) throw new Error("Existing launch flags or capability configuration cannot be combined with a preset");
  const effectiveClient = client;
  if (resolveBaseClientKind(effectiveClient) !== "claude") throw new Error("Capability presets are supported only for Claude");
  const model = preset.model ?? stage.model;
  if (typeof model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*(?:\[1m\])?$/.test(model)) throw new Error("Invalid capability preset model");
  const outcome = preflightCapabilityPreset({ ...preset, model, client: effectiveClient }, cwd);
  if (!outcome.ok) throw new Error(`Capability preset preflight failed: ${outcome.problems.join("; ")}`);
  return { ...stage, role: preset.role, client: effectiveClient, model, cliModel: preset.model ? undefined : stage.cliModel, effort: preset.effort, extraFlags: [], capabilityLaunch: { flags: ["--tools", tools.join(","), "--permission-mode", "default", "--strict-mcp-config", "--disable-slash-commands"], presetPermission: "ask" } };
}
