import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  STATUSLINE_CAPS,
  STATUSLINE_HUD_MODES,
  STATUSLINE_STYLES,
  STATUSLINE_THEMES,
  type StatusLineCaps,
  type StatusLineHudMode,
  type StatusLineStyle,
  type StatusLineTheme,
} from "./render.js";

export type StatusLineTarget = "claude" | "agy";
export type StatusLineTargetInput = StatusLineTarget | "antigravity" | "claude-code";
export type StatusLineTargetSelector = StatusLineTargetInput | "all";

export interface StatusLineSetting {
  type: "command";
  command: string;
}

export interface StatusLineInstallStyleOptions {
  style?: StatusLineStyle;
  theme?: StatusLineTheme;
  caps?: StatusLineCaps;
  hud?: StatusLineHudMode;
  ascii?: boolean;
}

export interface InstallStatusLineOptions extends StatusLineInstallStyleOptions {
  target?: StatusLineTargetInput;
  settingsPath?: string;
  backupPath?: string;
  dryRun?: boolean;
  uninstall?: boolean;
  command?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallStatusLineTargetsOptions extends StatusLineInstallStyleOptions {
  target?: StatusLineTargetSelector;
  settingsPath?: string;
  backupPath?: string;
  dryRun?: boolean;
  uninstall?: boolean;
  command?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallStatusLineResult {
  target: StatusLineTarget;
  applied: boolean;
  changed: boolean;
  action: "install" | "uninstall";
  settingsPath: string;
  backupPath: string;
  diff: string;
  previousStatusLine: unknown;
  nextStatusLine: unknown;
}

const DEFAULT_COMMAND = "herdr-jev statusline";

function assertAllowedOption<T extends string>(
  raw: string,
  allowed: readonly T[],
  label: string,
): T {
  const normalized = raw.trim().toLowerCase() as T;
  if (!allowed.includes(normalized)) {
    throw new Error(`Unsupported statusline ${label} "${raw}". Supported: ${allowed.join(", ")}.`);
  }
  return normalized;
}

export function buildStatusLineCommand(
  options: StatusLineInstallStyleOptions & { command?: string } = {},
): string {
  if (options.command !== undefined) return options.command;
  const envPrefix: string[] = [];
  if (options.style !== undefined) {
    envPrefix.push(`HERDR_JEV_STATUSLINE_STYLE=${assertAllowedOption(options.style, STATUSLINE_STYLES, "style")}`);
  }
  if (options.theme !== undefined) {
    envPrefix.push(`HERDR_JEV_STATUSLINE_THEME=${assertAllowedOption(options.theme, STATUSLINE_THEMES, "theme")}`);
  }
  if (options.caps !== undefined) {
    envPrefix.push(`HERDR_JEV_STATUSLINE_CAPS=${assertAllowedOption(options.caps, STATUSLINE_CAPS, "caps")}`);
  }
  if (options.hud !== undefined) {
    envPrefix.push(`HERDR_JEV_STATUSLINE_HUD=${assertAllowedOption(options.hud, STATUSLINE_HUD_MODES, "hud")}`);
  }
  if (options.ascii) {
    envPrefix.push("HERDR_JEV_STATUSLINE_ASCII=1");
  }
  return envPrefix.length > 0 ? `${envPrefix.join(" ")} ${DEFAULT_COMMAND}` : DEFAULT_COMMAND;
}

function isManagedStatusLineCommand(cmd: unknown): boolean {
  if (typeof cmd !== "string") return false;
  return cmd === DEFAULT_COMMAND || cmd.endsWith(` ${DEFAULT_COMMAND}`);
}

export function normalizeStatusLineTarget(raw?: string): StatusLineTarget | "all" {
  const normalized = (raw ?? "claude").trim().toLowerCase();
  if (!normalized || normalized === "claude" || normalized === "claude-code") return "claude";
  if (normalized === "agy" || normalized === "antigravity") return "agy";
  if (normalized === "all") return "all";
  throw new Error(`Unsupported statusline target "${raw}". Supported targets: claude, agy, all.`);
}

export function defaultClaudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".claude", "settings.json");
}

export function defaultAgySettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".gemini", "antigravity-cli", "settings.json");
}

export function defaultStatusLineSettingsPath(
  target: StatusLineTarget,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return target === "agy" ? defaultAgySettingsPath(env) : defaultClaudeSettingsPath(env);
}

function assertNotSymlinkOrDir(filePath: string, label: string): void {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing ${label} symlink: ${filePath}`);
  }
  if (stat.isDirectory() || !stat.isFile()) {
    throw new Error(`Refusing non-file ${label}: ${filePath}`);
  }
}

function readJsonObject(path: string): Record<string, unknown> {
  assertNotSymlinkOrDir(path, "settings");
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON object in ${path}`);
  }
  return parsed as Record<string, unknown>;
}

