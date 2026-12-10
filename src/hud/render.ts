import { basename } from "node:path";
import { renderSwarmGridLines, SWARM_GRID_THRESHOLD, type SwarmAgentState, type SwarmGridAgent } from "../herdr/swarm-grid.js";
import { groupRuns, ladderCells, runLadder } from "./pipeline.js";
import type { HudRunEntry, HudState } from "./state.js";

/**
 * Max project groups listed on the Agents tab; extra projects are reported as "+N more projects".
 * Equal to the Swarm Grid threshold: above 6 agents the tab shows the Swarm Grid instead of this
 * list, and at most 6 runs means at most 6 projects, so today `hiddenGroups` stays 0 here. The line
 * is wired so a smaller cap (or a list that also counts sessions' projects) reports hidden projects.
 */
export const HUD_MAX_PROJECT_GROUPS = SWARM_GRID_THRESHOLD;

/** `+N more project(s)` for projects past the cap, or null when every project is listed. */
export function hiddenProjectsLabel(hiddenGroups: number): string | null {
  if (hiddenGroups <= 0) return null;
  return `+${hiddenGroups} more ${hiddenGroups === 1 ? "project" : "projects"}`;
}

export type HudTab = "agents" | "evidence" | "health";

export interface RenderHudOptions {
  tab?: HudTab;
  width?: number;
  height?: number;
  ansi?: boolean;
  now?: number;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

const TONE = {
  accent: "1;38;5;80",
  attention: "1;38;5;221",
  error: "1;38;5;203",
  running: "38;5;117",
  verified: "38;5;114",
  phase: "1;38;5;147",
  primary: "1;38;5;255",
  text: "38;5;252",
  muted: "38;5;248",
  rule: "38;5;243",
  selected: "1;38;5;231;48;5;24",
} as const;

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function renderProgressBar(ratio: number, barWidth: number, fillTone: string, ansi: boolean): string {
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const filled = Math.round(clamped * barWidth);
  const empty = Math.max(0, barWidth - filled);
  const left = filled > 0 ? colorize("━".repeat(filled), fillTone, ansi) : "";
  const right = empty > 0 ? colorize("─".repeat(empty), TONE.rule, ansi) : "";
  return `${left}${right}`;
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
  const title = colorize("◈ Herdr-Jev HUD", TONE.accent, ansi);
  const activeRuns = state.agents.runs.filter((r) => r.state === "running").length;
  const passCount = state.evidence.filter((e) => e.status === "pass").length;
  const failCount = state.evidence.length - passCount;
  const alerts = state.health.activeLockouts + state.health.openBreakers;

  const tabs: Array<{ id: HudTab; base: string; badge?: { text: string; tone: string } }> = [
    { id: "agents", base: "1 Agents", ...(activeRuns > 0 ? { badge: { text: ` · ${activeRuns}`, tone: TONE.running } } : {}) },
    {
      id: "evidence",
      base: "2 Evidence",
      ...(state.evidence.length > 0
        ? { badge: { text: ` ${failCount > 0 ? `✗${failCount}` : `✓${passCount}`}`, tone: failCount > 0 ? TONE.error : TONE.verified } }
        : {}),
    },
    { id: "health", base: "3 Health", ...(alerts > 0 ? { badge: { text: ` !${alerts}`, tone: TONE.attention } } : {}) },
  ];

  const tabBar = tabs.map((t) => {
    const plainLabel = `${t.base}${t.badge?.text ?? ""}`;
    if (t.id === tab) {
      return colorize(` ▸ ${plainLabel} `, TONE.selected, ansi);
    }
    if (!ansi || !t.badge) {
      return colorize(` ${plainLabel} `, TONE.muted, ansi);
    }
    return `${colorize(` ${t.base}`, TONE.muted, true)}${colorize(t.badge.text, t.badge.tone, true)} `;
  }).join(" ");

  const top = `${title}  ${tabBar}`;
  const divider = colorize("─".repeat(width), TONE.rule, ansi);
  return [truncateLine(top, width), divider];
}

function renderRunRow(run: HudRunEntry, state: HudState, ansi: boolean, now: number, dot: string, project?: string): string {
  const glyph = run.state === "running"
    ? colorize("●", TONE.running, ansi)
    : run.state === "done"
      ? colorize("✓", TONE.verified, ansi)
      : run.state === "failed" || run.state === "timeout" || run.state === "interrupted"
        ? colorize("✗", TONE.error, ansi)
        : colorize("○", TONE.muted, ansi);
  const ladder = runLadder(run, state.evidence);
  const meterTone = ladder.failed ? TONE.error : ladder.muted ? TONE.rule : ladder.reached >= ladder.total ? TONE.verified : TONE.running;
  const meter = colorize(`${ladderCells(ladder.reached, ladder.total)} ${ladder.reached}/${ladder.total}`, meterTone, ansi);
  const parts = [
    `${project ? "" : "  "}${glyph} ${colorize(run.harness.padEnd(8), run.state === "running" ? TONE.primary : TONE.text, ansi)} ${run.runId}`,
    ...(project ? [colorize(project, TONE.muted, ansi)] : []),
    meter,
    colorize(run.model ?? "-", TONE.muted, ansi),
    colorize(formatAge(run.lastEventAt, now), TONE.muted, ansi),
    ...(run.lastActivity ? [colorize(run.lastActivity, TONE.text, ansi)] : []),
  ];
  return parts.join(dot);
}

function renderAgentsTab(state: HudState, width: number, maxRows: number, ansi: boolean, now: number): string[] {
  const lines: string[] = [];
  lines.push(colorize("Harnesses", TONE.accent, ansi));
  lines.push(colorize("Harness    Active  Run  Recov  Recon  Done  Progress", TONE.muted, ansi));
  for (const h of state.agents.harnesses) {
    const nameRaw = h.harness.padEnd(10);
    const nameTone = h.reconcileRequired > 0 ? TONE.attention : h.running > 0 ? TONE.running : TONE.text;
    const name = colorize(nameRaw, nameTone, ansi);
    const counts = `${String(h.active).padStart(6)}  ${String(h.running).padStart(3)}  ${String(h.recoverable).padStart(5)}  ${String(h.reconcileRequired).padStart(5)}  ${String(h.completed).padStart(4)}`;
    const ratio = h.total > 0
      ? (h.completed > 0 ? h.completed / h.total : h.running > 0 ? 0.25 : 0)
      : 0;
    const barTone = h.reconcileRequired > 0 ? TONE.attention : h.running > 0 ? TONE.running : TONE.verified;
    const bar = renderProgressBar(ratio, 8, barTone, ansi);
    const row = `${name} ${colorize(counts, h.running > 0 ? TONE.text : TONE.muted, ansi)}  ${bar}`;
    lines.push(truncateLine(row, width));
  }

  const totalAgents = state.agents.runs.length + state.agents.sessions.length;
  if (totalAgents > SWARM_GRID_THRESHOLD) {
    lines.push("");
    const swarmItems: SwarmGridAgent[] = [
      ...state.agents.runs.map((run): SwarmGridAgent => {
        const dir = run.cwd ? basename(run.cwd) : "";
        const snippet = [run.harness, run.lastActivity || dir || run.model || run.runId].filter(Boolean).join(" · ");
        const st: SwarmAgentState = run.state === "running"
          ? "working"
          : run.state === "done"
            ? "done"
            : run.state === "failed" || run.state === "timeout" || run.state === "interrupted"
              ? "failed"
              : run.state === "blocked" || run.state === "waiting"
                ? "blocked"
                : "idle";
        const progress = run.state === "done"
          ? 100
          : run.state === "running" && run.toolCount > 0
            ? Math.min(92, 18 + run.toolCount * 12)
            : null;
        return {
          id: run.runId,
          label: run.runId,
          snippet,
          state: st,
          progress,
        };
      }),
      ...state.agents.sessions.map((session): SwarmGridAgent => {
        const st: SwarmAgentState = session.state === "active"
          ? "working"
          : session.state === "reconcile_required" || session.state === "recoverable"
            ? "blocked"
            : session.state === "done" || session.state === "completed"
              ? "done"
              : session.state === "failed" || session.state === "error"
                ? "failed"
                : "idle";
        return {
          id: session.sessionKey,
          label: session.sessionKey,
          snippet: `${session.harness} · ${session.sessionKey}`,
          state: st,
          progress: null,
        };
      }),
    ];
    const gridBudget = Math.max(4, maxRows - lines.length);
    lines.push(...renderSwarmGridLines(swarmItems, { width, color: ansi, maxLines: gridBudget }));
    return lines;
  }

  const remaining = Math.max(2, maxRows - lines.length - 1);
  lines.push("");
  lines.push(colorize("Recent runs and sessions", TONE.accent, ansi));

  if (state.agents.runs.length === 0 && state.agents.sessions.length === 0) {
    lines.push(colorize("No active runs or sessions recorded.", TONE.muted, ansi));
    return lines;
  }

  const dot = colorize(" · ", TONE.rule, ansi);
  let used = 0;
  const grouped = groupRuns(state.agents.runs, { maxGroups: HUD_MAX_PROJECT_GROUPS });
  const moreLabel = hiddenProjectsLabel(grouped.hiddenGroups);
  const moreProjects = moreLabel ? colorize(moreLabel, TONE.muted, ansi) : null;
  const groupedLines = grouped.groups.reduce((n, g) => n + 1 + g.runs.length + (g.total > g.runs.length ? 1 : 0), 0) + (moreProjects ? 1 : 0);
  if (groupedLines > remaining - 1) {
    // Not enough rows for project headers: fall back to a flat list (same ordering) with the project inline.
    for (const group of grouped.groups) {
      for (const run of group.runs) {
        if (used >= remaining - 1) break;
        lines.push(truncateLine(renderRunRow(run, state, ansi, now, dot, group.name), width));
        used += 1;
      }
      // Runs past the per-project cap are still reported in the flat layout.
      const hidden = group.total - group.runs.length;
      if (hidden > 0 && used < remaining - 1) {
        lines.push(colorize(`    +${hidden} more`, TONE.muted, ansi));
        used += 1;
      }
    }
  } else {
    for (const group of grouped.groups) {
      const counts = [
        group.running > 0 ? colorize(`${group.running} running`, TONE.running, ansi) : "",
        group.failed > 0 ? colorize(`${group.failed} failed`, TONE.error, ansi) : "",
        group.done > 0 ? colorize(`${group.done} done`, TONE.muted, ansi) : "",
      ].filter(Boolean).join(dot);
      lines.push(truncateLine(`${colorize("▸", TONE.accent, ansi)} ${colorize(group.name, TONE.primary, ansi)}${counts ? `  ${counts}` : ""}`, width));
      used += 1;
      for (const run of group.runs) {
        lines.push(truncateLine(renderRunRow(run, state, ansi, now, dot), width));
        used += 1;
      }
      const hidden = group.total - group.runs.length;
      if (hidden > 0) {
        lines.push(colorize(`    +${hidden} more`, TONE.muted, ansi));
        used += 1;
      }
    }
  }
  if (moreProjects) {
    lines.push(moreProjects);
    used += 1;
  }

  for (const session of state.agents.sessions) {
    if (used >= remaining - 1) break;
    const glyph = session.state === "active"
      ? colorize("●", TONE.running, ansi)
      : session.state === "reconcile_required"
        ? colorize("!", TONE.attention, ansi)
        : session.state === "recoverable"
          ? colorize("◐", TONE.phase, ansi)
          : colorize("○", TONE.muted, ansi);
    const parsedTs = Date.parse(session.updatedAt);
    const age = Number.isFinite(parsedTs) ? formatAge(parsedTs, now) : "-";
    const stateLabel = session.state.replaceAll("_", " ");
    const parts = [
      `${glyph} ${colorize(session.harness.padEnd(8), session.state === "active" ? TONE.primary : TONE.text, ansi)} ${session.sessionKey}`,
      colorize(stateLabel, session.state === "reconcile_required" ? TONE.attention : TONE.muted, ansi),
      colorize(age, TONE.muted, ansi),
    ];
    lines.push(truncateLine(parts.join(dot), width));
    used += 1;
  }

  // Glyph legend (semantic single-width marks, no emoji), only when there is room.
  if (lines.length < maxRows) {
    lines.push(truncateLine(colorize("● running  ◐ recoverable  ! attention  ✓ done  ✗ failed  ○ idle  ▰▱ started→working→verified→done", TONE.rule, ansi), width));
  }
  return lines;
}

function renderEvidenceTab(state: HudState, width: number, maxRows: number, ansi: boolean, now: number): string[] {
  const lines: string[] = [];
  if (state.evidence.length === 0) {
    lines.push(colorize("Verification receipts", TONE.accent, ansi));
    lines.push(colorize("No verification receipts recorded yet.", TONE.muted, ansi));
    return lines;
  }

  const passed = state.evidence.filter((e) => e.status === "pass").length;
  const failed = state.evidence.length - passed;
  const ratio = passed / state.evidence.length;
  const pct = Math.round(ratio * 100);
  const bar = renderProgressBar(ratio, 10, failed > 0 ? TONE.attention : TONE.verified, ansi);
  const summaryParts = [
    colorize("Verification receipts", TONE.accent, ansi),
    `${bar} ${colorize(`${pct}%`, failed > 0 ? TONE.attention : TONE.verified, ansi)}`,
    colorize(`✓ ${passed}`, TONE.verified, ansi),
    ...(failed > 0 ? [colorize(`✗ ${failed}`, TONE.error, ansi)] : []),
  ];
  lines.push(truncateLine(summaryParts.join("  "), width));

  const dot = colorize(" · ", TONE.rule, ansi);
  const limit = Math.max(1, maxRows - 1);
  for (const ev of state.evidence.slice(0, limit)) {
    const glyph = ev.status === "pass"
      ? colorize("✓", TONE.verified, ansi)
      : colorize("✗", TONE.error, ansi);
    const kind = colorize(ev.kind.padEnd(5), TONE.muted, ansi);
    const age = colorize(formatAge(ev.timestamp, now).padStart(3), TONE.muted, ansi);
    const code = ev.exitCode !== null ? colorize(`exit ${ev.exitCode}`, ev.status === "fail" ? TONE.error : TONE.muted, ansi) : "";
    const detail = ev.command ? `${ev.command} → ${ev.summary}` : ev.summary;
    const parts = [
      `${glyph} ${kind} ${ev.harness.padEnd(8)}`,
      age,
      ...(code ? [code] : []),
      colorize(detail, ev.status === "fail" ? TONE.text : TONE.muted, ansi),
    ];
    lines.push(truncateLine(parts.join(dot), width));
  }
  return lines;
}

function renderHealthTab(state: HudState, width: number, maxRows: number, ansi: boolean): string[] {
  const lines: string[] = [];
  const dot = colorize(" · ", TONE.rule, ansi);
  lines.push(colorize("Failover lockouts", TONE.accent, ansi));
  if (state.health.lockouts.length === 0) {
    lines.push(colorize("✓ No active lockouts.", TONE.verified, ansi));
  } else {
    for (const lock of state.health.lockouts.slice(0, Math.max(1, Math.floor(maxRows / 2)))) {
      const ttl = formatDurationMs(lock.remainingMs);
      lines.push(truncateLine(
        [
          `${colorize("!", TONE.error, ansi)} ${colorize(lock.key, TONE.primary, ansi)}`,
          colorize(lock.reason, TONE.attention, ansi),
          colorize(ttl, TONE.muted, ansi),
        ].join(dot),
        width,
      ));
    }
  }

  lines.push("");
  lines.push(colorize("Circuit breakers", TONE.accent, ansi));
  if (state.health.breakers.length === 0) {
    lines.push(colorize("✓ No circuit breakers tripped.", TONE.verified, ansi));
  } else {
    for (const br of state.health.breakers.slice(0, Math.max(1, maxRows - lines.length))) {
      const badge = br.state === "open"
        ? colorize("! open  ", TONE.error, ansi)
        : colorize("✓ closed", TONE.verified, ansi);
      const ttl = br.state === "open" ? formatDurationMs(br.remainingMs) : "";
      lines.push(truncateLine(
        [
          `${badge} ${br.cli.padEnd(10)}`,
          colorize(`${br.fails} fails`, br.fails > 0 ? TONE.attention : TONE.muted, ansi),
          ...(ttl ? [colorize(ttl, TONE.muted, ansi)] : []),
        ].join(dot),
        width,
      ));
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
    colorize("─".repeat(width), TONE.rule, ansi),
    truncateLine(
      colorize(`1 Agents · 2 Evidence · 3 Health · h/l or tab switch · q quit  (${state.generatedAt})`, TONE.muted, ansi),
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
