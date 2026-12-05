import { redactSecrets } from "./pane-text.js";

export const SWARM_GRID_THRESHOLD = 6;

/** Unicode braille density levels from empty (0 dots) to full (8 dots): ⠀⣀⣄⣤⣦⣶⣷⣿ */
export const BRAILLE_LEVELS = ["⠀", "⣀", "⣄", "⣤", "⣦", "⣶", "⣷", "⣿"] as const;

export type SwarmAgentState = "working" | "done" | "blocked" | "waiting" | "failed" | "idle";

export interface SwarmGridAgent {
  id?: string;
  label: string;
  snippet?: string | null;
  state: SwarmAgentState;
  /** Optional explicit completion percentage (0..100). */
  progress?: number | null;
  selected?: boolean;
}

export interface SwarmGridOptions {
  width: number;
  /** Emit plain text without ANSI escapes when true. */
  noColor?: boolean;
  /** Convenience inverse of noColor (matches radar/hud call sites). Overridden by noColor when set. */
  color?: boolean;
  /** Optional frame tick for deterministic working activity bars. */
  tick?: number;
  /** Optional total line budget (header + rule + rows + footer). */
  maxLines?: number;
  /** Optional leading indent applied to every line (e.g. "  " in Radar). */
  indent?: string;
  /** Optional header title (defaults to "Agent Swarm"). */
  title?: string;
}

export interface SwarmGridRenderResult {
  lines: string[];
  columns: number;
  visibleIds: Set<string>;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const TONE = {
  accent: "1;38;5;80",
  index: "38;5;80",
  emerald: "38;5;78",
  emeraldBold: "1;38;5;114",
  amber: "1;38;5;221",
  red: "1;38;5;203",
  text: "38;5;252",
  muted: "38;5;248",
  rule: "38;5;243",
  selected: "1;38;5;231;48;5;24",
} as const;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  return typeof Bun !== "undefined" && typeof Bun.stringWidth === "function"
    ? Bun.stringWidth(plain)
    : plain.length;
}

function paint(code: string, text: string, useColor: boolean): string {
  if (!useColor || !text) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

function sanitizeText(value: unknown): string {
  const raw = redactSecrets(String(value ?? "")).replace(ANSI_ESCAPE_RE, "");
  return raw.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}

function truncatePlain(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";
  let out = "";
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(text)) {
    const segW = visibleWidth(segment);
    if (used + segW >= maxWidth) break;
    out += segment;
    used += segW;
  }
  return `${out}…`;
}

function clipAnsiLine(line: string, maxWidth: number, useColor: boolean): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(line) <= maxWidth) return line;
  if (!useColor) return truncatePlain(stripAnsi(line), maxWidth);
  const target = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let out = "";
  let used = 0;
  let hasAnsi = false;
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\x1b") {
      ANSI_ESCAPE_RE.lastIndex = i;
      const match = ANSI_ESCAPE_RE.exec(line);
      if (match && match.index === i) {
        out += match[0];
        hasAnsi = true;
        i += match[0].length;
        continue;
      }
    }
    const nextEsc = line.indexOf("\x1b", i);
    const chunk = nextEsc === -1 ? line.slice(i) : line.slice(i, nextEsc);
    let exhausted = false;
    for (const { segment } of GRAPHEMES.segment(chunk)) {
      const segW = visibleWidth(segment);
      if (used + segW > target) {
        exhausted = true;
        break;
      }
      out += segment;
      used += segW;
    }
    if (exhausted) break;
    i = nextEsc === -1 ? line.length : nextEsc;
  }
  if (maxWidth > 1) out += "…";
  if (hasAnsi) out += "\x1b[0m";
  return out;
}

/**
 * Responsive column count based on terminal width:
 * - < 66: 1 col
 * - 66..99: 2 cols
 * - 100..139: 3 cols
 * - 140..179: 4 cols
 * - >= 180: 5 cols
 */
export function swarmGridColumns(width: number): number {
  if (width < 66) return 1;
  if (width < 100) return 2;
  if (width < 140) return 3;
  if (width < 180) return 4;
  return 5;
}