function formatFieldLines(label: string, value: unknown): string[] {
  if (value === undefined) return [`  "${label}": <unset>`];
  const serialized = JSON.stringify({ [label]: value }, null, 2)
    .split("\n")
    .slice(1, -1);
  return serialized;
}

export function formatStatusLineDiff(previous: unknown, next: unknown): string {
  if (JSON.stringify(previous) === JSON.stringify(next)) {
    return "No changes to statusLine.";
  }
  const lines = ["--- statusLine (before)", "+++ statusLine (after)"];
  for (const line of formatFieldLines("statusLine", previous)) {
    lines.push(`- ${line}`);
  }
  for (const line of formatFieldLines("statusLine", next)) {
    lines.push(`+ ${line}`);
  }
  return lines.join("\n");
}

function writeJsonAtomic(path: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      void 0;
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      void 0;
    }
    throw err;
  }
}

export function installStatusLine(options: InstallStatusLineOptions = {}): InstallStatusLineResult {
  const env = options.env ?? process.env;
  const resolvedTarget = normalizeStatusLineTarget(options.target);
  if (resolvedTarget === "all") {
    throw new Error('Use installStatusLineForTargets({ target: "all" }) to install for multiple targets.');
  }
  const target: StatusLineTarget = resolvedTarget;
  const settingsPath = options.settingsPath ?? defaultStatusLineSettingsPath(target, env);
  const backupPath = options.backupPath ?? `${settingsPath}.jev-bak`;
  const command = buildStatusLineCommand(options);
  const dryRun = Boolean(options.dryRun);
  const uninstall = Boolean(options.uninstall);

  const current = readJsonObject(settingsPath);
  const previousStatusLine = current.statusLine;
  const next: Record<string, unknown> = { ...current };

  if (uninstall) {
    if (existsSync(backupPath)) {
      const backup = readJsonObject(backupPath);
      if (backup.statusLine !== undefined) {
        next.statusLine = backup.statusLine;
      } else {
        delete next.statusLine;
      }
    } else {
      delete next.statusLine;
    }
  } else {
    next.statusLine = { type: "command", command } satisfies StatusLineSetting;
  }

  const nextStatusLine = next.statusLine;
  const changed = JSON.stringify(previousStatusLine) !== JSON.stringify(nextStatusLine);
  const diff = formatStatusLineDiff(previousStatusLine, nextStatusLine);

  if (!dryRun && changed) {
    assertNotSymlinkOrDir(settingsPath, "settings");
    if (!uninstall && existsSync(settingsPath)) {
      const prevCmd = (previousStatusLine as { command?: unknown } | undefined)?.command;
      if (!existsSync(backupPath) || (!isManagedStatusLineCommand(prevCmd) && prevCmd !== command)) {
        assertNotSymlinkOrDir(backupPath, "backup");
        mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
        copyFileSync(settingsPath, backupPath);
        try {
          chmodSync(backupPath, 0o600);
        } catch {
          void 0;
        }
      }
    }
    writeJsonAtomic(settingsPath, next);
  }

  return {
    target,
    applied: !dryRun && changed,
    changed,
    action: uninstall ? "uninstall" : "install",
    settingsPath,
    backupPath,
    diff,
    previousStatusLine,
    nextStatusLine,
  };
}

export function installStatusLineForTargets(
  options: InstallStatusLineTargetsOptions = {},
): InstallStatusLineResult[] {
  const selector = normalizeStatusLineTarget(options.target);
  if (selector === "all") {
    if (options.settingsPath || options.backupPath) {
      throw new Error('Cannot pass explicit settingsPath or backupPath with target "all".');
    }
    const targets = ["claude", "agy"] as const;
    const shared = {
      uninstall: options.uninstall,
      command: options.command,
      style: options.style,
      theme: options.theme,
      caps: options.caps,
      hud: options.hud,
      ascii: options.ascii,
      env: options.env,
    };
    for (const target of targets) {
      installStatusLine({ target, ...shared, dryRun: true });
    }
    return targets.map((target) =>
      installStatusLine({ target, ...shared, dryRun: options.dryRun }),
    );
  }
  return [
    installStatusLine({
      target: selector,
      settingsPath: options.settingsPath,
      backupPath: options.backupPath,
      dryRun: options.dryRun,
      uninstall: options.uninstall,
      command: options.command,
      style: options.style,
      theme: options.theme,
      caps: options.caps,
      hud: options.hud,
      ascii: options.ascii,
      env: options.env,
    }),
  ];
}
