import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { healthFile, type HealthData } from "../failover/health.js";
import { readBoundedHead, readBoundedTail } from "../herdr/bounded-read.js";
import { isTestGuardActive, legacyStateDir, resolveStateDir } from "../herdr/state-dir.js";
import { parseEvents, summarize } from "../panes/events.js";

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
}

export interface StatusLineSubagentInput {
  name?: string;
  role?: string;
  status?: string;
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
}

export interface StatusLineLockout {
  key: string;
  reason: string;
  until?: number;
}

export interface StatusLineGitInfo {
  branch: string | null;
  dirty: number;
  staged?: number;
  unstaged?: number;
  untracked?: number;
}

export interface StatusLineState {
  activeRuns: number;
  lockouts: StatusLineLockout[];
  git?: StatusLineGitInfo | null;
  noColor?: boolean;
}

const MAX_STDIN_BYTES = 64 * 1024;
const NO_UNTIL_TTL_MS = 86_400_000;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

function truncateAnsi(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleLength(text) <= maxWidth) return text;
  const target = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let visible = 0;
  let out = "";
  let i = 0;
  let hasAnsi = false;
  while (i < text.length && visible < target) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      const end = text.indexOf("m", i);
      if (end !== -1) {
        out += text.slice(i, end + 1);
        hasAnsi = true;
        i = end + 1;
        continue;
      }
    }
    out += text[i];
    visible += 1;
    i += 1;
  }
  if (maxWidth > 1) out += "…";
  if (hasAnsi) out += "\x1b[0m";
  return out;
}

const TONE = {
  primary: "1;38;5;255",
  text: "38;5;252",
  muted: "38;5;248",
  rule: "38;5;243",
  barNormal: "38;5;250",
  active: "38;5;117",
  warn: "1;38;5;221",
  error: "1;38;5;203",
} as const;

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function modelLabel(input: StatusLineInput): string {
  const model = input.model;
  if (typeof model === "string" && model.trim()) return model.trim();
  if (model && typeof model === "object") {
    const name = model.display_name?.trim() || model.id?.trim();
    if (name) return name;
  }
  if (input.conversation_id || input.agent_state) return "agy";
  return "claude";
}

function effortLabel(input: StatusLineInput): string | null {
  const effort = input.effort;
  if (typeof effort === "string" && effort.trim()) return effort.trim();
  if (effort && typeof effort === "object" && typeof effort.level === "string" && effort.level.trim()) {
    return effort.level.trim();
  }
  if (input.model && typeof input.model === "object" && typeof input.model.effort === "string" && input.model.effort.trim()) {
    return input.model.effort.trim();
  }
  return null;
}

function agentLabel(agent: StatusLineInput["agent"]): string | null {
  if (typeof agent === "string") return agent.trim() || null;
  if (agent && typeof agent === "object" && typeof agent.name === "string") {
    return agent.name.trim() || null;
  }
  return null;
}