function stateTone(state: SwarmAgentState): string {
  switch (state) {
    case "done":
      return TONE.emeraldBold;
    case "working":
      return TONE.emerald;
    case "blocked":
    case "waiting":
      return TONE.amber;
    case "failed":
      return TONE.red;
    case "idle":
      return TONE.muted;
  }
}

function statusGlyph(state: SwarmAgentState): string {
  switch (state) {
    case "done":
      return "✓";
    case "failed":
      return "✗";
    case "blocked":
    case "waiting":
      return "!";
    case "working":
      return "●";
    case "idle":
      return "○";
  }
}

/**
 * Renders a bracketed braille activity/progress bar like `[⣿⣿⣿⣿⠀⠀]`.
 * Uses 6 inner braille slots (8 visible chars total) by default, or `slots` when specified.
 */
export function renderBrailleBar(
  state: SwarmAgentState,
  progress: number | null | undefined,
  opts: { slots?: number; index?: number; tick?: number; color?: boolean; selected?: boolean } = {},
): string {
  const slots = Math.max(4, Math.min(6, opts.slots ?? 6));
  const useColor = opts.color ?? true;
  const index = opts.index ?? 0;
  const tick = opts.tick ?? 0;

  let pct: number;
  if (typeof progress === "number" && Number.isFinite(progress)) {
    pct = Math.max(0, Math.min(100, progress));
  } else if (state === "done") {
    pct = 100;
  } else if (state === "working") {
    // Smooth deterministic activity wave across slots (approx 36%..86% filled)
    const step = ((index * 5 + tick * 3) % 9);
    pct = 36 + step * 6;
  } else if (state === "blocked" || state === "waiting") {
    pct = 50;
  } else if (state === "failed") {
    pct = 42;
  } else {
    pct = 8;
  }

  const maxUnits = slots * 7;
  const totalUnits = Math.round((pct / 100) * maxUnits);
  const toneCode = stateTone(state);

  let filledPart = "";
  let emptyPart = "";
  for (let s = 0; s < slots; s++) {
    const level = Math.max(0, Math.min(7, totalUnits - s * 7));
    const glyph = BRAILLE_LEVELS[level]!;
    if (level > 0) filledPart += glyph;
    else emptyPart += glyph;
  }

  if (!useColor || opts.selected) {
    return `[${filledPart}${emptyPart}]`;
  }
  const open = paint(TONE.rule, "[", true);
  const close = paint(TONE.rule, "]", true);
  const filled = filledPart ? paint(toneCode, filledPart, true) : "";
  const empty = emptyPart ? paint(TONE.rule, emptyPart, true) : "";
  return `${open}${filled}${empty}${close}`;
}

