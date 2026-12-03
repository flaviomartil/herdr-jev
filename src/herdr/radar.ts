import { emitKeypressEvents } from "node:readline";
import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { readOverview } from "./overview.js";
import { progressAttention } from "./progress.js";

type Agent = Awaited<ReturnType<typeof readOverview>>[number];
type View = { global: boolean; expanded: boolean; selected: string | null; notice: string; stageOffset?: number };
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const tone = {
  accent: "1;38;5;80",
  attention: "1;38;5;221",
  running: "38;5;117",
  verified: "38;5;114",
  phase: "1;38;5;147",
  muted: "38;5;248",
  rule: "38;5;243",
  selected: "1;38;5;231;48;5;24",
};

function clean(value: unknown): string {
  return String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
}

function workspace(agents: Agent[], env: NodeJS.ProcessEnv): string | null {
  let context: any = {};
  try { context = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON || "{}"); } catch {}
  const explicit = context?.workspace_id || context?.current_workspace_id || context?.focused_workspace_id || env.HERDR_WORKSPACE_ID;
  if (typeof explicit === "string" && explicit) return explicit;
  const focusedPane = context?.focused_pane_id || agents[0]?.focusedPaneId || env.HERDR_PANE_ID;
  return agents.find((agent) => agent.pane === focusedPane)?.workspaceId || agents[0]?.focusedWorkspaceId || null;
}

export function radarRows(agents: Agent[], view: View, env: NodeJS.ProcessEnv = process.env): Agent[] {
  const current = workspace(agents, env);
  const scoped = !view.global && current ? agents.filter((agent) => agent.workspaceId === current) : agents;
  const attention = scoped.filter((agent) => agent.attention !== "none");
  const working = scoped.filter((agent) => agent.attention === "none" && agent.state !== "done");
  const done = scoped.filter((agent) => agent.attention === "none" && agent.state === "done");
  return [...attention, ...working, ...(view.expanded ? done : [])];
}

function stageState(state: string): string {
  if (state === "done") return "✓ verified";
  if (state === "settled_unverified") return "◐ reported · unverified";
  if (state === "working" || state === "running") return "● working";
  if (state === "blocked" || state === "failed") return `! ${state}`;
  return `○ ${clean(state) || "unknown"}`;
}

function shorten(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  if (width <= 1) return width === 1 ? "…" : "";
  let result = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    used += Bun.stringWidth(segment);
    if (used >= width) break;
    result += segment;
  }
  return `${result}…`;
}

