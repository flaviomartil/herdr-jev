import { clipTerminalLine } from "../hud/terminal-width.js";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { healthFile, type HealthData } from "../failover/health.js";
import { readBoundedHead } from "../herdr/bounded-read.js";
import { defaultIsPidAlive } from "../herdr/file-lock.js";
import { ANSI_PATTERN, redactSecrets } from "../herdr/pane-text.js";
import { isTestGuardActive, legacyStateDir, resolveStateDir } from "../herdr/state-dir.js";
import { readBoundedEvents } from "../panes/event-reader.js";
import { resolveEffectiveStatusEvent, summarize } from "../panes/events.js";

const RECENT_RUN_LIMIT = 100;

export const STATUSLINE_STYLES = ["powerline", "arc", "minimal"] as const;
export type StatusLineStyle = (typeof STATUSLINE_STYLES)[number];

export const STATUSLINE_THEMES = [
  "arc",
  "tokyo-night",
  "catppuccin",
  "rose-pine",
  "nord",
  "dark",
] as const;
export type StatusLineTheme = (typeof STATUSLINE_THEMES)[number];

export const STATUSLINE_CAPS = ["powerline", "round", "minimal"] as const;
export type StatusLineCaps = (typeof STATUSLINE_CAPS)[number];

export const STATUSLINE_HUD_MODES = ["auto", "on", "off"] as const;
export type StatusLineHudMode = (typeof STATUSLINE_HUD_MODES)[number];

export interface StatusLineModelInput {
  id?: string;
  display_name?: string;
  effort?: string;
}

export interface StatusLineWorkspaceInput {
  current_dir?: string;
  project_dir?: string;
}

export interface StatusLineVcsInput {
  type?: string;
  branch?: string;
  dirty?: boolean | number;
  ahead?: number;
  behind?: number;
  conflicts?: number;
}

export interface StatusLineSubagentInput {
  name?: string;
  role?: string;
  status?: string;
  model?: string;
  activity?: string;
  task?: string;
  description?: string;
  elapsed_ms?: number;
  started_at?: number | string;
}

export interface StatusLineRateLimitEntry {
  kind?: string;
  window?: string;
  percentUsed?: number;
  used_percentage?: number;
  utilization?: number;
  remaining_percentage?: number;
  remainingPercent?: number;
  resets_at?: number | string;
  resetsAt?: number | string;
}

export interface StatusLineToolInput {
  name?: string;
  target?: string;
  status?: string;
  elapsed_ms?: number;
  started_at?: number | string;
}

export interface StatusLineTaskInput {
  title?: string;
  subject?: string;
  status?: string;
  completed?: number;
  total?: number;
}

export interface StatusLineContextUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export interface StatusLineContextInput {
  context_window_size?: number;
  used_percentage?: number;
  remaining_percentage?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
  current_usage?: StatusLineContextUsage | null;
}

export interface StatusLineCostInput {
  total_cost_usd?: number;
  budget_usd?: number;
  total_duration_ms?: number;
  total_api_duration_ms?: number;
  total_lines_added?: number;
  total_lines_removed?: number;
}

export interface StatusLineInput {
  session_id?: string;
  conversation_id?: string;
  cwd?: string;
  model?: StatusLineModelInput | string | null;
  workspace?: StatusLineWorkspaceInput | null;
  context_window?: StatusLineContextInput | null;
  cost?: StatusLineCostInput | null;
  effort?: string | { level?: string } | null;
  agent?: string | { name?: string } | null;
  agent_state?: string | null;
  tool_confirmation_pending?: boolean;
  vcs?: StatusLineVcsInput | null;
  subagents?: StatusLineSubagentInput[] | null;
  rate_limits?:
    | StatusLineRateLimitEntry[]
    | Record<string, StatusLineRateLimitEntry | null | undefined>
    | null;
  tools?: StatusLineToolInput[] | null;
  active_tools?: StatusLineToolInput[] | null;
  tasks?:
    | StatusLineTaskInput[]
    | { current?: string; completed?: number; total?: number }
    | null;
  output_style?: string | { name?: string } | null;
}

export interface StatusLineLockout {
  key: string;
  reason: string;
  until?: number;
}

export interface StatusLineWorktreeInfo {
  repo: string;
  name: string;
}

export interface StatusLineGitInfo {
  branch: string | null;
  detachedAt?: string | null;
  worktree?: StatusLineWorktreeInfo | null;
  dirty: number;
  staged?: number;
  unstaged?: number;
  untracked?: number;
  ahead?: number;
  behind?: number;
  conflicts?: number;
}

export interface StatusLineQuotaInfo {
  fiveHourPercent?: number | null;
  sevenDayPercent?: number | null;
  fiveHourResetAt?: number | null;
  sevenDayResetAt?: number | null;
  source?: string;
}

export interface StatusLineWorkerInfo {
  name: string;
  model?: string | null;
  activity?: string | null;
  elapsedMs?: number | null;
  status?: string | null;
}

export interface StatusLineState {
  activeRuns: number;
  lockouts: StatusLineLockout[];
  git?: StatusLineGitInfo | null;
  noColor?: boolean;
  style?: StatusLineStyle;
  theme?: StatusLineTheme;
  caps?: StatusLineCaps;
  hud?: StatusLineHudMode;
  ascii?: boolean;
  quota?: StatusLineQuotaInfo | null;
  activeWorkers?: StatusLineWorkerInfo[];
  now?: number;
}

export interface RenderStatusLineOptions {
  style?: StatusLineStyle;
  theme?: StatusLineTheme;
  caps?: StatusLineCaps;
  hud?: StatusLineHudMode;
  ascii?: boolean;
  noColor?: boolean;
  now?: number;
  env?: NodeJS.ProcessEnv;
}

const MAX_STDIN_BYTES = 64 * 1024;
const STDIN_TIMEOUT_MS = 2000;
const NO_UNTIL_TTL_MS = 86_400_000;
const GENERATED_ID_MIN_LENGTH = 12;
const GENERATED_ID_LENGTH = 6;
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"] as const;
const SHORT_COMMIT_LENGTH = 7;
const GIT_POINTER_MAX_BYTES = 4096;
const CLAUDE_USAGE_FRESH_MS = 15 * 60_000;
const BIDI_INVISIBLE_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const RESET = "\x1b[0m";
const BOLD_ON = "\x1b[1m";
const BOLD_OFF = "\x1b[22m";
const DIM_ON = "\x1b[2m";

// Explicit structured-field secret patterns (avoids redacting valid hyphenated branch/repo names)
const IDENTIFIER_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|glpat-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,})\b/g,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{6,}=*/gi,
  /\b(?:api[_-]?key|token|secret|password|passwd|credential)\s*[:=]\s*["']?[^\s"'&;]+["']?/gi,
  /([a-zA-Z][a-zA-Z0-9+.-]{1,20}:\/\/[^\s:@/]*):([^\s@/]{1,512})@/g,
];

interface SegmentPalette {
  readonly bg: string;
  readonly fg: string;
  readonly accent: string;
  readonly muted: string;
}

interface ThemePalette {
  readonly model: SegmentPalette;
  readonly workspace: SegmentPalette;
  readonly context: SegmentPalette;
  readonly contextWarn: SegmentPalette;
  readonly contextCrit: SegmentPalette;
  readonly quota: SegmentPalette;
  readonly metrics: SegmentPalette;
  readonly active: SegmentPalette;
  readonly alert: SegmentPalette;
  readonly primary: string;
  readonly text: string;
  readonly muted: string;
  readonly faint: string;
  readonly accent: string;
  readonly indigo: string;
  readonly success: string;
  readonly warn: string;
  readonly error: string;
  readonly added: string;
  readonly removed: string;
  readonly barEmpty: string;
}