function countRunningSubagents(subagents: StatusLineInput["subagents"]): number {
  if (!Array.isArray(subagents)) return 0;
  return subagents.filter((s) => s && typeof s.status === "string" && s.status.toLowerCase() === "running").length;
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

function renderContextBar(percent: number, barWidth: number, color: boolean): string {
  const filledCount = Math.round((percent / 100) * barWidth);
  const emptyCount = Math.max(0, barWidth - filledCount);
  const barTone = percent >= 85 ? TONE.error : percent >= 65 ? TONE.warn : TONE.barNormal;
  const pctTone = percent >= 85 ? TONE.error : percent >= 65 ? TONE.warn : TONE.muted;
  const filled = filledCount > 0 ? colorize("━".repeat(filledCount), barTone, color) : "";
  const empty = emptyCount > 0 ? colorize("─".repeat(emptyCount), TONE.rule, color) : "";
  return `${filled}${empty} ${colorize(`${percent}%`, pctTone, color)}`;
}

function formatDuration(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m${String(remSec).padStart(2, "0")}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${String(remMin).padStart(2, "0")}m`;
}

function formatCost(usd?: number): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return "";
  if (usd < 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

function totalTokens(ctx: StatusLineInput["context_window"]): number {
  if (!ctx) return 0;
  const totalIn = ctx.total_input_tokens ?? 0;
  const totalOut = ctx.total_output_tokens ?? 0;
  if (totalIn > 0 || totalOut > 0) return totalIn + totalOut;
  const u = ctx.current_usage;
  if (!u) return 0;
  return (u.input_tokens ?? 0)
    + (u.output_tokens ?? 0)
    + (u.cache_creation_input_tokens ?? 0)
    + (u.cache_read_input_tokens ?? 0);
}

function repoBasename(input: StatusLineInput): string {
  const dir = input.workspace?.current_dir?.trim()
    || input.workspace?.project_dir?.trim()
    || input.cwd?.trim();
  if (!dir) return "";
  const resolved = dir === "." || dir.startsWith("./") || dir.startsWith("../") ? resolve(dir) : dir;
  return basename(resolved) || resolved;
}

function resolveGitInfo(
  git: StatusLineGitInfo | null | undefined,
  vcs: StatusLineInput["vcs"],
): { branch: string; dirtyCount: number | null; dirtyFlag: boolean } | null {
  if (git && git.branch) {
    return { branch: git.branch, dirtyCount: git.dirty > 0 ? git.dirty : 0, dirtyFlag: git.dirty > 0 };
  }
  if (vcs && typeof vcs.branch === "string" && vcs.branch.trim()) {
    const dirtyCount = typeof vcs.dirty === "number" && Number.isFinite(vcs.dirty) ? vcs.dirty : null;
    const dirtyFlag = dirtyCount !== null ? dirtyCount > 0 : Boolean(vcs.dirty);
    return { branch: vcs.branch.trim(), dirtyCount, dirtyFlag };
  }
  return null;
}

function formatWorkspaceSegment(
  repo: string,
  git: { branch: string; dirtyCount: number | null; dirtyFlag: boolean } | null,
  color: boolean,
): string {
  const branchSeg = git
    ? git.dirtyFlag
      ? `${colorize(git.branch, TONE.muted, color)} ${colorize(git.dirtyCount !== null ? `*${git.dirtyCount}` : "*", TONE.warn, color)}`
      : colorize(git.branch, TONE.muted, color)
    : "";
  if (repo && branchSeg) {
    return `${colorize(repo, TONE.text, color)} ${colorize("(", TONE.rule, color)}${branchSeg}${colorize(")", TONE.rule, color)}`;
  }
  if (repo) return colorize(repo, TONE.text, color);
  return branchSeg;
}

function formatLockouts(lockouts: readonly StatusLineLockout[], compact: boolean, color: boolean): string {
  if (lockouts.length === 0) return "";
  if (compact) {
    const noun = lockouts.length === 1 ? "lockout" : "lockouts";
    return colorize(`! ${lockouts.length} ${noun}`, TONE.error, color);
  }
  const shown = lockouts.slice(0, 2).map((l) => `${l.key} (${l.reason})`).join(", ");
  const extra = lockouts.length > 2 ? ` +${lockouts.length - 2}` : "";
  return colorize(`! ${shown}${extra}`, TONE.error, color);
}

export function renderStatusLine(
  input: StatusLineInput,
  state: StatusLineState,
  width = 100,
): string {
  const safeWidth = Number.isFinite(width) && width > 0 ? Math.floor(width) : 100;
  const compact = safeWidth < 72;
  const color = state.noColor !== undefined ? !state.noColor : !process.env.NO_COLOR;
  const dot = colorize("·", TONE.rule, color);
  const innerSep = ` ${dot} `;
  const groupSep = compact ? ` ${dot} ` : `  ${dot}  `;

  const model = colorize(modelLabel(input), TONE.primary, color);
  const effort = effortLabel(input);
  const agent = agentLabel(input.agent);
  const identityParts = [
    model,
    ...(effort ? [colorize(effort, TONE.muted, color)] : []),
    ...(agent ? [colorize(`@${agent}`, TONE.muted, color)] : []),
  ];

  const activeCount = state.activeRuns > 0 ? state.activeRuns : countRunningSubagents(input.subagents);
  const activeSeg = activeCount > 0 ? colorize(`● ${activeCount} active`, TONE.active, color) : "";
  const alertSeg = input.tool_confirmation_pending
    ? colorize("! confirm", TONE.warn, color)
    : input.agent_state === "error"
      ? colorize("! error", TONE.error, color)
      : "";

  const repo = repoBasename(input);
  const git = resolveGitInfo(state.git, input.vcs);
  const workspaceSeg = formatWorkspaceSegment(repo, git, color);

  const row1Groups = [
    identityParts.join(innerSep),
    ...(activeSeg ? [activeSeg] : []),
    ...(alertSeg ? [alertSeg] : []),
    ...(workspaceSeg ? [workspaceSeg] : []),
  ];
  const line1 = row1Groups.join(groupSep);

  const pct = contextPercentage(input.context_window);
  const barWidth = compact ? 8 : 10;
  const ctxBar = renderContextBar(pct, barWidth, color);

  const tokens = totalTokens(input.context_window);
  const dur = formatDuration(input.cost?.total_duration_ms);
  const cost = formatCost(input.cost?.total_cost_usd);
  const metricsParts = [
    ...(tokens > 0 ? [colorize(`${formatTokenCount(tokens)} tok`, TONE.muted, color)] : []),
    ...(dur ? [colorize(dur, TONE.muted, color)] : []),
    ...(cost ? [colorize(cost, TONE.muted, color)] : []),
  ];
  const lockSeg = formatLockouts(state.lockouts ?? [], compact, color);

  const row2Groups = [
    ctxBar,
    ...(metricsParts.length > 0 ? [metricsParts.join(innerSep)] : []),
    ...(lockSeg ? [lockSeg] : []),
  ];
  const line2 = row2Groups.join(groupSep);

  const singleLine = `${line1}${groupSep}${line2}`;
  if (visibleLength(singleLine) <= safeWidth) {
    return singleLine;
  }

  return [
    truncateAnsi(line1, safeWidth),
    truncateAnsi(line2, safeWidth),
  ].join("\n");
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

export function readGitStatus(cwd?: string): StatusLineGitInfo | null {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const res = spawnSync("git", ["-C", cwd, "status", "--porcelain=v1", "-b"], {
      encoding: "utf8",
      timeout: 500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || typeof res.stdout !== "string") return null;
    const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0);
    let branch: string | null = null;
    let staged = 0;
    let unstaged = 0;
    let untracked = 0;
    for (const line of lines) {
      if (line.startsWith("## ")) {
        const header = line.slice(3).trim();
        if (header.startsWith("No commits yet on ")) {
          branch = header.slice("No commits yet on ".length).split("...")[0] ?? null;
        } else {
          branch = header.split("...")[0]?.trim() || null;
          if (branch?.startsWith("HEAD (")) branch = "HEAD";
        }
        continue;
      }
      if (line.startsWith("??")) {
        untracked += 1;
        continue;
      }
      const x = line[0] ?? " ";
      const y = line[1] ?? " ";
      if (x !== " ") staged += 1;
      if (y !== " ") unstaged += 1;
    }
    return {
      branch,
      dirty: staged + unstaged + untracked,
      staged,
      unstaged,
      untracked,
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

function readActiveRunsCount(stateDir: string | null): number {
  if (!stateDir) return 0;
  const runsRoot = join(stateDir, "runs");
  if (!existsSync(runsRoot)) return 0;
  let count = 0;
  try {
    for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const evPath = join(runsRoot, entry.name, "events.jsonl");
      const raw = readBoundedTail(evPath, 256 * 1024);
      if (!raw) continue;
      try {
        const events = parseEvents(raw) as Array<{ t: number; type: string; [key: string]: unknown }>;
        const summary = summarize(entry.name, events as any);
        if (summary.state !== "running") continue;
        const lastStatus = [...events].reverse().find((e) => e.type === "status");
        if (lastStatus && (lastStatus.state === "idle" || lastStatus.state === "error")) continue;
        count += 1;
      } catch {
        continue;
      }
    }
  } catch {
    return 0;
  }
  return count;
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
  return {
    activeRuns: readActiveRunsCount(stateDir),
    lockouts: readActiveLockouts(stateDir, env, now),
    git: readGitStatus(cwd),
    noColor: Boolean(env.NO_COLOR),
  };
}

export async function readBoundedStdin(
  stdin: NodeJS.ReadableStream = process.stdin,
  maxBytes = MAX_STDIN_BYTES,
): Promise<string> {
  if ((stdin as NodeJS.ReadStream).isTTY) return "";
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stdin.removeListener("data", onData);
      stdin.removeListener("end", finish);
      stdin.removeListener("error", finish);
      resolve(Buffer.concat(chunks).toString("utf8"));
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
    stdin.on("data", onData);
    stdin.once("end", finish);
    stdin.once("error", finish);
    if (typeof (stdin as any).resume === "function") (stdin as any).resume();
  });
}

export async function runStatusLineCli(options: {
  width?: number;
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
  const state = loadStatusLineState(cwd, env);
  const width = options.width
    ?? (process.stdout.columns || Number(env.COLUMNS) || 100);
  return renderStatusLine(input, state, width);
}