function renderCell(
  agent: SwarmGridAgent,
  index: number,
  cellWidth: number,
  tick: number,
  useColor: boolean,
  padRight: boolean,
): string {
  const idxText = String(index + 1).padStart(3, "0");
  const slots = cellWidth >= 22 ? 6 : 4;
  const glyph = statusGlyph(agent.state);
  const bar = renderBrailleBar(agent.state, agent.progress, {
    slots,
    index,
    tick,
    color: useColor,
    selected: agent.selected,
  });

  const barVisible = slots + 2; // '[' + slots + ']'
  const prefixWidth = idxText.length + 1 + barVisible + 1 + 1; // "001 [⣿⣿⣿] ✓"
  const rawSnippet = sanitizeText(agent.snippet || agent.label);
  const hasSnippetSpace = cellWidth - prefixWidth >= 2;
  const snippetBudget = hasSnippetSpace ? cellWidth - prefixWidth - 1 : 0;
  const snippet = snippetBudget > 0 ? truncatePlain(rawSnippet, snippetBudget) : "";

  const plainCell = snippet
    ? `${idxText} ${stripAnsi(bar)} ${glyph} ${snippet}`
    : `${idxText} ${stripAnsi(bar)} ${glyph}`;

  const usedWidth = visibleWidth(plainCell);
  const pad = padRight && usedWidth < cellWidth ? " ".repeat(cellWidth - usedWidth) : "";

  if (usedWidth > cellWidth) {
    const clipped = truncatePlain(plainCell, cellWidth);
    const clipPad = padRight && visibleWidth(clipped) < cellWidth ? " ".repeat(cellWidth - visibleWidth(clipped)) : "";
    return agent.selected && useColor ? paint(TONE.selected, clipped + clipPad, true) : clipped + clipPad;
  }

  if (!useColor) {
    return plainCell + pad;
  }

  if (agent.selected) {
    return paint(TONE.selected, plainCell + pad, true);
  }

  const coloredIdx = paint(TONE.index, idxText, true);
  const coloredGlyph = paint(stateTone(agent.state), glyph, true);
  const snippetTone = agent.state === "failed"
    ? TONE.red
    : agent.state === "blocked" || agent.state === "waiting"
      ? TONE.amber
      : agent.state === "done" || agent.state === "idle"
        ? TONE.muted
        : TONE.text;
  const coloredSnippet = snippet ? ` ${paint(snippetTone, snippet, true)}` : "";

  return `${coloredIdx} ${bar} ${coloredGlyph}${coloredSnippet}${pad}`;
}

function renderFooterBar(done: number, total: number, barWidth: number, fillTone: string, useColor: boolean): string {
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const filled = Math.round(ratio * barWidth);
  const empty = Math.max(0, barWidth - filled);
  const left = filled > 0 ? paint(fillTone, "━".repeat(filled), useColor) : "";
  const right = empty > 0 ? paint(TONE.rule, "─".repeat(empty), useColor) : "";
  return `${left}${right}`;
}