const THEMES: Readonly<Record<StatusLineTheme, ThemePalette>> = {
  arc: {
    model: { bg: "#262b44", fg: "#f4f4f5", accent: "#818cf8", muted: "#a5b4fc" },
    workspace: { bg: "#1c1c22", fg: "#e4e4e7", accent: "#52a9ff", muted: "#94a3b8" },
    context: { bg: "#152524", fg: "#d1fae5", accent: "#34d399", muted: "#64748b" },
    contextWarn: { bg: "#332510", fg: "#fde68a", accent: "#fbbf24", muted: "#a16207" },
    contextCrit: { bg: "#3b171b", fg: "#fecaca", accent: "#f87171", muted: "#991b1b" },
    quota: { bg: "#1e202b", fg: "#cbd5e1", accent: "#52a9ff", muted: "#64748b" },
    metrics: { bg: "#151519", fg: "#b4b4bd", accent: "#cbd5e1", muted: "#6e6e78" },
    active: { bg: "#0e2f26", fg: "#6ee7b7", accent: "#34d399", muted: "#34d399" },
    alert: { bg: "#451a1f", fg: "#fca5a5", accent: "#f87171", muted: "#f87171" },
    primary: "#f4f4f5",
    text: "#d4d4dc",
    muted: "#8e8e98",
    faint: "#52525b",
    accent: "#52a9ff",
    indigo: "#818cf8",
    success: "#34d399",
    warn: "#fbbf24",
    error: "#f87171",
    added: "#34d399",
    removed: "#f87171",
    barEmpty: "#4b5563",
  },
  "tokyo-night": {
    model: { bg: "#292e42", fg: "#c0caf5", accent: "#bb9af7", muted: "#9aa5ce" },
    workspace: { bg: "#1f2335", fg: "#7aa2f7", accent: "#9ece6a", muted: "#565f89" },
    context: { bg: "#24283b", fg: "#c0caf5", accent: "#73daca", muted: "#565f89" },
    contextWarn: { bg: "#3d2f1e", fg: "#e0af68", accent: "#ff9e64", muted: "#8c6d46" },
    contextCrit: { bg: "#3b1d28", fg: "#f7768e", accent: "#f7768e", muted: "#914153" },
    quota: { bg: "#283457", fg: "#7dcfff", accent: "#7aa2f7", muted: "#565f89" },
    metrics: { bg: "#1a1b26", fg: "#a9b1d6", accent: "#9ece6a", muted: "#565f89" },
    active: { bg: "#1c3330", fg: "#73daca", accent: "#4fd6be", muted: "#4fd6be" },
    alert: { bg: "#3b1d28", fg: "#f7768e", accent: "#f7768e", muted: "#f7768e" },
    primary: "#c0caf5",
    text: "#a9b1d6",
    muted: "#7982a9",
    faint: "#565f89",
    accent: "#7aa2f7",
    indigo: "#bb9af7",
    success: "#9ece6a",
    warn: "#e0af68",
    error: "#f7768e",
    added: "#9ece6a",
    removed: "#f7768e",
    barEmpty: "#414868",
  },
  catppuccin: {
    model: { bg: "#313244", fg: "#cdd6f4", accent: "#cba6f7", muted: "#a6adc8" },
    workspace: { bg: "#1e1e2e", fg: "#89b4fa", accent: "#a6e3a1", muted: "#6c7086" },
    context: { bg: "#26283a", fg: "#cdd6f4", accent: "#94e2d5", muted: "#6c7086" },
    contextWarn: { bg: "#3d3020", fg: "#f9e2af", accent: "#fab387", muted: "#9e7c4f" },
    contextCrit: { bg: "#3f1f2b", fg: "#f38ba8", accent: "#f38ba8", muted: "#94495d" },
    quota: { bg: "#292c3e", fg: "#89dceb", accent: "#74c7ec", muted: "#6c7086" },
    metrics: { bg: "#181825", fg: "#bac2de", accent: "#a6adc8", muted: "#6c7086" },
    active: { bg: "#1e352d", fg: "#a6e3a1", accent: "#94e2d5", muted: "#a6e3a1" },
    alert: { bg: "#3f1f2b", fg: "#f38ba8", accent: "#f38ba8", muted: "#f38ba8" },
    primary: "#cdd6f4",
    text: "#bac2de",
    muted: "#9399b2",
    faint: "#585b70",
    accent: "#89b4fa",
    indigo: "#cba6f7",
    success: "#a6e3a1",
    warn: "#f9e2af",
    error: "#f38ba8",
    added: "#a6e3a1",
    removed: "#f38ba8",
    barEmpty: "#585b70",
  },
  "rose-pine": {
    model: { bg: "#26233a", fg: "#e0def4", accent: "#ebbcba", muted: "#908caa" },
    workspace: { bg: "#1f1d2e", fg: "#c4a7e7", accent: "#9ccfd8", muted: "#6e6a86" },
    context: { bg: "#2a273f", fg: "#e0def4", accent: "#9ccfd8", muted: "#6e6a86" },
    contextWarn: { bg: "#3c2f23", fg: "#f6c177", accent: "#f6c177", muted: "#9b784b" },
    contextCrit: { bg: "#3f1e2c", fg: "#eb6f92", accent: "#eb6f92", muted: "#91415a" },
    quota: { bg: "#232136", fg: "#9ccfd8", accent: "#c4a7e7", muted: "#6e6a86" },
    metrics: { bg: "#191724", fg: "#908caa", accent: "#e0def4", muted: "#6e6a86" },
    active: { bg: "#1e3136", fg: "#9ccfd8", accent: "#9ccfd8", muted: "#9ccfd8" },
    alert: { bg: "#3f1e2c", fg: "#eb6f92", accent: "#eb6f92", muted: "#eb6f92" },
    primary: "#e0def4",
    text: "#c4a7e7",
    muted: "#908caa",
    faint: "#6e6a86",
    accent: "#9ccfd8",
    indigo: "#c4a7e7",
    success: "#9ccfd8",
    warn: "#f6c177",
    error: "#eb6f92",
    added: "#9ccfd8",
    removed: "#eb6f92",
    barEmpty: "#524f67",
  },
  nord: {
    model: { bg: "#434c5e", fg: "#eceff4", accent: "#88c0d0", muted: "#d8dee9" },
    workspace: { bg: "#3b4252", fg: "#d8dee9", accent: "#a3be8c", muted: "#81a1c1" },
    context: { bg: "#2e3440", fg: "#e5e9f0", accent: "#8fbcbb", muted: "#616e88" },
    contextWarn: { bg: "#423326", fg: "#ebcb8b", accent: "#d08770", muted: "#947451" },
    contextCrit: { bg: "#452328", fg: "#eceff4", accent: "#bf616a", muted: "#bf616a" },
    quota: { bg: "#374152", fg: "#81a1c1", accent: "#88c0d0", muted: "#616e88" },
    metrics: { bg: "#292e39", fg: "#d8dee9", accent: "#8fbcbb", muted: "#616e88" },
    active: { bg: "#2c3f3d", fg: "#a3be8c", accent: "#8fbcbb", muted: "#a3be8c" },
    alert: { bg: "#452328", fg: "#ebcb8b", accent: "#bf616a", muted: "#bf616a" },
    primary: "#eceff4",
    text: "#d8dee9",
    muted: "#81a1c1",
    faint: "#616e88",
    accent: "#88c0d0",
    indigo: "#81a1c1",
    success: "#a3be8c",
    warn: "#ebcb8b",
    error: "#bf616a",
    added: "#a3be8c",
    removed: "#bf616a",
    barEmpty: "#4c566a",
  },
  dark: {
    model: { bg: "#303030", fg: "#ffffff", accent: "#e5e5e5", muted: "#a3a3a3" },
    workspace: { bg: "#222222", fg: "#f0f0f0", accent: "#60a5fa", muted: "#9ca3af" },
    context: { bg: "#2b2b2b", fg: "#e5e5e5", accent: "#4ade80", muted: "#737373" },
    contextWarn: { bg: "#422c0a", fg: "#fde047", accent: "#facc15", muted: "#a16207" },
    contextCrit: { bg: "#451414", fg: "#fca5a5", accent: "#f87171", muted: "#991b1b" },
    quota: { bg: "#262626", fg: "#d4d4d4", accent: "#38bdf8", muted: "#737373" },
    metrics: { bg: "#1a1a1a", fg: "#c4c4c4", accent: "#e5e5e5", muted: "#737373" },
    active: { bg: "#143524", fg: "#86efac", accent: "#4ade80", muted: "#4ade80" },
    alert: { bg: "#451414", fg: "#fca5a5", accent: "#f87171", muted: "#f87171" },
    primary: "#ffffff",
    text: "#e5e5e5",
    muted: "#a3a3a3",
    faint: "#666666",
    accent: "#60a5fa",
    indigo: "#a5b4fc",
    success: "#4ade80",
    warn: "#facc15",
    error: "#f87171",
    added: "#4ade80",
    removed: "#f87171",
    barEmpty: "#525252",
  },
};

const rgbCache = new Map<string, [number, number, number]>();

function parseHexRgb(hex: string): [number, number, number] {
  const cached = rgbCache.get(hex);
  if (cached) return cached;
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const r = Number.parseInt(clean.slice(0, 2), 16) || 0;
  const g = Number.parseInt(clean.slice(2, 4), 16) || 0;
  const b = Number.parseInt(clean.slice(4, 6), 16) || 0;
  const rgb: [number, number, number] = [r, g, b];
  rgbCache.set(hex, rgb);
  return rgb;
}

function rgbToAnsi256(r: number, g: number, b: number): number {
  if (r === g && g === b) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return Math.round(((r - 8) / 247) * 24) + 232;
  }
  return 16 + 36 * Math.round((r / 255) * 5) + 6 * Math.round((g / 255) * 5) + Math.round((b / 255) * 5);
}

function fgCode(hex: string, ansi256: boolean): string {
  const [r, g, b] = parseHexRgb(hex);
  return ansi256 ? `\x1b[38;5;${rgbToAnsi256(r, g, b)}m` : `\x1b[38;2;${r};${g};${b}m`;
}

function bgCode(hex: string, ansi256: boolean): string {
  const [r, g, b] = parseHexRgb(hex);
  return ansi256 ? `\x1b[48;5;${rgbToAnsi256(r, g, b)}m` : `\x1b[48;2;${r};${g};${b}m`;
}

function paintFg(text: string, hex: string, color: boolean, ansi256: boolean, bold = false): string {
  if (!color || !text) return text;
  return `${bold ? BOLD_ON : ""}${fgCode(hex, ansi256)}${text}${RESET}`;
}

export function normalizeStatusLineStyle(raw?: string | null): StatusLineStyle {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "arc" || value === "hairline") return "arc";
  if (value === "minimal" || value === "compact") return "minimal";
  if (value === "powerline" || value === "pill" || value === "capsule") return "powerline";
  return "powerline";
}

export function normalizeStatusLineTheme(raw?: string | null): StatusLineTheme {
  const value = (raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (value === "tokyo-night" || value === "tokyonight") return "tokyo-night";
  if (value === "catppuccin" || value === "catppuccin-mocha" || value === "mocha") return "catppuccin";
  if (value === "rose-pine" || value === "rosepine") return "rose-pine";
  if (value === "nord") return "nord";
  if (value === "dark" || value === "neutral") return "dark";
  return "arc";
}

export function normalizeStatusLineCaps(raw?: string | null): StatusLineCaps {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "round" || value === "rounded" || value === "pill" || value === "capsule") return "round";
  if (value === "minimal" || value === "flat" || value === "none") return "minimal";
  return "powerline";
}

export function normalizeStatusLineHud(raw?: string | null): StatusLineHudMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "on" || value === "always" || value === "1" || value === "true") return "on";
  if (value === "off" || value === "never" || value === "0" || value === "false") return "off";
  return "auto";
}

function parseBoolEnv(raw?: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (!norm) return undefined;
  if (norm === "1" || norm === "true" || norm === "yes" || norm === "on") return true;
  if (norm === "0" || norm === "false" || norm === "no" || norm === "off") return false;
  return undefined;
}

function isColorDisabledByEnv(env: NodeJS.ProcessEnv): boolean {
  if (env.NO_COLOR) return true;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== "0") return false;
  if (env.TERM === "dumb" && !env.COLORTERM) return true;
  return false;
}

