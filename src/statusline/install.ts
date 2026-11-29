import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface StatusLineSetting {
  type: "command";
  command: string;
}

export interface InstallStatusLineOptions {
  settingsPath?: string;
  backupPath?: string;
  dryRun?: boolean;
  uninstall?: boolean;
  command?: string;
  env?: NodeJS.ProcessEnv;
}

export interface InstallStatusLineResult {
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

export function defaultClaudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".claude", "settings.json");
}

function readJsonObject(path: string): Record<string, unknown> {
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
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function installStatusLine(options: InstallStatusLineOptions = {}): InstallStatusLineResult {
  const env = options.env ?? process.env;
  const settingsPath = options.settingsPath ?? defaultClaudeSettingsPath(env);
  const backupPath = options.backupPath ?? `${settingsPath}.jev-bak`;
  const command = options.command ?? DEFAULT_COMMAND;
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
    if (!uninstall && existsSync(settingsPath)) {
      const prevCmd = (previousStatusLine as { command?: unknown } | undefined)?.command;
      if (!existsSync(backupPath) || prevCmd !== command) {
        mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
        copyFileSync(settingsPath, backupPath);
      }
    }
    writeJsonAtomic(settingsPath, next);
  }

  return {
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