export function renderSwarmGridDetailed(agents: readonly SwarmGridAgent[], opts: SwarmGridOptions): SwarmGridRenderResult {
  const width = Math.max(1, Math.floor(opts.width));
  const useColor = opts.noColor !== undefined ? !opts.noColor : (opts.color ?? true);
  const indent = opts.indent ?? "";
  const indentWidth = visibleWidth(indent);
  const innerWidth = Math.max(1, width - indentWidth);
  const tick = opts.tick ?? 0;
  const title = sanitizeText(opts.title || "Agent Swarm") || "Agent Swarm";

  const total = agents.length;
  const active = agents.filter((a) => a.state === "working").length;
  const done = agents.filter((a) => a.state === "done").length;
  const blocked = agents.filter((a) => a.state === "blocked" || a.state === "waiting").length;
  const failed = agents.filter((a) => a.state === "failed").length;

  const cols = swarmGridColumns(innerWidth);
  const gutter = cols > 1 ? "  " : "";
  const gutterWidth = gutter.length;
  const cellWidth = Math.max(1, Math.floor((innerWidth - (cols - 1) * gutterWidth) / cols));

  // Header + thin accent rule
  const dot = paint(TONE.rule, "·", useColor);
  const headerParts = [
    paint(TONE.accent, `◈ ${title}`, useColor),
    paint(active > 0 ? TONE.emerald : TONE.muted, `${active} working`, useColor),
    paint(done === total && total > 0 ? TONE.emeraldBold : TONE.text, `${done}/${total} done`, useColor),
    ...(blocked > 0 ? [paint(TONE.amber, `${blocked} waiting`, useColor)] : []),
    ...(failed > 0 ? [paint(TONE.red, `${failed} failed`, useColor)] : []),
  ];
  const headerLine = clipAnsiLine(`${indent}${headerParts.join(` ${dot} `)}`, width, useColor);
  const ruleLine = clipAnsiLine(`${indent}${paint(TONE.rule, "─".repeat(innerWidth), useColor)}`, width, useColor);

  // Build grid rows
  const allRows: Array<{ line: string; ids: string[]; hasSelected: boolean }> = [];
  for (let start = 0; start < total; start += cols) {
    const rowAgents = agents.slice(start, start + cols);
    const cells: string[] = [];
    const ids: string[] = [];
    let hasSelected = false;
    for (let c = 0; c < rowAgents.length; c++) {
      const agent = rowAgents[c]!;
      const globalIdx = start + c;
      const isLastInRow = c === rowAgents.length - 1;
      cells.push(renderCell(agent, globalIdx, cellWidth, tick, useColor, !isLastInRow));
      if (agent.id) ids.push(agent.id);
      if (agent.selected) hasSelected = true;
    }
    const line = clipAnsiLine(`${indent}${cells.join(gutter)}`, width, useColor);
    allRows.push({ line, ids, hasSelected });
  }

  // Footer with aggregate progress bar
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const isComplete = total > 0 && done === total;
  let footerPrefixPlain: string;
  let footerTone: string;
  if (isComplete) {
    footerPrefixPlain = `✓ Complete (${total}/${total})`;
    footerTone = TONE.emeraldBold;
  } else if (active > 0 || (blocked === 0 && failed === 0)) {
    footerPrefixPlain = `● Working (${done}/${total})`;
    footerTone = active > 0 ? TONE.emerald : TONE.muted;
  } else if (blocked > 0) {
    footerPrefixPlain = `! Waiting (${done}/${total})`;
    footerTone = TONE.amber;
  } else {
    footerPrefixPlain = `✗ Failed (${done}/${total})`;
    footerTone = TONE.red;
  }

  const pctPlain = `${pct}%`;
  const barSpace = innerWidth - visibleWidth(footerPrefixPlain) - visibleWidth(pctPlain) - 2;
  const footerLine = barSpace >= 4
    ? clipAnsiLine(
      `${indent}${paint(footerTone, footerPrefixPlain, useColor)} ${renderFooterBar(done, total, Math.min(20, barSpace), footerTone, useColor)} ${paint(footerTone, pctPlain, useColor)}`,
      width,
      useColor,
    )
    : clipAnsiLine(`${indent}${paint(footerTone, `${footerPrefixPlain} ${pctPlain}`, useColor)}`, width, useColor);

  // Respect optional vertical line budget while keeping header + rule + footer visible
  const maxLines = opts.maxLines !== undefined ? Math.max(1, Math.floor(opts.maxLines)) : undefined;
  const useFooterGap = maxLines === undefined || maxLines >= 6;
  let selectedRows = allRows;
  if (maxLines !== undefined) {
    if (maxLines <= 1) {
      return { lines: [footerLine], columns: cols, visibleIds: new Set() };
    }
    if (maxLines === 2) {
      return { lines: [headerLine, footerLine], columns: cols, visibleIds: new Set() };
    }
    if (maxLines === 3) {
      return { lines: [headerLine, ruleLine, footerLine], columns: cols, visibleIds: new Set() };
    }
    const chromeLines = useFooterGap ? 4 : 3;
    const maxBodyRows = Math.max(0, maxLines - chromeLines);
    if (allRows.length > maxBodyRows) {
      const selRow = Math.max(0, allRows.findIndex((r) => r.hasSelected));
      const startRow = Math.max(0, Math.min(selRow - Math.floor(maxBodyRows / 2), allRows.length - maxBodyRows));
      selectedRows = allRows.slice(startRow, startRow + maxBodyRows);
    }
  }

  const visibleIds = new Set<string>();
  for (const row of selectedRows) {
    for (const id of row.ids) visibleIds.add(id);
  }

  const lines = [
    headerLine,
    ruleLine,
    ...selectedRows.map((r) => r.line),
    ...(useFooterGap ? [""] : []),
    footerLine,
  ];
  return { lines, columns: cols, visibleIds };
}

export function renderSwarmGridLines(agents: readonly SwarmGridAgent[], opts: SwarmGridOptions): string[] {
  return renderSwarmGridDetailed(agents, opts).lines;
}

export function renderSwarmGrid(agents: readonly SwarmGridAgent[], opts: SwarmGridOptions): string {
  return renderSwarmGridLines(agents, opts).join("\n");
}
