import { basename } from "node:path";
import type { HudState } from "./state.js";

export type HudTab = "agents" | "evidence" | "health";

export interface RenderHudOptions {
  tab?: HudTab;
  width?: number;
  height?: number;
  ansi?: boolean;
  now?: number;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function truncateLine(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleLength(text) <= maxWidth) return text;
  const target = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let out = "";
  let vis = 0;
  let i = 0;
  let hasAnsi = false;
  while (i < text.length && vis < target) {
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
    vis += 1;
    i += 1;
  }
  if (maxWidth > 1) out += "…";
  if (hasAnsi) out += "\x1b[0m";
  return out;
}

function formatAge(timestampMs: number | null, now: number): string {
  if (!timestampMs || !Number.isFinite(timestampMs)) return "-";
  const sec = Math.max(0, Math.floor((now - timestampMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h${String(min % 60).padStart(2, "0")}m`;
}

function renderHeader(state: HudState, tab: HudTab, width: number, ansi: boolean): string[] {
  const title = colorize("HERDR-JEV HUD", "1;36", ansi);
  const tabs: Array<{ id: HudTab; key: string; label: string }> = [
    { id: "agents", key: "1", label: "Agents" },
    { id: "evidence", key: "2", label: "Evidence" },
    { id: "health", key: "3", label: "Health" },
  ];
  const tabBar = tabs.map((t) => {
    const label = `${t.key}:${t.label}`;
    return t.id === tab ? colorize(`[${label}]`, "1;33", ansi) : colorize(` ${label} `, "90", ansi);
  }).join(" ");

  const activeRuns = state.agents.runs.filter((r) => r.state === "running").length;
  const stats = `runs:${activeRuns}/${state.agents.runs.length} ev:${state.evidence.length} lock:${state.health.activeLockouts}`;
  const top = `${title}  ${tabBar}  ${colorize(stats, "37", ansi)}`;
  const divider = colorize("-".repeat(Math.min(width, 100)), "90", ansi);
  return [truncateLine(top, width), divider];
}

function renderAgentsTab(state: HudState, width: number, maxRows: number, ansi: boolean, now: number): string[] {
  const lines: string[] = [];
  lines.push(colorize("HARNESS    ACTIVE  RUN  RECOV  RECON  DONE", "1;37", ansi));
  for (const h of state.agents.harnesses) {
    const name = h.harness.padEnd(10);
    const row = `${name} ${String(h.active).padStart(6)}  ${String(h.running).padStart(3)}  ${String(h.recoverable).padStart(5)}  ${String(h.reconcileRequired).padStart(5)}  ${String(h.completed).padStart(4)}`;
    lines.push(truncateLine(h.running > 0 ? colorize(row, "32", ansi) : row, width));
  }

  const remaining = Math.max(2, maxRows - lines.length);
  lines.push("");
  lines.push(colorize("RECENT RUNS & SESSIONS", "1;37", ansi));

  if (state.agents.runs.length === 0 && state.agents.sessions.length === 0) {
    lines.push(colorize("No active runs or sessions recorded.", "90", ansi));
    return lines;
  }

  let used = 0;
  for (const run of state.agents.runs) {
    if (used >= remaining - 1) break;
    const badge = run.state === "running"
      ? colorize("RUN ", "32", ansi)
      : run.state === "failed"
        ? colorize("FAIL", "31", ansi)
        : colorize(run.state.toUpperCase().slice(0, 4).padEnd(4), "90", ansi);
    const dir = run.cwd ? basename(run.cwd) : "-";
    const model = run.model ?? "-";
    const age = formatAge(run.lastEventAt, now);
    const activity = run.lastActivity ? ` | ${run.lastActivity}` : "";
    lines.push(truncateLine(`${badge} ${run.harness.padEnd(8)} ${run.runId} (${model}) ${dir} ${age}${activity}`, width));
    used += 1;
  }

  for (const session of state.agents.sessions) {
    if (used >= remaining - 1) break;
    const badge = session.state === "active"
      ? colorize("ACT ", "36", ansi)
      : session.state === "reconcile_required"
        ? colorize("RECN", "33", ansi)
        : colorize(session.state.toUpperCase().slice(0, 4).padEnd(4), "90", ansi);
    const parsedTs = Date.parse(session.updatedAt);
    const age = Number.isFinite(parsedTs) ? formatAge(parsedTs, now) : "-";
    lines.push(truncateLine(`${badge} ${session.harness.padEnd(8)} ${session.sessionKey} [${session.state}] ${age}`, width));
    used += 1;
  }

  return lines;
}

function renderEvidenceTab(state: HudState, width: number, maxRows: number, ansi: boolean, now: number): string[] {
  const lines: string[] = [];
  lines.push(colorize("VERIFICATION RECEIPTS & RUN EVIDENCE", "1;37", ansi));

  if (state.evidence.length === 0) {
    lines.push(colorize("No verification receipts recorded yet.", "90", ansi));
    return lines;
  }

  const limit = Math.max(1, maxRows - 1);
  for (const ev of state.evidence.slice(0, limit)) {
    const badge = ev.status === "pass"
      ? colorize("PASS", "32", ansi)
      : colorize("FAIL", "31", ansi);
    const kind = ev.kind.toUpperCase().padEnd(5);
    const age = formatAge(ev.timestamp, now);
    const code = ev.exitCode !== null ? `rc=${ev.exitCode}` : "";
    const detail = ev.command ? `${ev.command} -> ${ev.summary}` : ev.summary;
    lines.push(truncateLine(`${badge} ${kind} ${ev.harness.padEnd(8)} ${age.padStart(3)} ${code} ${detail}`, width));
  }
  return lines;
}

function renderHealthTab(state: HudState, width: number, maxRows: number, ansi: boolean): string[] {
  const lines: string[] = [];
  lines.push(colorize("FAILOVER LOCKOUTS", "1;37", ansi));
  if (state.health.lockouts.length === 0) {
    lines.push(colorize("No active lockouts.", "32", ansi));
  } else {
    for (const lock of state.health.lockouts.slice(0, Math.max(1, Math.floor(maxRows / 2)))) {
      const ttl = formatDurationMs(lock.remainingMs);
      lines.push(truncateLine(`${colorize("LOCK", "31", ansi)} ${lock.key} reason=${lock.reason} ttl=${ttl}`, width));
    }
  }

  lines.push("");
  lines.push(colorize("CIRCUIT BREAKERS", "1;37", ansi));
  if (state.health.breakers.length === 0) {
    lines.push(colorize("No circuit breakers tripped.", "32", ansi));
  } else {
    for (const br of state.health.breakers.slice(0, Math.max(1, maxRows - lines.length))) {
      const badge = br.state === "open" ? colorize("OPEN  ", "31", ansi) : colorize("CLOSED", "32", ansi);
      const ttl = br.state === "open" ? ` ttl=${formatDurationMs(br.remainingMs)}` : "";
      lines.push(truncateLine(`${badge} ${br.cli.padEnd(10)} fails=${br.fails}${ttl}`, width));
    }
  }
  return lines;
}

export function renderHudFrame(state: HudState, options: RenderHudOptions = {}): string {
  const tab: HudTab = options.tab ?? "agents";
  const width = options.width && options.width > 20 ? Math.floor(options.width) : 100;
  const height = options.height && options.height > 8 ? Math.floor(options.height) : 24;
  const ansi = options.ansi !== undefined ? options.ansi : !process.env.NO_COLOR;
  const now = options.now ?? (Date.parse(state.generatedAt) || Date.now());

  const header = renderHeader(state, tab, width, ansi);
  const footer = [
    colorize("-".repeat(Math.min(width, 100)), "90", ansi),
    truncateLine(
      colorize(`1:Agents  2:Evidence  3:Health  q/Ctrl-C:Quit  (${state.generatedAt})`, "90", ansi),
      width,
    ),
  ];

  const bodyBudget = Math.max(4, height - header.length - footer.length);
  const body = tab === "evidence"
    ? renderEvidenceTab(state, width, bodyBudget, ansi, now)
    : tab === "health"
      ? renderHealthTab(state, width, bodyBudget, ansi)
      : renderAgentsTab(state, width, bodyBudget, ansi, now);

  return [...header, ...body, ...footer].join("\n");
}