export function renderRadar(agents: Agent[], view: View, columns: number, rows: number, color: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const width = Math.max(1, columns);
  const height = Math.max(1, rows);
  const current = workspace(agents, env);
  const scoped = !view.global && current ? agents.filter((agent) => agent.workspaceId === current) : agents;
  const list = radarRows(agents, view, env);
  const selected = list.find((agent) => agent.pane === view.selected) || list[0];
  const active = scoped.filter((agent) => agent.hasRun && (agent.stages || []).some((stage: { state: string }) => !["done", "settled_unverified"].includes(stage.state)));
  const withRun = active.length ? active : scoped.filter((agent) => agent.hasRun);
  const latest = [...withRun].sort((a, b) => (b.runTimestamp || 0) - (a.runTimestamp || 0))[0];
  const stages: Array<{ id: string; state: string }> = latest?.stages || [];
  const phase = stages.find((stage) => ["working", "running", "blocked", "failed"].includes(stage.state)) || stages.find((stage) => stage.state !== "done") || stages.at(-1);
  const paint = (code: string, text: string) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const clip = (s: string) => {
    const plain = s.replace(/\x1b\[[0-9;]*m/g, "");
    const short = shorten(plain, width);
    if (short === plain) return s;
    const style = color ? s.match(/\x1b\[[0-9;]*m/)?.[0] : undefined;
    return style ? `${style}${short}\x1b[0m` : short;
  };
  const attention = scoped.filter((agent) => agent.attention !== "none").length;
  const working = scoped.filter((agent) => agent.attention === "none" && agent.state === "working").length;
  const done = scoped.filter((agent) => agent.attention === "none" && agent.state === "done").length;
  const scope = view.global ? "ALL WORKSPACES" : current ? clean(scoped[0]?.project || current) : "ALL · workspace unavailable";
  const top: string[] = [];
  top.push(`${paint(tone.accent, "◈ JEV RADAR")}  ${paint(tone.rule, "/")}  ${paint("1", scope)}`);
  top.push(`  ${paint(attention ? tone.attention : tone.muted, `! ${attention} attention`)}    ${paint(tone.running, `● ${working} working`)}    ${paint(tone.muted, `✓ ${done} completed`)}`);
  if (height >= 18) top.push(paint(tone.rule, `  ${"─".repeat(Math.max(0, Math.min(width - 4, 80)))}`));
  if (latest) {
    const verified = stages.filter((stage) => stage.state === "done").length;
    const filled = stages.length ? Math.round(12 * verified / stages.length) : 0;
    const bar = width >= 58 && stages.length ? `  ${paint(tone.verified, "━".repeat(filled))}${paint(tone.rule, "─".repeat(12 - filled))}` : "";
    top.push(`  ${paint(tone.phase, "PHASE")}  ${clean(phase?.id || "no stages")}  ${paint("1", `${verified}/${stages.length} verified`)}${bar}${view.global ? `  ·  ${clean(latest.project)}` : ""}`);
    if (height >= 11 && stages.length) {
      const offset = (view.stageOffset || 0) % stages.length;
      const stage = stages[offset]!;
      top.push(`  ${paint(tone.muted, `STAGE ${offset + 1}/${stages.length}`)}  ${stageState(stage.state)}  ${clean(stage.id)}${stages.length > 1 ? "  ·  s next" : ""}`);
    }
  } else top.push(`  ${paint(tone.phase, "PHASE")}  no associated run`);
  if (selected && height >= 9) {
    top.push(`  ${paint("1", "SELECTED")}  ${clean(selected.handle || selected.pane)}  ${paint(tone.muted, [selected.agent, selected.model, selected.branch, selected.weekly].filter(Boolean).map(clean).join(" · "))}`);
    if (selected.report) {
      const percent = selected.report.percent;
      const filled = Math.round((percent ?? 0) / 10);
      const bar = percent === null ? "" : `  ${paint(tone.running, "━".repeat(filled))}${paint(tone.rule, "─".repeat(10 - filled))} ${percent}% reported`;
      top.push(`  ${clean(selected.report.activity)}${bar}`);
    } else top.push("  Update unavailable");
  }
  if (view.notice && height >= 9) top.push(`  ${clean(view.notice)}`);
  else if (height >= 11) top.push(`  ${paint(tone.accent, "AGENTS")}  ${paint(tone.muted, `${list.length} visible`)}`);
  const header = top.slice(0, Math.max(0, height - 3));
  const available = Math.max(0, height - header.length - 2);
  const index = Math.max(0, list.findIndex((agent) => agent.pane === selected?.pane));
  const start = Math.max(0, Math.min(index - Math.floor(available / 2), list.length - available));
  const body = list.slice(start, start + available).map((agent) => {
    const isSelected = agent.pane === selected?.pane;
    const marker = agent.attention !== "none" ? "!" : agent.state === "working" ? "●" : agent.state === "done" ? "✓" : "○";
    const status = agent.attention !== "none" ? `attention: ${clean(agent.attentionReason || agent.state)}` : clean(agent.state || "unknown");
    const client = clean(agent.agent || "agent");
    const pane = clean(agent.pane);
    const handle = agent.handle && agent.handle !== agent.agent ? clean(agent.handle) : pane;
    const identity = width >= 54 ? `${client} · ${shorten(handle, 23)}` : `${shorten(pane, 13)} ${client}`;
    const project = view.global || !current ? ` · ${clean(agent.project)}` : "";
    const activity = width >= 74 && agent.report ? `  ·  ${clean(agent.report.activity)}` : "";
    const label = ` ${isSelected ? "❯" : " "} ${marker}  ${identity}  ·  ${status}${project}${activity} `;
    return paint(isSelected ? tone.selected : agent.attention === "now" ? tone.attention : agent.attention === "soon" ? tone.phase : agent.state === "working" ? tone.running : tone.muted, label);
  });
  if (!list.length && available) body.push("  No agents in this view.");
  const footer = width >= 54 ? [
    paint(tone.muted, `  ${view.expanded ? "▾" : "▸"} ${done} completed  ·  d toggle  ·  g ${view.global ? "workspace" : "global"}`),
    paint(tone.muted, "  ↑↓ / j k move  ·  Enter focus  ·  Esc / q close"),
  ] : [
    paint(tone.muted, width >= 24 ? "  g scope · d done · s stage" : "g:scope d:done"),
    paint(tone.muted, width >= 24 ? "  ↑↓/jk · Enter · Esc/q" : "jk ↵ Esc/q"),
  ];
  return [...header, ...body, ...footer].slice(-height).map(clip).join("\r\n");
}

export function radarKey(agents: Agent[], view: View, key: { name?: string; ctrl?: boolean }, env: NodeJS.ProcessEnv = process.env): "close" | string | null {
  if (key.name === "q" || key.name === "escape" || (key.ctrl && key.name === "c")) return "close";
  if (key.name === "g") view.global = !view.global;
  if (key.name === "d") view.expanded = !view.expanded;
  if (key.name === "s") view.stageOffset = (view.stageOffset || 0) + 1;
  const list = radarRows(agents, view, env);
  if (!list.some((agent) => agent.pane === view.selected)) view.selected = list[0]?.pane || null;
  if (["up", "k", "down", "j"].includes(key.name || "") && list.length) {
    const index = Math.max(0, list.findIndex((agent) => agent.pane === view.selected));
    const delta = key.name === "up" || key.name === "k" ? -1 : 1;
    view.selected = list[Math.max(0, Math.min(list.length - 1, index + delta))]?.pane || null;
  }
  return key.name === "return" && view.selected ? `focus:${view.selected}` : null;
}

export async function focusRadarPane(pane: string, run: RunCommand): Promise<string> {
  if (!/^[a-zA-Z0-9:_-]+$/.test(pane)) return "Focus unavailable: invalid pane";
  try {
    const result = await run([process.env.HERDR_BIN_PATH || "herdr", "agent", "focus", pane]);
    return result.ok ? `Focused ${pane}` : `Focus unavailable: ${clean(result.stderr || "command failed")}`;
  } catch (error) { return `Focus unavailable: ${clean(error instanceof Error ? error.message : error)}`; }
}

export async function runRadar(): Promise<void> {
  const input = process.stdin;
  const output = process.stdout;
  const view: View = { global: false, expanded: false, selected: null, notice: "" };
  const lifetime = new AbortController();
  const run = createProcessCommandAdapter({ timeoutMs: 2500, signal: lifetime.signal });
  let agents: Agent[] = [];
  let loading = false;
  let closed = false;
  let finish: () => void = () => {};
  let timer: ReturnType<typeof setInterval>;
  const previousRaw = input.isRaw;
  const draw = () => {
    if (!closed) output.write(`\x1b[H\x1b[2J${renderRadar(agents, view, output.columns || 80, output.rows || 24, process.env.NO_COLOR === undefined, process.env)}`);
  };
  const refresh = async () => {
    if (loading || closed) return;
    loading = true;
    try {
      agents = await readOverview(run, undefined, undefined, { radar: true });
      if (view.notice.startsWith("Update unavailable:")) view.notice = "";
      const list = radarRows(agents, view);
      if (!list.some((agent) => agent.pane === view.selected)) view.selected = list[0]?.pane || null;
    } catch (error) {
      agents = agents.map((agent) => agent.report && agent.report.expiresAt <= Date.now()
        ? { ...agent, report: null, ...progressAttention(agent.state, null) } : agent);
      view.notice = `Update unavailable: ${clean(error instanceof Error ? error.message : error)}`;
    } finally { loading = false; draw(); }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    lifetime.abort();
    clearInterval(timer);
    input.off("keypress", keypress);
    input.off("end", close);
    output.off("resize", draw);
    process.off("SIGTERM", close);
    process.off("SIGINT", close);
    if (input.isTTY) input.setRawMode(Boolean(previousRaw));
    input.pause();
    output.write("\x1b[?25h\x1b[?1049l");
    finish();
  };
  const keypress = async (_text: string, key: { name?: string; ctrl?: boolean }) => {
    const action = radarKey(agents, view, key);
    if (action === "close") { close(); return; }
    if (key.name === "return") {
      const pane = action?.slice("focus:".length);
      if (pane && (output.rows || 24) >= 3 && (output.columns || 80) >= 20) view.notice = await focusRadarPane(pane, run);
    }
    draw();
  };
  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  input.on("keypress", keypress);
  input.once("end", close);
  output.on("resize", draw);
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
  output.write("\x1b[?1049h\x1b[?25l");
  timer = setInterval(refresh, 2000);
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  void refresh();
  await finished;
}