function truncateAnsi(text: string, maxWidth: number, ascii = false): string {
  return clipTerminalLine(text, maxWidth, ascii ? "." : "…");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectHomeDirs(env?: NodeJS.ProcessEnv): string[] {
  const rawHomes = [env?.HOME, env?.USERPROFILE, process.env.HOME, homedir()];
  const unique = new Set<string>();
  for (const h of rawHomes) {
    const trimmed = h?.trim().replace(/[\\/]+$/, "");
    if (trimmed && trimmed !== "/" && trimmed.length > 1) {
      unique.add(trimmed);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

export function collapseHomePath(text: string, env?: NodeJS.ProcessEnv): string {
  if (!text || (!text.includes("/") && !text.includes("\\"))) return text;
  let out = text;
  for (const home of collectHomeDirs(env)) {
    if (!out.includes(home)) continue;
    const re = new RegExp(`(^|[\\s:=("'])${escapeRegExp(home)}(?=$|[\\\\/\\s"')\\]])`, "g");
    out = out.replace(re, "$1~");
  }
  return out;
}

function redactIdentifierSecrets(text: string): string {
  let out = text;
  for (const re of IDENTIFIER_SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix?: string) => {
      if (typeof prefix === "string" && match.includes("://") && match.includes("@")) {
        return `${prefix}:[REDACTED]@`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

export function sanitizeStatusLineText(
  raw: unknown,
  maxLen = 80,
  options: { env?: NodeJS.ProcessEnv; strictSecrets?: boolean } = {},
): string {
  if (typeof raw !== "string" || !raw) return "";
  let cleaned = raw
    .replace(ANSI_PATTERN, "")
    .replace(BIDI_INVISIBLE_RE, "")
    .replace(/[\r\n\t]+/g, " ");
  cleaned = options.strictSecrets ? redactSecrets(cleaned) : redactIdentifierSecrets(cleaned);
  cleaned = collapseHomePath(cleaned, options.env).replace(/\s+/g, " ").trim();
  return maxLen > 0 ? clipTerminalLine(cleaned, maxLen) : cleaned;
}

function toAsciiClean(text: string): string {
  return text.replace(/…/g, ".");
}

function modelLabel(input: StatusLineInput, env?: NodeJS.ProcessEnv): string {
  const model = input.model;
  if (typeof model === "string") {
    const clean = sanitizeStatusLineText(model, 48, { env });
    if (clean) return clean;
  }
  if (model && typeof model === "object") {
    const raw = model.display_name?.trim() || model.id?.trim();
    const clean = sanitizeStatusLineText(raw, 48, { env });
    if (clean) return clean;
  }
  if (input.conversation_id || input.agent_state) return "agy";
  return "claude";
}

function shortModelForHud(raw: string | null | undefined, env?: NodeJS.ProcessEnv): string | null {
  const clean = sanitizeStatusLineText(raw, 64, { env });
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (lower.includes("opus")) return "opus";
  if (lower.includes("sonnet")) return "sonnet";
  if (lower.includes("haiku")) return "haiku";
  if (lower.includes("fable")) return "fable";
  const gptMatch = lower.match(/gpt-\d+(?:\.\d+)?/);
  if (gptMatch) return gptMatch[0];
  const geminiMatch = lower.match(/gemini-\d+(?:[.-]\d+)?/);
  if (geminiMatch) return geminiMatch[0].replace(/-(\d+)$/, ".$1");
  const slashIdx = clean.lastIndexOf("/");
  const leaf = slashIdx > 0 && slashIdx < clean.length - 1 ? clean.slice(slashIdx + 1) : clean;
  return clipTerminalLine(leaf, 24);
}

function effortLabel(input: StatusLineInput, env?: NodeJS.ProcessEnv): string | null {
  const effort = input.effort;
  if (typeof effort === "string") {
    const clean = sanitizeStatusLineText(effort, 16, { env });
    if (clean) return clean;
  }
  if (effort && typeof effort === "object" && typeof effort.level === "string") {
    const clean = sanitizeStatusLineText(effort.level, 16, { env });
    if (clean) return clean;
  }
  if (input.model && typeof input.model === "object" && typeof input.model.effort === "string") {
    const clean = sanitizeStatusLineText(input.model.effort, 16, { env });
    if (clean) return clean;
  }
  return null;
}

function formatEffortForWidth(effort: string | null, compact: boolean): string | null {
  if (!effort) return null;
  if (compact && effort.toLowerCase() === "medium") return "med";
  return effort;
}

function agentLabel(agent: StatusLineInput["agent"], env?: NodeJS.ProcessEnv): string | null {
  if (typeof agent === "string") {
    const clean = sanitizeStatusLineText(agent, 28, { env });
    return clean || null;
  }
  if (agent && typeof agent === "object" && typeof agent.name === "string") {
    const clean = sanitizeStatusLineText(agent.name, 28, { env });
    return clean || null;
  }
  return null;
}

function isRunningStatus(status?: string | null): boolean {
  if (typeof status !== "string") return false;
  const s = status.trim().toLowerCase();
  return s === "running" || s === "in_progress" || s === "active" || s === "working" || s === "blocked";
}

function countRunningSubagents(subagents: StatusLineInput["subagents"]): number {
  if (!Array.isArray(subagents)) return 0;
  return subagents.filter((s) => s && isRunningStatus(s.status)).length;
}

function contextPercentage(ctx: StatusLineInput["context_window"]): number {
  if (!ctx) return 0;
  if (typeof ctx.used_percentage === "number" && Number.isFinite(ctx.used_percentage)) {
    return Math.max(0, Math.min(100, Math.round(ctx.used_percentage)));
  }
  if (typeof ctx.remaining_percentage === "number" && Number.isFinite(ctx.remaining_percentage)) {
    return Math.max(0, Math.min(100, Math.round(100 - ctx.remaining_percentage)));
  }
  const size = ctx.context_window_size;
  if (typeof size === "number" && size > 0 && ctx.current_usage) {
    const u = ctx.current_usage;
    const used = (u.input_tokens ?? 0)
      + (u.cache_creation_input_tokens ?? 0)
      + (u.cache_read_input_tokens ?? 0)
      + (u.output_tokens ?? 0);
    return Math.max(0, Math.min(100, Math.round((used / size) * 100)));
  }
  return 0;
}

function contextTokens(ctx: StatusLineInput["context_window"], pct: number): number {
  if (!ctx) return 0;
  const u = ctx.current_usage;
  if (u) {
    const currentUsed = (u.input_tokens ?? 0)
      + (u.cache_creation_input_tokens ?? 0)
      + (u.cache_read_input_tokens ?? 0)
      + (u.output_tokens ?? 0);
    if (currentUsed > 0) return currentUsed;
  }
  const totalIn = ctx.total_input_tokens ?? 0;
  const totalOut = ctx.total_output_tokens ?? 0;
  if (totalIn > 0 || totalOut > 0) return totalIn + totalOut;
  if (typeof ctx.context_window_size === "number" && ctx.context_window_size > 0 && pct > 0) {
    return Math.round((pct / 100) * ctx.context_window_size);
  }
  return 0;
}

function cacheHitPercent(ctx: StatusLineInput["context_window"]): number | null {
  const u = ctx?.current_usage;
  if (!u) return null;
  const read = u.cache_read_input_tokens ?? 0;
  if (read <= 0) return null;
  const denom = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + read;
  if (denom <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((read / denom) * 100)));
}

function formatDuration(ms?: number | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const sec = Math.floor(ms / 1000);
  if (sec <= 0) return "";
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m${String(remSec).padStart(2, "0")}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${String(remMin).padStart(2, "0")}m`;
}

function formatCost(usd?: number | null): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return "";
  if (usd < 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

function parsePositiveBudgetUsd(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function resolveSessionBudgetUsd(
  cost: StatusLineCostInput | null | undefined,
  env?: NodeJS.ProcessEnv,
): number | null {
  if (cost && cost.budget_usd != null) {
    return parsePositiveBudgetUsd(cost.budget_usd);
  }
  return parsePositiveBudgetUsd(env?.HERDR_JEV_SESSION_BUDGET_USD);
}

function formatBudgetCap(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2).replace(/\.00$/, "")}`;
}

function formatCostWithBudget(
  cost: StatusLineCostInput | null | undefined,
  env?: NodeJS.ProcessEnv,
): { text: string; budgetPct: number | null } {
  const base = formatCost(cost?.total_cost_usd);
  if (!base) return { text: "", budgetPct: null };
  const budget = resolveSessionBudgetUsd(cost, env);
  if (budget === null) return { text: base, budgetPct: null };
  const spend = cost!.total_cost_usd!;
  const pct = Math.max(0, Math.round((spend / budget) * 100));
  return { text: `${base}/${formatBudgetCap(budget)} ${pct}%`, budgetPct: pct };
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (count >= 100_000) {
    return `${Math.round(count / 1_000)}k`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(count));
}

function repoBasename(input: StatusLineInput, env?: NodeJS.ProcessEnv): string {
  const dir = input.workspace?.current_dir?.trim()
    || input.workspace?.project_dir?.trim()
    || input.cwd?.trim();
  if (!dir) return "";
  const resolved = dir === "." || dir.startsWith("./") || dir.startsWith("../") ? resolve(dir) : dir;
  const collapsed = collapseHomePath(resolved, env);
  if (collapsed === "~") return "~";
  const base = basename(resolved) || collapsed;
  return sanitizeStatusLineText(base, 36, { env });
}

interface ResolvedGit {
  branch: string;
  worktree: StatusLineWorktreeInfo | null;
  dirtyCount: number | null;
  dirtyFlag: boolean;
  ahead: number;
  behind: number;
  conflicts: number;
}

function isHexCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function readableWorktreeName(name: string): string {
  let start = name.length;
  while (start > 0 && isHexCode(name.charCodeAt(start - 1))) start -= 1;
  const id = name.slice(start);
  const separated = start === 0 || "-_.".includes(name.charAt(start - 1));
  if (id.length < GENERATED_ID_MIN_LENGTH || !separated || !/\d/.test(id) || !/[a-f]/i.test(id)) return name;
  return `${name.slice(0, start)}${id.slice(0, GENERATED_ID_LENGTH)}…`;
}

function resolveWorktree(
  worktree: StatusLineWorktreeInfo | null | undefined,
  env?: NodeJS.ProcessEnv,
): StatusLineWorktreeInfo | null {
  if (!worktree) return null;
  const repo = sanitizeStatusLineText(worktree.repo, 36, { env });
  const name = sanitizeStatusLineText(readableWorktreeName(worktree.name), 28, { env });
  return repo && name ? { repo, name } : null;
}

function resolveBranchLabel(
  branch: string,
  detachedAt: string | null | undefined,
  env?: NodeJS.ProcessEnv,
): string {
  const label = sanitizeStatusLineText(branch, 48, { env });
  const sha = branch === "HEAD" ? sanitizeStatusLineText(detachedAt, 12, { env }) : "";
  return sha ? `${label}@${sha}` : label;
}

function gitMarkers(ascii: boolean): { branch: string; worktree: string } {
  return ascii ? { branch: "br:", worktree: "wt:" } : { branch: "⎇ ", worktree: "⌂ " };
}

function resolveGitInfo(
  git: StatusLineGitInfo | null | undefined,
  vcs: StatusLineInput["vcs"],
  env?: NodeJS.ProcessEnv,
): ResolvedGit | null {
  if (git && git.branch) {
    const branch = resolveBranchLabel(git.branch, git.detachedAt, env);
    if (!branch) return null;
    return {
      branch,
      worktree: resolveWorktree(git.worktree, env),
      dirtyCount: git.dirty > 0 ? git.dirty : 0,
      dirtyFlag: git.dirty > 0,
      ahead: typeof git.ahead === "number" && git.ahead > 0 ? Math.floor(git.ahead) : 0,
      behind: typeof git.behind === "number" && git.behind > 0 ? Math.floor(git.behind) : 0,
      conflicts: typeof git.conflicts === "number" && git.conflicts > 0 ? Math.floor(git.conflicts) : 0,
    };
  }
  if (vcs && typeof vcs.branch === "string" && vcs.branch.trim()) {
    const branch = sanitizeStatusLineText(vcs.branch, 48, { env });
    if (!branch) return null;
    const dirtyCount = typeof vcs.dirty === "number" && Number.isFinite(vcs.dirty) ? vcs.dirty : null;
    const dirtyFlag = dirtyCount !== null ? dirtyCount > 0 : Boolean(vcs.dirty);
    return {
      branch,
      worktree: null,
      dirtyCount,
      dirtyFlag,
      ahead: typeof vcs.ahead === "number" && vcs.ahead > 0 ? Math.floor(vcs.ahead) : 0,
      behind: typeof vcs.behind === "number" && vcs.behind > 0 ? Math.floor(vcs.behind) : 0,
      conflicts: typeof vcs.conflicts === "number" && vcs.conflicts > 0 ? Math.floor(vcs.conflicts) : 0,
    };
  }
  return null;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function extractPercentUsed(entry: StatusLineRateLimitEntry | null | undefined, now: number): number | null {
  if (!entry || typeof entry !== "object") return null;
  const resetAt = parseTimestampMs(entry.resets_at ?? entry.resetsAt);
  if (resetAt !== null && resetAt <= now) return null;
  const raw =
    typeof entry.percentUsed === "number"
      ? entry.percentUsed
      : typeof entry.used_percentage === "number"
        ? entry.used_percentage
        : typeof entry.utilization === "number"
          ? entry.utilization
          : typeof entry.remaining_percentage === "number"
            ? 100 - entry.remaining_percentage
            : typeof entry.remainingPercent === "number"
              ? 100 - entry.remainingPercent
              : null;
  if (raw === null || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function normalizeRateLimitWindow(raw?: string): "5h" | "7d" | null {
  const norm = (raw ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (norm === "fivehour" || norm === "5h" || norm === "session") return "5h";
  if (norm === "sevenday" || norm === "7d" || norm === "weekly" || norm === "week") return "7d";
  return null;
}

function resolveQuotaInfo(
  inputLimits: StatusLineInput["rate_limits"],
  stateQuota: StatusLineQuotaInfo | null | undefined,
  now: number,
): { fiveHour: number | null; sevenDay: number | null } {
  let fiveHour: number | null = null;
  let sevenDay: number | null = null;

  if (Array.isArray(inputLimits)) {
    for (const item of inputLimits) {
      if (!item || typeof item !== "object") continue;
      const win = normalizeRateLimitWindow(item.kind ?? item.window);
      const pct = extractPercentUsed(item, now);
      if (pct === null) continue;
      if (win === "5h" && fiveHour === null) fiveHour = pct;
      else if (win === "7d" && sevenDay === null) sevenDay = pct;
    }
  } else if (inputLimits && typeof inputLimits === "object") {
    for (const [key, entry] of Object.entries(inputLimits)) {
      const win = normalizeRateLimitWindow(entry?.kind ?? entry?.window ?? key);
      const pct = extractPercentUsed(entry, now);
      if (pct === null) continue;
      if (win === "5h" && fiveHour === null) fiveHour = pct;
      else if (win === "7d" && sevenDay === null) sevenDay = pct;
    }
  }

  if (stateQuota) {
    if (
      fiveHour === null
      && typeof stateQuota.fiveHourPercent === "number"
      && Number.isFinite(stateQuota.fiveHourPercent)
      && (stateQuota.fiveHourResetAt == null || stateQuota.fiveHourResetAt > now)
    ) {
      fiveHour = Math.max(0, Math.min(100, Math.round(stateQuota.fiveHourPercent)));
    }
    if (
      sevenDay === null
      && typeof stateQuota.sevenDayPercent === "number"
      && Number.isFinite(stateQuota.sevenDayPercent)
      && (stateQuota.sevenDayResetAt == null || stateQuota.sevenDayResetAt > now)
    ) {
      sevenDay = Math.max(0, Math.min(100, Math.round(stateQuota.sevenDayPercent)));
    }
  }

  return { fiveHour, sevenDay };
}

interface HudEntry {
  kind: "agent" | "tool" | "task";
  name: string;
  model?: string | null;
  detail?: string | null;
  elapsed?: string | null;
  blocked?: boolean;
}

function collectHudEntries(
  input: StatusLineInput,
  state: StatusLineState,
  now: number,
  env?: NodeJS.ProcessEnv,
): HudEntry[] {
  const entries: HudEntry[] = [];
  const seen = new Set<string>();

  if (Array.isArray(input.subagents)) {
    for (const sub of input.subagents) {
      if (!sub || !isRunningStatus(sub.status)) continue;
      const name = sanitizeStatusLineText(sub.name || sub.role || "subagent", 24, { env });
      if (!name) continue;
      const model = shortModelForHud(sub.model, env);
      const rawDetail = sub.activity || sub.task || sub.description || (sub.name && sub.role ? sub.role : "");
      const detail = sanitizeStatusLineText(rawDetail, 34, { env, strictSecrets: true }) || null;
      const startedMs = parseTimestampMs(sub.started_at);
      const elapsedMs = typeof sub.elapsed_ms === "number" && Number.isFinite(sub.elapsed_ms)
        ? sub.elapsed_ms
        : startedMs !== null
          ? Math.max(0, now - startedMs)
          : null;
      const key = `agent:${name}:${model ?? ""}:${detail ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        kind: "agent",
        name,
        model: model && model.toLowerCase() !== name.toLowerCase() ? model : null,
        detail,
        elapsed: formatDuration(elapsedMs) || null,
        blocked: sub.status?.trim().toLowerCase() === "blocked",
      });
    }
  }

  if (Array.isArray(state.activeWorkers)) {
    for (const worker of state.activeWorkers) {
      if (!worker || !worker.name) continue;
      const name = sanitizeStatusLineText(worker.name, 24, { env });
      if (!name) continue;
      const model = shortModelForHud(worker.model, env);
      const detail = sanitizeStatusLineText(worker.activity, 34, { env, strictSecrets: true }) || null;
      const key = `worker:${name}:${model ?? ""}:${detail ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        kind: "agent",
        name,
        model: model && model.toLowerCase() !== name.toLowerCase() ? model : null,
        detail,
        elapsed: formatDuration(worker.elapsedMs) || null,
        blocked: worker.status?.trim().toLowerCase() === "blocked",
      });
    }
  }

  const rawTools = [
    ...(Array.isArray(input.active_tools) ? input.active_tools : []),
    ...(Array.isArray(input.tools) ? input.tools : []),
  ];
  for (const tool of rawTools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.status && !isRunningStatus(tool.status) && tool.status.trim().toLowerCase() !== "pending") {
      continue;
    }
    const name = sanitizeStatusLineText(tool.name, 20, { env });
    if (!name) continue;
    const target = sanitizeStatusLineText(tool.target, 32, { env, strictSecrets: true }) || null;
    const startedMs = parseTimestampMs(tool.started_at);
    const elapsedMs = typeof tool.elapsed_ms === "number" && Number.isFinite(tool.elapsed_ms)
      ? tool.elapsed_ms
      : startedMs !== null
        ? Math.max(0, now - startedMs)
        : null;
    const key = `tool:${name}:${target ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      kind: "tool",
      name,
      detail: target,
      elapsed: formatDuration(elapsedMs) || null,
    });
  }

  if (Array.isArray(input.tasks)) {
    const total = input.tasks.length;
    const completed = input.tasks.filter((t) => {
      const s = t?.status?.trim().toLowerCase();
      return s === "done" || s === "completed";
    }).length;
    const activeTask = input.tasks.find((t) => t && isRunningStatus(t.status));
    if (activeTask) {
      const title = sanitizeStatusLineText(activeTask.title || activeTask.subject, 36, { env, strictSecrets: true });
      if (title) {
        entries.push({
          kind: "task",
          name: total > 1 ? `task ${completed + 1}/${total}` : "task",
          detail: title,
        });
      }
    }
  } else if (input.tasks && typeof input.tasks === "object") {
    const title = sanitizeStatusLineText(input.tasks.current, 36, { env, strictSecrets: true });
    if (title) {
      const total = typeof input.tasks.total === "number" && input.tasks.total > 0 ? input.tasks.total : 0;
      const completed = typeof input.tasks.completed === "number" && input.tasks.completed >= 0 ? input.tasks.completed : 0;
      entries.push({
        kind: "task",
        name: total > 0 ? `task ${completed}/${total}` : "task",
        detail: title,
      });
    }
  }

  return entries;
}

interface PowerlineSegment {
  readonly id: "model" | "workspace" | "context" | "quota" | "metrics" | "active" | "alert";
  readonly palette: SegmentPalette;
  readonly body: string;
  readonly plain: string;
}

interface RenderContext {
  theme: ThemePalette;
  color: boolean;
  ansi256: boolean;
  ascii: boolean;
  caps: StatusLineCaps;
  env?: NodeJS.ProcessEnv;
}

function buildContextBarInSeg(
  pct: number,
  barWidth: number,
  filledHex: string,
  emptyHex: string,
  baseFgHex: string,
  ctx: RenderContext,
): { styled: string; plain: string } {
  const filledCount = Math.round((pct / 100) * barWidth);
  const emptyCount = Math.max(0, barWidth - filledCount);
  const fillChar = ctx.ascii ? "=" : "━";
  const emptyChar = ctx.ascii ? "-" : "─";
  const filledStr = fillChar.repeat(filledCount);
  const emptyStr = emptyChar.repeat(emptyCount);
  const plain = `${filledStr}${emptyStr}`;
  if (!ctx.color) return { styled: plain, plain };
  const f = filledCount > 0 ? `${fgCode(filledHex, ctx.ansi256)}${filledStr}` : "";
  const e = emptyCount > 0 ? `${fgCode(emptyHex, ctx.ansi256)}${emptyStr}` : "";
  return { styled: `${f}${e}${fgCode(baseFgHex, ctx.ansi256)}`, plain };
}

function buildAlertPlain(
  input: StatusLineInput,
  lockouts: readonly StatusLineLockout[],
  compact: boolean,
  env?: NodeJS.ProcessEnv,
): { text: string; isWarnOnly: boolean } | null {
  const parts: string[] = [];
  let hasError = false;
  if (input.tool_confirmation_pending) {
    parts.push("! confirm");
  } else if (input.agent_state === "error") {
    parts.push("! error");
    hasError = true;
  }
  if (lockouts.length > 0) {
    hasError = true;
    if (compact) {
      const noun = lockouts.length === 1 ? "lockout" : "lockouts";
      parts.push(`! ${lockouts.length} ${noun}`);
    } else {
      const shown = lockouts
        .slice(0, 2)
        .map((l) => {
          const key = sanitizeStatusLineText(l.key, 32, { env }) || "model";
          const reason = sanitizeStatusLineText(l.reason, 20, { env }) || "locked";
          return `${key} (${reason})`;
        })
        .join(", ");
      const extra = lockouts.length > 2 ? ` +${lockouts.length - 2}` : "";
      parts.push(`! ${shown}${extra}`);
    }
  }
  if (parts.length === 0) return null;
  return { text: parts.join(" · "), isWarnOnly: !hasError };
}

interface PowerlineLayoutLevel {
  barWidth: number;
  showTokens: boolean;
  showBar: boolean;
  showQuota: boolean;
  showMetrics: boolean;
  showLinesDelta: boolean;
  showCache: boolean;
  showAgent: boolean;
  showRepo: boolean;
  showWorktree: boolean;
  compactEffort: boolean;
  compactAlerts: boolean;
}

function buildPowerlineSegments(
  input: StatusLineInput,
  state: StatusLineState,
  quota: { fiveHour: number | null; sevenDay: number | null },
  activeCount: number,
  level: PowerlineLayoutLevel,
  ctx: RenderContext,
): PowerlineSegment[] {
  const { theme, color, ansi256, ascii, env } = ctx;
  const dotPlain = ascii ? " / " : " · ";
  const segments: PowerlineSegment[] = [];

  // 1. Model + effort (+ optional @agent)
  {
    const pal = theme.model;
    const model = modelLabel(input, env);
    const effort = formatEffortForWidth(effortLabel(input, env), level.compactEffort);
    const agent = level.showAgent ? agentLabel(input.agent, env) : null;
    const icon = ascii ? "" : "◆";
    const plainParts = [
      ...(icon ? [icon] : []),
      model,
      ...(effort ? [effort] : []),
      ...(agent ? [`@${agent}`] : []),
    ];
    const plain = plainParts.join(" ");
    let body = plain;
    if (color) {
      const pieces: string[] = [];
      if (icon) pieces.push(`${fgCode(pal.accent, ansi256)}${icon}`);
      pieces.push(`${BOLD_ON}${fgCode(pal.fg, ansi256)}${model}${BOLD_OFF}`);
      if (effort) pieces.push(`${fgCode(pal.muted, ansi256)}${effort}`);
      if (agent) pieces.push(`${fgCode(pal.accent, ansi256)}@${agent}`);
      body = pieces.join(" ");
    }
    segments.push({ id: "model", palette: pal, body, plain });
  }

  // 2. Project dir + Git branch + dirty/ahead/behind/conflicts
  {
    const git = resolveGitInfo(state.git, input.vcs, env);
    const repo = level.showRepo ? (git?.worktree?.repo ?? repoBasename(input, env)) : "";
    if (repo || git) {
      const pal = theme.workspace;
      const markers = gitMarkers(ascii);
      const gap = ascii ? " " : "  ";
      const plainParts: string[] = [];
      const styledParts: string[] = [];
      if (repo) {
        plainParts.push(repo);
        styledParts.push(color ? `${fgCode(pal.fg, ansi256)}${repo}` : repo);
      }
      if (git) {
        const branchSpacer = repo ? gap : "";
        const branchPlain = `${branchSpacer}${markers.branch}${git.branch}`;
        plainParts.push(branchPlain);
        styledParts.push(color ? `${branchSpacer}${fgCode(pal.accent, ansi256)}${markers.branch}${git.branch}` : branchPlain);
        if (git.conflicts > 0) {
          const cf = `!${git.conflicts}`;
          plainParts.push(` ${cf}`);
          styledParts.push(color ? ` ${BOLD_ON}${fgCode(theme.error, ansi256)}${cf}${BOLD_OFF}` : ` ${cf}`);
        }
        if (git.dirtyFlag) {
          const dirty = git.dirtyCount !== null ? `*${git.dirtyCount}` : "*";
          plainParts.push(` ${dirty}`);
          styledParts.push(color ? ` ${fgCode(theme.warn, ansi256)}${dirty}` : ` ${dirty}`);
        }
        if (git.ahead > 0) {
          const up = ascii ? `+${git.ahead}` : `↑${git.ahead}`;
          plainParts.push(` ${up}`);
          styledParts.push(color ? ` ${fgCode(theme.success, ansi256)}${up}` : ` ${up}`);
        }
        if (git.behind > 0) {
          const down = ascii ? `-${git.behind}` : `↓${git.behind}`;
          plainParts.push(` ${down}`);
          styledParts.push(color ? ` ${fgCode(theme.error, ansi256)}${down}` : ` ${down}`);
        }
        if (git.worktree && level.showWorktree) {
          const wtPlain = `${gap}${markers.worktree}${git.worktree.name}`;
          plainParts.push(wtPlain);
          styledParts.push(color ? `${gap}${fgCode(pal.fg, ansi256)}${markers.worktree}${git.worktree.name}` : wtPlain);
        }
      }
      segments.push({
        id: "workspace",
        palette: pal,
        body: styledParts.join(""),
        plain: plainParts.join(""),
      });
    }
  }

  // 3. Context bar + % + tokens
  {
    const pct = contextPercentage(input.context_window);
    const tokens = level.showTokens ? contextTokens(input.context_window, pct) : 0;
    const pal = pct >= 85 ? theme.contextCrit : pct >= 65 ? theme.contextWarn : theme.context;
    const partsPlain: string[] = [];
    const partsStyled: string[] = [];

    if (level.showBar && level.barWidth > 0) {
      const bar = buildContextBarInSeg(pct, level.barWidth, pal.accent, theme.barEmpty, pal.fg, ctx);
      partsPlain.push(bar.plain);
      partsStyled.push(bar.styled);
    }

    const pctStr = `${pct}%`;
    partsPlain.push(pctStr);
    partsStyled.push(color ? `${BOLD_ON}${fgCode(pal.fg, ansi256)}${pctStr}${BOLD_OFF}` : pctStr);

    if (tokens > 0) {
      const tokStr = formatTokenCount(tokens);
      partsPlain.push(tokStr);
      partsStyled.push(color ? `${fgCode(pal.muted === pal.accent ? pal.fg : theme.muted, ansi256)}${tokStr}` : tokStr);
    }

    segments.push({
      id: "context",
      palette: pal,
      body: partsStyled.join(" "),
      plain: partsPlain.join(" "),
    });
  }

  // 4. Quota / rate-limit health (hidden if unavailable)
  if (level.showQuota && (quota.fiveHour !== null || quota.sevenDay !== null)) {
    const worst = Math.max(quota.fiveHour ?? 0, quota.sevenDay ?? 0);
    const pal = worst >= 90 ? theme.contextCrit : worst >= 75 ? theme.contextWarn : theme.quota;
    const qPlain: string[] = [];
    const qStyled: string[] = [];
    const fmtWindow = (label: string, val: number) => {
      const text = `${label} ${val}%`;
      qPlain.push(text);
      if (!color) {
        qStyled.push(text);
      } else {
        const valColor = val >= 90 ? theme.error : val >= 75 ? theme.warn : pal.fg;
        qStyled.push(`${fgCode(pal.muted, ansi256)}${label} ${fgCode(valColor, ansi256)}${val}%`);
      }
    };
    if (quota.fiveHour !== null) fmtWindow("5h", quota.fiveHour);
    if (quota.sevenDay !== null) fmtWindow("7d", quota.sevenDay);
    const sepStyled = color ? `${fgCode(pal.muted, ansi256)}${dotPlain}` : dotPlain;
    segments.push({
      id: "quota",
      palette: pal,
      body: qStyled.join(sepStyled),
      plain: qPlain.join(dotPlain),
    });
  }

  // 5. Session cost + duration + lines delta (+ optional cache hit rate)
  if (level.showMetrics) {
    const costInfo = formatCostWithBudget(input.cost, env);
    const dur = formatDuration(input.cost?.total_duration_ms);
    const added = typeof input.cost?.total_lines_added === "number" && input.cost.total_lines_added > 0
      ? Math.floor(input.cost.total_lines_added)
      : 0;
    const removed = typeof input.cost?.total_lines_removed === "number" && input.cost.total_lines_removed > 0
      ? Math.floor(input.cost.total_lines_removed)
      : 0;
    const cachePct = level.showCache ? cacheHitPercent(input.context_window) : null;

    const pal = theme.metrics;
    const mPlain: string[] = [];
    const mStyled: string[] = [];

    if (costInfo.text) {
      mPlain.push(costInfo.text);
      if (!color) {
        mStyled.push(costInfo.text);
      } else if (costInfo.budgetPct !== null && costInfo.budgetPct >= 90) {
        mStyled.push(`${BOLD_ON}${fgCode(theme.error, ansi256)}${costInfo.text}${BOLD_OFF}`);
      } else if (costInfo.budgetPct !== null && costInfo.budgetPct >= 75) {
        mStyled.push(`${BOLD_ON}${fgCode(theme.warn, ansi256)}${costInfo.text}${BOLD_OFF}`);
      } else {
        mStyled.push(`${fgCode(pal.accent, ansi256)}${costInfo.text}`);
      }
    }
    if (dur) {
      mPlain.push(dur);
      mStyled.push(color ? `${fgCode(pal.fg, ansi256)}${dur}` : dur);
    }
    if (level.showLinesDelta && (added > 0 || removed > 0)) {
      if (added > 0 && removed > 0) {
        mPlain.push(`+${added}/-${removed}`);
        mStyled.push(
          color
            ? `${fgCode(theme.added, ansi256)}+${added}${fgCode(pal.muted, ansi256)}/${fgCode(theme.removed, ansi256)}-${removed}`
            : `+${added}/-${removed}`,
        );
      } else if (added > 0) {
        mPlain.push(`+${added}`);
        mStyled.push(color ? `${fgCode(theme.added, ansi256)}+${added}` : `+${added}`);
      } else {
        mPlain.push(`-${removed}`);
        mStyled.push(color ? `${fgCode(theme.removed, ansi256)}-${removed}` : `-${removed}`);
      }
    }
    if (cachePct !== null) {
      const cText = `cache ${cachePct}%`;
      mPlain.push(cText);
      mStyled.push(color ? `${fgCode(pal.muted, ansi256)}${cText}` : cText);
    }

    if (mPlain.length > 0) {
      const sepStyled = color ? `${fgCode(pal.muted, ansi256)}${dotPlain}` : dotPlain;
      segments.push({
        id: "metrics",
        palette: pal,
        body: mStyled.join(sepStyled),
        plain: mPlain.join(dotPlain),
      });
    }
  }

  // 6. Active Jev/subagent workers badge (>0 only)
  if (activeCount > 0) {
    const pal = theme.active;
    const bullet = ascii ? "*" : "●";
    const plain = `${bullet} ${activeCount} active`;
    const body = color
      ? `${fgCode(pal.accent, ansi256)}${bullet} ${BOLD_ON}${fgCode(pal.fg, ansi256)}${activeCount} active${BOLD_OFF}`
      : plain;
    segments.push({ id: "active", palette: pal, body, plain });
  }

  // 7. Alert / lockout badge (urgent)
  const alert = buildAlertPlain(input, state.lockouts ?? [], level.compactAlerts, env);
  if (alert) {
    const pal = alert.isWarnOnly ? theme.contextWarn : theme.alert;
    const plain = ascii ? alert.text.replace(/ · /g, " / ") : alert.text;
    const body = color ? `${BOLD_ON}${fgCode(pal.fg, ansi256)}${plain}${BOLD_OFF}` : plain;
    segments.push({ id: "alert", palette: pal, body, plain });
  }

  return segments;
}

function joinPowerlineSegments(segments: readonly PowerlineSegment[], ctx: RenderContext): string {
  if (segments.length === 0) return "";
  const { color, ansi256, ascii, caps } = ctx;

  // Non-color fallback: crisp plain text with zero ANSI escapes and zero Powerline PUA glyphs
  if (!color) {
    const sep = ascii ? " | " : " · ";
    const joined = segments.map((s) => s.plain).join(sep);
    return ascii ? toAsciiClean(joined) : joined;
  }

  const effectiveCaps: StatusLineCaps = ascii ? "minimal" : caps;

  if (effectiveCaps === "minimal") {
    return segments
      .map((seg) => {
        const bg = bgCode(seg.palette.bg, ansi256);
        const fg = fgCode(seg.palette.fg, ansi256);
        const body = ascii ? toAsciiClean(seg.body) : seg.body;
        return `${bg}${fg} ${body} ${RESET}`;
      })
      .join(" ");
  }

  if (effectiveCaps === "round") {
    return segments
      .map((seg) => {
        const bg = bgCode(seg.palette.bg, ansi256);
        const fg = fgCode(seg.palette.fg, ansi256);
        const capFg = fgCode(seg.palette.bg, ansi256);
        return `${capFg}\ue0b6${bg}${fg} ${seg.body} ${RESET}${capFg}\ue0b4${RESET}`;
      })
      .join(" ");
  }

  // Classic seamless Powerline ribbon with \ue0b0 chevron transitions
  let out = "";
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const next = segments[i + 1];
    const bg = bgCode(seg.palette.bg, ansi256);
    const fg = fgCode(seg.palette.fg, ansi256);
    const arrowFg = fgCode(seg.palette.bg, ansi256);
    out += `${bg}${fg} ${seg.body} `;
    if (next) {
      const nextBg = bgCode(next.palette.bg, ansi256);
      out += `${BOLD_OFF}${nextBg}${arrowFg}\ue0b0`;
    } else {
      out += `${RESET}${arrowFg}\ue0b0${RESET}`;
    }
  }
  return out;
}

function renderPowerlineLine1(
  input: StatusLineInput,
  state: StatusLineState,
  quota: { fiveHour: number | null; sevenDay: number | null },
  activeCount: number,
  safeWidth: number,
  ctx: RenderContext,
): string {
  const levels: readonly PowerlineLayoutLevel[] = [
    {
      barWidth: 7,
      showTokens: true,
      showBar: true,
      showQuota: true,
      showMetrics: true,
      showLinesDelta: true,
      showCache: safeWidth >= 140,
      showAgent: true,
      showRepo: true,
      showWorktree: true,
      compactEffort: safeWidth < 84,
      compactAlerts: safeWidth < 90,
    },
    {
      barWidth: 5,
      showTokens: true,
      showBar: true,
      showQuota: true,
      showMetrics: true,
      showLinesDelta: false,
      showCache: false,
      showAgent: true,
      showRepo: true,
      showWorktree: true,
      compactEffort: true,
      compactAlerts: true,
    },
    {
      barWidth: 5,
      showTokens: true,
      showBar: true,
      showQuota: true,
      showMetrics: false,
      showLinesDelta: false,
      showCache: false,
      showAgent: false,
      showRepo: true,
      showWorktree: true,
      compactEffort: true,
      compactAlerts: true,
    },
    {
      barWidth: 5,
      showTokens: false,
      showBar: true,
      showQuota: true,
      showMetrics: false,
      showLinesDelta: false,
      showCache: false,
      showAgent: false,
      showRepo: true,
      showWorktree: false,
      compactEffort: true,
      compactAlerts: true,
    },
    {
      barWidth: 5,
      showTokens: true,
      showBar: true,
      showQuota: false,
      showMetrics: false,
      showLinesDelta: false,
      showCache: false,
      showAgent: false,
      showRepo: true,
      showWorktree: false,
      compactEffort: true,
      compactAlerts: true,
    },
    {
      barWidth: 5,
      showTokens: false,
      showBar: true,
      showQuota: false,
      showMetrics: false,
      showLinesDelta: false,
      showCache: false,
      showAgent: false,
      showRepo: true,
      showWorktree: false,
      compactEffort: true,
      compactAlerts: true,
    },
    {
      barWidth: 0,
      showTokens: false,
      showBar: false,
      showQuota: false,
      showMetrics: false,
      showLinesDelta: false,
      showCache: false,
      showAgent: false,
      showRepo: false,
      showWorktree: false,
      compactEffort: true,
      compactAlerts: true,
    },
  ];

  let rendered = "";
  for (const level of levels) {
    const segs = buildPowerlineSegments(input, state, quota, activeCount, level, ctx);
    rendered = joinPowerlineSegments(segs, ctx);
    if (Bun.stringWidth(rendered) <= safeWidth) {
      return rendered;
    }
  }
  const clipped = truncateAnsi(rendered, safeWidth, ctx.ascii);
  return ctx.color ? clipped + RESET : clipped;
}

function renderArcLines(
  input: StatusLineInput,
  state: StatusLineState,
  quota: { fiveHour: number | null; sevenDay: number | null },
  activeCount: number,
  safeWidth: number,
  ctx: RenderContext,
): string[] {
  const { theme, color, ansi256, ascii, env } = ctx;
  const compact = safeWidth < 72;
  const dotChar = ascii ? "/" : "·";
  const dot = paintFg(dotChar, theme.faint, color, ansi256);
  const innerSep = ` ${dot} `;
  const groupSep = compact ? ` ${dot} ` : `  ${dot}  `;

  const modelName = modelLabel(input, env);
  const icon = ascii ? "" : `${paintFg("◆", theme.indigo, color, ansi256)} `;
  const model = `${icon}${paintFg(modelName, theme.primary, color, ansi256, true)}`;
  const effort = formatEffortForWidth(effortLabel(input, env), compact);
  const agent = agentLabel(input.agent, env);

  const identityParts = [
    model,
    ...(effort ? [paintFg(effort, theme.muted, color, ansi256)] : []),
    ...(agent ? [paintFg(`@${agent}`, theme.muted, color, ansi256)] : []),
  ];

  const activeBullet = ascii ? "*" : "●";
  const activeSeg = activeCount > 0
    ? paintFg(`${activeBullet} ${activeCount} active`, theme.success, color, ansi256)
    : "";
  const inlineAlert = input.tool_confirmation_pending
    ? paintFg("! confirm", theme.warn, color, ansi256, true)
    : input.agent_state === "error"
      ? paintFg("! error", theme.error, color, ansi256, true)
      : "";

  const git = resolveGitInfo(state.git, input.vcs, env);
  const repo = git?.worktree?.repo ?? repoBasename(input, env);
  const markers = gitMarkers(ascii);
  const buildWorkspaceSeg = (withWorktree: boolean): string => {
    if (!git) return repo ? paintFg(repo, theme.text, color, ansi256) : "";
    const gitPieces = [paintFg(`${markers.branch}${git.branch}`, theme.accent, color, ansi256)];
    if (git.conflicts > 0) gitPieces.push(paintFg(`!${git.conflicts}`, theme.error, color, ansi256, true));
    if (git.dirtyFlag) {
      gitPieces.push(paintFg(git.dirtyCount !== null ? `*${git.dirtyCount}` : "*", theme.warn, color, ansi256, true));
    }
    if (git.ahead > 0) gitPieces.push(paintFg(ascii ? `+${git.ahead}` : `↑${git.ahead}`, theme.success, color, ansi256));
    if (git.behind > 0) gitPieces.push(paintFg(ascii ? `-${git.behind}` : `↓${git.behind}`, theme.error, color, ansi256));
    if (withWorktree && git.worktree) {
      gitPieces.push(paintFg(`${markers.worktree}${git.worktree.name}`, theme.muted, color, ansi256));
    }
    const branchSeg = gitPieces.join(" ");
    return repo
      ? `${paintFg(repo, theme.text, color, ansi256)} ${paintFg("(", theme.faint, color, ansi256)}${branchSeg}${paintFg(")", theme.faint, color, ansi256)}`
      : branchSeg;
  };
  const buildRow1 = (workspaceSeg: string): string =>
    [
      identityParts.join(innerSep),
      ...(activeSeg ? [activeSeg] : []),
      ...(inlineAlert ? [inlineAlert] : []),
      ...(workspaceSeg ? [workspaceSeg] : []),
    ].join(groupSep);
  let line1 = buildRow1(buildWorkspaceSeg(true));
  if (git?.worktree && Bun.stringWidth(line1) > safeWidth) line1 = buildRow1(buildWorkspaceSeg(false));

  const pct = contextPercentage(input.context_window);
  const barWidth = compact ? 8 : 10;
  const filledCount = Math.round((pct / 100) * barWidth);
  const emptyCount = Math.max(0, barWidth - filledCount);
  const fillChar = ascii ? "=" : "━";
  const emptyChar = ascii ? "-" : "─";
  const barHex = pct >= 85 ? theme.error : pct >= 65 ? theme.warn : theme.success;
  const pctHex = pct >= 85 ? theme.error : pct >= 65 ? theme.warn : theme.muted;
  const ctxBar = `${filledCount > 0 ? paintFg(fillChar.repeat(filledCount), barHex, color, ansi256) : ""}${emptyCount > 0 ? paintFg(emptyChar.repeat(emptyCount), theme.barEmpty, color, ansi256) : ""} ${paintFg(`${pct}%`, pctHex, color, ansi256, pct >= 65)}`;

  const tokens = contextTokens(input.context_window, pct);
  const dur = formatDuration(input.cost?.total_duration_ms);
  const costInfo = formatCostWithBudget(input.cost, env);
  const costHex = costInfo.budgetPct !== null && costInfo.budgetPct >= 90
    ? theme.error
    : costInfo.budgetPct !== null && costInfo.budgetPct >= 75
      ? theme.warn
      : theme.muted;
  const costBold = costInfo.budgetPct !== null && costInfo.budgetPct >= 75;
  const added = typeof input.cost?.total_lines_added === "number" && input.cost.total_lines_added > 0
    ? Math.floor(input.cost.total_lines_added)
    : 0;
  const removed = typeof input.cost?.total_lines_removed === "number" && input.cost.total_lines_removed > 0
    ? Math.floor(input.cost.total_lines_removed)
    : 0;

  const quotaParts: string[] = [];
  if (quota.fiveHour !== null) {
    const qHex = quota.fiveHour >= 90 ? theme.error : quota.fiveHour >= 75 ? theme.warn : theme.muted;
    quotaParts.push(paintFg(`5h ${quota.fiveHour}%`, qHex, color, ansi256));
  }
  if (quota.sevenDay !== null) {
    const qHex = quota.sevenDay >= 90 ? theme.error : quota.sevenDay >= 75 ? theme.warn : theme.muted;
    quotaParts.push(paintFg(`7d ${quota.sevenDay}%`, qHex, color, ansi256));
  }

  const linesSeg = added > 0 && removed > 0
    ? `${paintFg(`+${added}`, theme.added, color, ansi256)}${paintFg("/", theme.faint, color, ansi256)}${paintFg(`-${removed}`, theme.removed, color, ansi256)}`
    : added > 0
      ? paintFg(`+${added}`, theme.added, color, ansi256)
      : removed > 0
        ? paintFg(`-${removed}`, theme.removed, color, ansi256)
        : "";

  const metricsParts = [
    ...(tokens > 0 ? [paintFg(`${formatTokenCount(tokens)} tok`, theme.muted, color, ansi256)] : []),
    ...quotaParts,
    ...(dur ? [paintFg(dur, theme.muted, color, ansi256)] : []),
    ...(costInfo.text ? [paintFg(costInfo.text, costHex, color, ansi256, costBold)] : []),
    ...(linesSeg ? [linesSeg] : []),
  ];

  const lockouts = state.lockouts ?? [];
  let lockSeg = "";
  if (lockouts.length > 0) {
    if (compact) {
      const noun = lockouts.length === 1 ? "lockout" : "lockouts";
      lockSeg = paintFg(`! ${lockouts.length} ${noun}`, theme.error, color, ansi256, true);
    } else {
      const shown = lockouts
        .slice(0, 2)
        .map((l) => `${sanitizeStatusLineText(l.key, 32, { env })} (${sanitizeStatusLineText(l.reason, 20, { env })})`)
        .join(", ");
      const extra = lockouts.length > 2 ? ` +${lockouts.length - 2}` : "";
      lockSeg = paintFg(`! ${shown}${extra}`, theme.error, color, ansi256, true);
    }
  }

  const row2Groups = [
    ctxBar,
    ...(metricsParts.length > 0 ? [metricsParts.join(innerSep)] : []),
    ...(lockSeg ? [lockSeg] : []),
  ];
  const line2 = row2Groups.join(groupSep);

  const singleLine = `${line1}${groupSep}${line2}`;
  if (Bun.stringWidth(singleLine) <= safeWidth) {
    return [ascii ? toAsciiClean(singleLine) : singleLine];
  }
  return [
    truncateAnsi(ascii ? toAsciiClean(line1) : line1, safeWidth, ascii),
    truncateAnsi(ascii ? toAsciiClean(line2) : line2, safeWidth, ascii),
  ];
}

function renderMinimalLine(
  input: StatusLineInput,
  state: StatusLineState,
  quota: { fiveHour: number | null; sevenDay: number | null },
  activeCount: number,
  safeWidth: number,
  ctx: RenderContext,
): string {
  const { theme, color, ansi256, ascii, env } = ctx;
  const sep = paintFg(ascii ? " | " : " · ", theme.faint, color, ansi256);

  const model = modelLabel(input, env);
  const effort = formatEffortForWidth(effortLabel(input, env), true);
  const modelSeg = effort
    ? `${paintFg(model, theme.primary, color, ansi256, true)} ${paintFg(effort, theme.muted, color, ansi256)}`
    : paintFg(model, theme.primary, color, ansi256, true);

  const git = resolveGitInfo(state.git, input.vcs, env);
  const repo = git?.worktree?.repo ?? repoBasename(input, env);
  const markers = gitMarkers(ascii);
  let wsSeg = "";
  if (git) {
    const pieces = [
      ...(repo ? [paintFg(repo, theme.text, color, ansi256)] : []),
      paintFg(`${markers.branch}${git.branch}`, theme.accent, color, ansi256),
      ...(git.dirtyFlag ? [paintFg(git.dirtyCount !== null ? `*${git.dirtyCount}` : "*", theme.warn, color, ansi256)] : []),
      ...(git.ahead > 0 ? [paintFg(ascii ? `+${git.ahead}` : `↑${git.ahead}`, theme.success, color, ansi256)] : []),
      ...(git.behind > 0 ? [paintFg(ascii ? `-${git.behind}` : `↓${git.behind}`, theme.error, color, ansi256)] : []),
    ];
    wsSeg = pieces.join(" ");
  } else if (repo) {
    wsSeg = paintFg(repo, theme.text, color, ansi256);
  }

  const pct = contextPercentage(input.context_window);
  const tokens = contextTokens(input.context_window, pct);
  const pctHex = pct >= 85 ? theme.error : pct >= 65 ? theme.warn : theme.success;
  const ctxSeg = tokens > 0
    ? `${paintFg(`${pct}%`, pctHex, color, ansi256, pct >= 65)} ${paintFg(formatTokenCount(tokens), theme.muted, color, ansi256)}`
    : paintFg(`${pct}%`, pctHex, color, ansi256, pct >= 65);

  const quotaSeg = quota.fiveHour !== null
    ? paintFg(`5h ${quota.fiveHour}%`, quota.fiveHour >= 90 ? theme.error : quota.fiveHour >= 75 ? theme.warn : theme.muted, color, ansi256)
    : quota.sevenDay !== null
      ? paintFg(`7d ${quota.sevenDay}%`, quota.sevenDay >= 90 ? theme.error : quota.sevenDay >= 75 ? theme.warn : theme.muted, color, ansi256)
      : "";

  const costInfo = formatCostWithBudget(input.cost, env);
  const costHex = costInfo.budgetPct !== null && costInfo.budgetPct >= 90
    ? theme.error
    : costInfo.budgetPct !== null && costInfo.budgetPct >= 75
      ? theme.warn
      : theme.muted;
  const costSeg = costInfo.text
    ? paintFg(costInfo.text, costHex, color, ansi256, costInfo.budgetPct !== null && costInfo.budgetPct >= 75)
    : "";

  const activeSeg = activeCount > 0
    ? paintFg(`${ascii ? "*" : "●"} ${activeCount}`, theme.success, color, ansi256)
    : "";

  const alert = buildAlertPlain(input, state.lockouts ?? [], true, env);
  const alertSeg = alert
    ? paintFg(alert.text, alert.isWarnOnly ? theme.warn : theme.error, color, ansi256, true)
    : "";

  // Drop lowest-priority items first to stay strictly 1 line
  const candidates: Array<{ priority: number; text: string }> = [
    { priority: 100, text: modelSeg },
    ...(wsSeg ? [{ priority: 70, text: wsSeg }] : []),
    ...(git?.worktree ? [{ priority: 30, text: paintFg(`${markers.worktree}${git.worktree.name}`, theme.muted, color, ansi256) }] : []),
    { priority: 90, text: ctxSeg },
    ...(quotaSeg ? [{ priority: 50, text: quotaSeg }] : []),
    ...(costSeg ? [{ priority: 40, text: costSeg }] : []),
    ...(activeSeg ? [{ priority: 80, text: activeSeg }] : []),
    ...(alertSeg ? [{ priority: 95, text: alertSeg }] : []),
  ];

  let active = [...candidates];
  for (;;) {
    const line = active.map((c) => c.text).join(sep);
    if (Bun.stringWidth(line) <= safeWidth || active.length <= 2) {
      const finalLine = ascii ? toAsciiClean(line) : line;
      return truncateAnsi(finalLine, safeWidth, ascii);
    }
    let minIdx = -1;
    let minPrio = Number.POSITIVE_INFINITY;
    for (let i = 0; i < active.length; i++) {
      if (active[i]!.priority < minPrio) {
        minPrio = active[i]!.priority;
        minIdx = i;
      }
    }
    if (minIdx === -1) break;
    active.splice(minIdx, 1);
  }
  return truncateAnsi(modelSeg, safeWidth, ascii);
}

function renderHudLine(
  entries: readonly HudEntry[],
  hudMode: StatusLineHudMode,
  safeWidth: number,
  ctx: RenderContext,
): string | null {
  if (hudMode === "off") return null;
  const { theme, color, ansi256, ascii } = ctx;
  const prefixPlain = ascii ? "-> " : "↳ ";

  if (entries.length === 0) {
    if (hudMode !== "on") return null;
    const idleText = `${prefixPlain}idle`;
    const styled = color
      ? `${DIM_ON}${fgCode(theme.faint, ansi256)}${idleText}${RESET}`
      : idleText;
    return truncateAnsi(styled, safeWidth, ascii);
  }

  const maxShown = safeWidth < 80 ? 2 : 3;
  const shown = entries.slice(0, maxShown);
  const remaining = entries.length - shown.length;
  const innerDot = ascii ? " / " : " · ";
  const entrySepPlain = ascii ? " | " : safeWidth < 90 ? " · " : "   ·   ";

  const formatEntry = (entry: HudEntry): string => {
    const parts: string[] = [];
    const nameStr = entry.model ? `${entry.name} [${entry.model}]` : entry.name;
    if (!color) {
      parts.push(nameStr);
      if (entry.detail) parts.push(entry.detail);
      if (entry.elapsed) parts.push(entry.elapsed);
      return parts.join(innerDot);
    }

    const nameColor = entry.blocked ? theme.warn : entry.kind === "task" ? theme.indigo : theme.accent;
    const styledName = entry.model
      ? `${fgCode(nameColor, ansi256)}${entry.name} ${fgCode(theme.muted, ansi256)}[${entry.model}]`
      : `${fgCode(nameColor, ansi256)}${entry.name}`;
    parts.push(styledName);
    if (entry.detail) {
      parts.push(`${fgCode(theme.text, ansi256)}${entry.detail}`);
    }
    if (entry.elapsed) {
      parts.push(`${fgCode(theme.faint, ansi256)}${entry.elapsed}`);
    }
    return parts.join(`${fgCode(theme.faint, ansi256)}${innerDot}`);
  };

  const formattedEntries = shown.map(formatEntry);
  if (remaining > 0) {
    const extraText = `+${remaining} more`;
    formattedEntries.push(color ? `${fgCode(theme.faint, ansi256)}${extraText}` : extraText);
  }

  const sep = color ? `${fgCode(theme.faint, ansi256)}${entrySepPlain}` : entrySepPlain;
  const rawLine = color
    ? `${DIM_ON}${fgCode(theme.faint, ansi256)}${prefixPlain}${formattedEntries.join(sep)}${RESET}`
    : `${prefixPlain}${formattedEntries.join(sep)}`;

  return truncateAnsi(ascii ? toAsciiClean(rawLine) : rawLine, safeWidth, ascii);
}

export function renderStatusLine(
  input: StatusLineInput,
  state: StatusLineState,
  width = 100,
  options: RenderStatusLineOptions = {},
): string {
  const env = options.env ?? process.env;
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 100;
  const now = options.now ?? state.now ?? Date.now();

  const style = normalizeStatusLineStyle(options.style ?? state.style ?? env.HERDR_JEV_STATUSLINE_STYLE);
  const themeName = normalizeStatusLineTheme(options.theme ?? state.theme ?? env.HERDR_JEV_STATUSLINE_THEME);
  const caps = normalizeStatusLineCaps(options.caps ?? state.caps ?? env.HERDR_JEV_STATUSLINE_CAPS);
  const explicitHud = options.hud ?? state.hud ?? (env.HERDR_JEV_STATUSLINE_HUD ? normalizeStatusLineHud(env.HERDR_JEV_STATUSLINE_HUD) : undefined);
  const hudMode: StatusLineHudMode = explicitHud
    ? normalizeStatusLineHud(explicitHud)
    : style === "minimal"
      ? "off"
      : "auto";

  const noColor = options.noColor !== undefined
    ? options.noColor
    : state.noColor !== undefined
      ? state.noColor
      : isColorDisabledByEnv(env);

  const ascii = options.ascii !== undefined
    ? options.ascii
    : state.ascii !== undefined
      ? state.ascii
      : Boolean(parseBoolEnv(env.HERDR_JEV_STATUSLINE_ASCII));

  const ansi256 = (env.HERDR_JEV_STATUSLINE_COLOR ?? "").trim().toLowerCase() === "256";
  const ctx: RenderContext = {
    theme: THEMES[themeName],
    color: !noColor,
    ansi256,
    ascii,
    caps,
    env,
  };

  const quota = resolveQuotaInfo(input.rate_limits, state.quota, now);
  const externalCount = Math.max(state.activeRuns ?? 0, state.activeWorkers?.length ?? 0);
  const activeCount = externalCount + countRunningSubagents(input.subagents);

  const lines: string[] = [];
  if (style === "arc") {
    lines.push(...renderArcLines(input, state, quota, activeCount, safeWidth, ctx));
  } else if (style === "minimal") {
    lines.push(renderMinimalLine(input, state, quota, activeCount, safeWidth, ctx));
  } else {
    lines.push(renderPowerlineLine1(input, state, quota, activeCount, safeWidth, ctx));
  }

  const hudEntries = collectHudEntries(input, state, now, env);
  const hudLine = renderHudLine(hudEntries, hudMode, safeWidth, ctx);
  if (hudLine) {
    lines.push(hudLine);
  }

  return lines.join("\n");
}

export function parseStatusLineInput(raw: string): StatusLineInput {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as StatusLineInput;
  } catch {
    return {};
  }
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

interface GitCheckout {
  topLevel: string;
  gitDir: string;
}

function checkoutAt(dir: string): GitCheckout | null {
  const dotGit = join(dir, ".git");
  try {
    if (statSync(dotGit).isDirectory()) {
      return statSync(join(dotGit, "HEAD")).isFile() ? { topLevel: dir, gitDir: dotGit } : null;
    }
    const pointerLine = readBoundedHead(dotGit, GIT_POINTER_MAX_BYTES)?.split(/\r?\n/).find((line) => line.startsWith("gitdir:"));
    const target = pointerLine?.slice("gitdir:".length).trim();
    return target ? { topLevel: dir, gitDir: resolve(dir, target) } : null;
  } catch {
    return null;
  }
}

function locateGitCheckout(cwd: string, env: NodeJS.ProcessEnv): GitCheckout | null {
  if (GIT_LOCATION_ENV.some((key) => env[key] !== undefined)) return null;
  let dir: string;
  try {
    dir = realpathSync(cwd);
  } catch {
    return null;
  }
  for (;;) {
    const found = checkoutAt(dir);
    if (found) return found;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readDetachedCommit(checkout: GitCheckout | null): string | null {
  if (!checkout) return null;
  const head = readBoundedHead(join(checkout.gitDir, "HEAD"), GIT_POINTER_MAX_BYTES)?.trim();
  return head && /^[0-9a-f]{40,64}$/i.test(head) ? head.slice(0, SHORT_COMMIT_LENGTH) : null;
}

function readLinkedWorktree(checkout: GitCheckout | null): StatusLineWorktreeInfo | null {
  if (!checkout) return null;
  const commonRef = readBoundedHead(join(checkout.gitDir, "commondir"), GIT_POINTER_MAX_BYTES)?.trim();
  if (!commonRef) return null;
  const commonDir = resolve(checkout.gitDir, commonRef);
  const commonName = basename(commonDir);
  const repo = commonName === ".git" ? basename(dirname(commonDir)) : commonName.replace(/\.git$/, "");
  return { repo, name: basename(checkout.topLevel) };
}

export function readGitStatus(cwd?: string): StatusLineGitInfo | null {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const res = spawnSync("git", ["-C", cwd, "--no-optional-locks", "status", "--porcelain=v1", "-b"], {
      encoding: "utf8",
      timeout: 350,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || typeof res.stdout !== "string") return null;
    const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
    let branch: string | null = null;
    let dirty = 0;
    let staged = 0;
    let unstaged = 0;
    let untracked = 0;
    let conflicts = 0;
    let ahead = 0;
    let behind = 0;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        const header = line.slice(3).trim();
        const bracketMatch = header.match(/\[([^\]]+)\]\s*$/);
        if (bracketMatch?.[1]) {
          const aheadMatch = bracketMatch[1].match(/\bahead\s+(\d+)/);
          const behindMatch = bracketMatch[1].match(/\bbehind\s+(\d+)/);
          if (aheadMatch?.[1]) ahead = Number.parseInt(aheadMatch[1], 10) || 0;
          if (behindMatch?.[1]) behind = Number.parseInt(behindMatch[1], 10) || 0;
        }
        const strippedHeader = bracketMatch ? header.slice(0, bracketMatch.index).trim() : header;
        if (strippedHeader.startsWith("No commits yet on ")) {
          branch = strippedHeader.slice("No commits yet on ".length).split("...")[0]?.trim() || null;
        } else if (strippedHeader.startsWith("Initial commit on ")) {
          branch = strippedHeader.slice("Initial commit on ".length).split("...")[0]?.trim() || null;
        } else {
          branch = strippedHeader.split("...")[0]?.trim() || null;
          if (branch?.startsWith("HEAD (")) branch = "HEAD";
        }
        continue;
      }
      dirty += 1;
      if (line.startsWith("??")) {
        untracked += 1;
        continue;
      }
      const xy = line.slice(0, 2);
      if (CONFLICT_CODES.has(xy)) {
        conflicts += 1;
        unstaged += 1;
        continue;
      }
      const x = line[0] ?? " ";
      const y = line[1] ?? " ";
      if (x !== " ") staged += 1;
      if (y !== " ") unstaged += 1;
    }
    const checkout = locateGitCheckout(cwd, process.env);
    return {
      branch,
      detachedAt: branch === "HEAD" ? readDetachedCommit(checkout) : null,
      worktree: readLinkedWorktree(checkout),
      dirty,
      staged,
      unstaged,
      untracked,
      ahead,
      behind,
      conflicts,
    };
  } catch {
    return null;
  }
}

function resolveStatusStateDir(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.HERDR_JEV_STATE_DIR?.trim();
  if (explicit) return explicit;
  if (isTestGuardActive(env)) {
    try {
      return resolveStateDir(env);
    } catch {
      return null;
    }
  }
  try {
    return resolveStateDir(env);
  } catch {
    return legacyStateDir(env);
  }
}

function inferWorkerName(
  runId: string,
  startEv: { [key: string]: unknown } | undefined,
  env: NodeJS.ProcessEnv,
): string {
  for (const field of ["name", "agent", "cli"] as const) {
    const val = startEv?.[field];
    if (typeof val === "string" && val.trim()) {
      const clean = sanitizeStatusLineText(val, 20, { env });
      if (clean) return clean;
    }
  }
  if (runId.startsWith("codex-")) return "codex";
  if (runId.startsWith("claude-")) return "claude";
  if (runId.startsWith("opencode-")) return "opencode";
  if (runId.startsWith("agy-") || runId.startsWith("antigravity-")) return "agy";
  if (runId.startsWith("pi-")) return "pi";
  return sanitizeStatusLineText(runId, 20, { env }) || "worker";
}

function recordedProcessesAllDead(start: { [key: string]: unknown } | undefined): boolean {
  const pids = [start?.wrapperPid, start?.pid].filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0);
  return pids.length > 0 && pids.every((pid) => defaultIsPidAlive(pid) === "esrch");
}

function readActiveRuns(
  stateDir: string | null,
  env: NodeJS.ProcessEnv,
  now: number,
): { count: number; workers: StatusLineWorkerInfo[] } {
  if (!stateDir) return { count: 0, workers: [] };
  const runsRoot = join(stateDir, "runs");
  if (!existsSync(runsRoot)) return { count: 0, workers: [] };
  let count = 0;
  const workers: Array<StatusLineWorkerInfo & { lastAt: number }> = [];
  try {
    const recent: Array<{ name: string; mtimeMs: number }> = [];
    for (const dirent of readdirSync(runsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      try {
        recent.push({ name: dirent.name, mtimeMs: statSync(join(runsRoot, dirent.name, "events.jsonl")).mtimeMs });
      } catch {
        continue;
      }
    }
    recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of recent.slice(0, RECENT_RUN_LIMIT)) {
      const evPath = join(runsRoot, entry.name, "events.jsonl");
      const read = readBoundedEvents(evPath);
      if (!read || (read.events.length === 0 && read.headEvents.length === 0)) continue;
      try {
        const { events, headEvents, tailEvents } = read;
        const summary = summarize(entry.name, events);
        if (summary.state !== "running") continue;
        const effectiveStatus = resolveEffectiveStatusEvent(events);
        const lastStatus = effectiveStatus?.event;
        const lastStatusValue = effectiveStatus?.status ?? null;
        if (lastStatusValue === "idle" || lastStatusValue === "error") continue;
        const startEv = [...events].reverse().find((e) => e.type === "start");
        if (recordedProcessesAllDead(startEv)) continue;
        count += 1;

        const lastTool = [...tailEvents].reverse().find((e) => e.type === "tool");
        const lastOut = [...tailEvents].reverse().find((e) => e.type === "out");
        const lastEv = tailEvents[tailEvents.length - 1] ?? headEvents[headEvents.length - 1];

        let activity: string | null = null;
        if (lastStatusValue === "blocked") {
          const reason = typeof lastStatus?.reason === "string" ? sanitizeStatusLineText(lastStatus.reason, 24, { env, strictSecrets: true }) : "";
          activity = reason ? `blocked: ${reason}` : "blocked";
        } else if (lastStatusValue === "retry") {
          const reason = typeof lastStatus?.reason === "string" ? sanitizeStatusLineText(lastStatus.reason, 24, { env, strictSecrets: true }) : "";
          activity = reason ? `retry: ${reason}` : "retry";
        } else if (lastTool && typeof lastTool.tool === "string") {
          const detail = typeof lastTool.summary === "string" && lastTool.summary.trim()
            ? `: ${lastTool.summary}`
            : typeof lastTool.command === "string" && lastTool.command.trim()
              ? `: ${lastTool.command}`
              : "";
          activity = sanitizeStatusLineText(`${lastTool.tool}${detail}`, 34, { env, strictSecrets: true }) || null;
        } else if (lastOut && typeof lastOut.line === "string") {
          activity = sanitizeStatusLineText(lastOut.line, 34, { env, strictSecrets: true }) || null;
        }

        const headModelEv = !summary.model && headEvents.length > 0
          ? [...headEvents].reverse().find((e) => typeof e.model === "string" && e.model.trim())
          : undefined;
        const rawModel = summary.model ?? (typeof headModelEv?.model === "string" ? headModelEv.model : null);
        const model = rawModel ? sanitizeStatusLineText(rawModel, 64, { env }) || null : null;
        const elapsedMs = summary.startedAt !== null ? Math.max(0, now - summary.startedAt) : null;
        workers.push({
          name: inferWorkerName(entry.name, startEv, env),
          model,
          activity,
          elapsedMs,
          status: lastStatusValue === "blocked" ? "blocked" : lastStatusValue === "retry" ? "retry" : "running",
          lastAt: typeof lastEv?.t === "number" ? lastEv.t : summary.startedAt ?? 0,
        });
      } catch {
        continue;
      }
    }
  } catch {
    return { count: 0, workers: [] };
  }
  workers.sort((a, b) => b.lastAt - a.lastAt);
  return {
    count,
    workers: workers.slice(0, 6).map(({ lastAt: _lastAt, ...rest }) => rest),
  };
}

function readQuotaCache(
  stateDir: string | null,
  env: NodeJS.ProcessEnv,
  now: number,
): StatusLineQuotaInfo | null {
  const candidates = [
    ...(env.HERDR_JEV_HEALTH_DIR?.trim() ? [join(env.HERDR_JEV_HEALTH_DIR.trim(), "usage-claude.json")] : []),
    ...(stateDir ? [join(stateDir, "usage-claude.json")] : []),
    ...(!isTestGuardActive(env) ? [join(dirname(healthFile(env)), "usage-claude.json")] : []),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) return null;
  try {
    const raw = readBoundedHead(file, 64 * 1024);
    if (!raw) return null;
    const data = JSON.parse(raw) as Record<string, unknown>;
    const observedAt =
      parseTimestampMs(data.updatedAtMs)
      ?? parseTimestampMs(data.updatedAt)
      ?? parseTimestampMs(data.observedAt)
      ?? parseTimestampMs(data.timestamp);
    if (observedAt !== null && now - observedAt > CLAUDE_USAGE_FRESH_MS) {
      return null;
    }

    let fiveHourPercent: number | null =
      typeof data.fiveHourPercent === "number" && Number.isFinite(data.fiveHourPercent)
        ? Math.max(0, Math.min(100, Math.round(data.fiveHourPercent)))
        : null;
    let sevenDayPercent: number | null =
      typeof data.sevenDayPercent === "number" && Number.isFinite(data.sevenDayPercent)
        ? Math.max(0, Math.min(100, Math.round(data.sevenDayPercent)))
        : null;
    let fiveHourResetAt: number | null = null;
    let sevenDayResetAt: number | null = null;

    const rawLimits = Array.isArray(data.rateLimits)
      ? data.rateLimits
      : Array.isArray(data.limits)
        ? data.limits
        : [];
    for (const item of rawLimits) {
      if (!item || typeof item !== "object") continue;
      const rec = item as StatusLineRateLimitEntry;
      const win = normalizeRateLimitWindow(rec.kind ?? rec.window);
      const resetAt = parseTimestampMs(rec.resets_at ?? rec.resetsAt);
      const pct = extractPercentUsed(rec, now);
      if (win === "5h") {
        if (resetAt !== null && resetAt <= now) {
          fiveHourPercent = null;
        } else if (pct !== null) {
          fiveHourPercent = pct;
          fiveHourResetAt = resetAt;
        }
      } else if (win === "7d") {
        if (resetAt !== null && resetAt <= now) {
          sevenDayPercent = null;
        } else if (pct !== null) {
          sevenDayPercent = pct;
          sevenDayResetAt = resetAt;
        }
      }
    }

    if (fiveHourPercent === null && sevenDayPercent === null) return null;
    return {
      fiveHourPercent,
      sevenDayPercent,
      fiveHourResetAt,
      sevenDayResetAt,
      source: "usage-claude.json",
    };
  } catch {
    return null;
  }
}

function readActiveLockouts(stateDir: string | null, env: NodeJS.ProcessEnv, now: number): StatusLineLockout[] {
  const candidates = [
    ...(env.HERDR_JEV_HEALTH_DIR?.trim() ? [join(env.HERDR_JEV_HEALTH_DIR.trim(), "health.json")] : []),
    ...(stateDir ? [join(stateDir, "health.json")] : []),
    ...(!isTestGuardActive(env) ? [healthFile(env)] : []),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) return [];
  try {
    const raw = readBoundedHead(file, 64 * 1024);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<HealthData>;
    const out: StatusLineLockout[] = [];
    for (const [key, lockout] of Object.entries(parsed.lockouts ?? {})) {
      if (!lockout || typeof lockout !== "object") continue;
      const end = lockout.until ?? (lockout.at + NO_UNTIL_TTL_MS);
      if (end > now) {
        out.push({ key, reason: String(lockout.reason ?? "unknown"), until: end });
      }
    }
    for (const [cli, breaker] of Object.entries(parsed.breakers ?? {})) {
      if (!breaker || typeof breaker !== "object") continue;
      if (typeof breaker.openUntil === "number" && breaker.openUntil > now) {
        out.push({ key: `${cli}/*`, reason: "breaker", until: breaker.openUntil });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function loadStatusLineState(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): StatusLineState {
  const stateDir = resolveStatusStateDir(env);
  const runs = readActiveRuns(stateDir, env, now);
  return {
    activeRuns: runs.count,
    activeWorkers: runs.workers,
    lockouts: readActiveLockouts(stateDir, env, now),
    quota: readQuotaCache(stateDir, env, now),
    git: readGitStatus(cwd),
    noColor: isColorDisabledByEnv(env),
    style: env.HERDR_JEV_STATUSLINE_STYLE ? normalizeStatusLineStyle(env.HERDR_JEV_STATUSLINE_STYLE) : undefined,
    theme: env.HERDR_JEV_STATUSLINE_THEME ? normalizeStatusLineTheme(env.HERDR_JEV_STATUSLINE_THEME) : undefined,
    caps: env.HERDR_JEV_STATUSLINE_CAPS ? normalizeStatusLineCaps(env.HERDR_JEV_STATUSLINE_CAPS) : undefined,
    hud: env.HERDR_JEV_STATUSLINE_HUD ? normalizeStatusLineHud(env.HERDR_JEV_STATUSLINE_HUD) : undefined,
    ascii: parseBoolEnv(env.HERDR_JEV_STATUSLINE_ASCII),
    now,
  };
}

export async function readBoundedStdin(
  stdin: NodeJS.ReadableStream = process.stdin,
  maxBytes = MAX_STDIN_BYTES,
  timeoutMs = STDIN_TIMEOUT_MS,
): Promise<string> {
  if ((stdin as NodeJS.ReadStream).isTTY) return "";
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stdin.removeListener("data", onData);
      stdin.removeListener("end", finish);
      stdin.removeListener("error", finish);
      if (typeof (stdin as any).pause === "function") (stdin as any).pause();
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = maxBytes - total;
      if (remaining > 0) {
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        total += slice.length;
      }
      if (total >= maxBytes) finish();
    };
    timer = setTimeout(finish, timeoutMs);
    stdin.on("data", onData);
    stdin.once("end", finish);
    stdin.once("error", finish);
    if (typeof (stdin as any).resume === "function") (stdin as any).resume();
  });
}

export async function runStatusLineCli(options: {
  width?: number;
  style?: StatusLineStyle;
  theme?: StatusLineTheme;
  caps?: StatusLineCaps;
  hud?: StatusLineHudMode;
  ascii?: boolean;
  noColor?: boolean;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
} = {}): Promise<string> {
  const env = options.env ?? process.env;
  const raw = await readBoundedStdin(options.stdin);
  const input = parseStatusLineInput(raw);
  const cwd = input.workspace?.current_dir?.trim()
    || input.workspace?.project_dir?.trim()
    || input.cwd?.trim()
    || process.cwd();
  const skipGit = Boolean(input.vcs?.branch && input.vcs.dirty !== undefined);
  const state = loadStatusLineState(skipGit ? undefined : cwd, env);
  const width = options.width
    ?? (process.stdout.columns || Number(env.COLUMNS) || 100);
  return renderStatusLine(input, state, width, {
    style: options.style,
    theme: options.theme,
    caps: options.caps,
    hud: options.hud,
    ascii: options.ascii,
    noColor: options.noColor,
    env,
  });
}
