import { emitKeypressEvents } from "node:readline";
import { findBlocked, radarJobs } from "./radar-deps.js";
import { basename, isAbsolute } from "node:path";
import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { readOverview } from "./overview.js";
import { progressAttention } from "./progress.js";
import { historyCommand, openSession } from "./sessions.js";
import { radarAttention, safeRadarText, sameRadarWorktree, sharedWorktreeFiles, type RadarAttention } from "./radar-attention.js";
import { renderSwarmGridDetailed, SWARM_GRID_THRESHOLD, type SwarmAgentState, type SwarmGridAgent } from "./swarm-grid.js";

type Agent = Awaited<ReturnType<typeof readOverview>>[number];
type Activity = { id: string; observedAt: number; kind: string; label: string; state: string; branch?: string; evidence?: string; snapshot?: string; sha?: string; stale?: boolean; details?: string[] };
type View = { global: boolean; expanded: boolean; selected: string | null; notice: string; stageOffset?: number; workspaceId?: string | null; attention?: RadarAttention[]; timeline?: boolean; activity?: Activity[]; activityIndex?: number; activityStatus?: string; visibleSelection?: string | null; disarmed?: boolean; worktreeEditedFiles?: ReadonlyMap<string, readonly string[]> | Record<string, readonly string[]> };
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
  return safeRadarText(value);
}

export function radarEvidence(value: string): string {
  try {
    const url = new URL(value);
    const route = /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:commit\/[a-f0-9]{40}(?:\/checks)?|pull\/\d+(?:\/(?:checks|files))?|actions\/runs\/\d+(?:\/job\/\d+)?)$/i;
    if (url.protocol === "https:" && url.hostname === "github.com" && !url.port && !url.username && !url.password && !url.search && !url.hash && route.test(url.pathname)) return url.href;
    return "Evidência indisponível";
  } catch { if (/\bhttps?:\/\//i.test(value)) return "Evidência indisponível"; }
  return clean(value);
}

function workspace(agents: Agent[], env: NodeJS.ProcessEnv): string | null {
  let context: any = {};
  try { context = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON || "{}"); } catch {}
  const explicit = context?.workspace_id || context?.current_workspace_id || context?.focused_workspace_id || env.HERDR_WORKSPACE_ID;
  if (typeof explicit === "string" && explicit) return explicit;
  const focusedPane = context?.focused_pane_id || agents[0]?.focusedPaneId || env.HERDR_PANE_ID;
  return agents.find((agent) => agent.pane === focusedPane)?.workspaceId || agents[0]?.focusedWorkspaceId || (agents as Awaited<ReturnType<typeof readOverview>>).radarContext?.focusedWorkspaceId || null;
}

export function radarRows(agents: Agent[], view: View, env: NodeJS.ProcessEnv = process.env): Agent[] {
  const current = view.workspaceId === undefined ? workspace(agents, env) : view.workspaceId;
  const scoped = !view.global && current ? agents.filter((agent) => agent.workspaceId === current) : agents;
  const attention = scoped.filter((agent) => agent.attention !== "none");
  const working = scoped.filter((agent) => agent.attention === "none" && agent.state !== "done");
  const done = scoped.filter((agent) => agent.attention === "none" && agent.state === "done");
  return [...attention, ...working, ...(view.expanded ? done : [])];
}

function visibleAttention(view: View, current: string | null): RadarAttention[] {
  return (view.attention || []).filter(item => view.global || (current && item.workspaceId === current)).slice(0, 3);
}

export function radarAge(timestamp: number, now = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "sem data";
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return "agora";
  if (seconds < 3600) return `há ${Math.floor(seconds / 60)} min`;
  if (seconds < 86400) return `há ${Math.floor(seconds / 3600)} h`;
  return `há ${Math.floor(seconds / 86400)} d`;
}

function liveRunActivity(agent: Agent): string {
  const lr = agent.liveRun;
  if (!lr) return "";
  const statusText = lr.status === "blocked" && lr.reason ? `blocked (${lr.reason})` : (lr.status || "");
  const toolText = lr.tool && lr.summary
    ? (lr.summary.startsWith(`${lr.tool}:`) || lr.summary.startsWith(`${lr.tool} `) ? lr.summary : `${lr.tool}: ${lr.summary}`)
    : (lr.tool || lr.summary || "");
  return [statusText, toolText].filter(Boolean).map(clean).join(" · ");
}

function selectedAgent(agents: Agent[], view: View): Agent | undefined {
  const item = view.attention?.find(entry => entry.id === view.selected);
  return agents.find(agent => agent.pane === (item?.pane || view.selected));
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

function wrapEvidence(value: string, width: number): string[] {
  const label = "  Evidência: ";
  if (Bun.stringWidth(label + value) <= width) return [label + value];
  const lines = [label.trimEnd()];
  let line = "";
  for (const { segment } of graphemes.segment(value)) {
    if (line && Bun.stringWidth(line + segment) > width) { lines.push(line); line = ""; }
    line += segment;
  }
  if (line) lines.push(line);
  return lines;
}

export function renderRadar(agents: Agent[], view: View, columns: number, rows: number, color: boolean, env: NodeJS.ProcessEnv = process.env): string {
  const width = Math.max(1, columns);
  const height = Math.max(1, rows);
  const current = view.workspaceId === undefined ? workspace(agents, env) : view.workspaceId;
  const scoped = !view.global && current ? agents.filter((agent) => agent.workspaceId === current) : agents;
  const list = radarRows(agents, view, env);
  const selected = selectedAgent(agents, view) || (view.selected ? undefined : list[0]);
  const attentionItems = visibleAttention(view, current);
  const selectedItem = attentionItems.find(item => item.id === view.selected);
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
  const attention = view.attention ? view.attention.filter(item => view.global || (current && item.workspaceId === current)).length
    : scoped.filter((agent) => agent.attention !== "none").length;
  const working = scoped.filter((agent) => agent.attention === "none" && agent.state === "working").length;
  const done = scoped.filter((agent) => agent.attention === "none" && agent.state === "done").length;
  const scopeRoot = (agents as Awaited<ReturnType<typeof readOverview>>).radarContext?.roots.find(root => root.workspaceId === current)?.path;
  const scope = view.global ? "All workspaces" : current ? clean(scoped[0]?.project || (scopeRoot && basename(scopeRoot)) || current) : "All · workspace unavailable";
  const top: string[] = [];
  let selectedTop = -1;
  top.push(`${paint(tone.accent, "◈ Jev Radar")}  ${paint(tone.rule, "/")}  ${paint("1", scope)}`);
  if (!view.timeline) top.push(`  ${paint(attention ? tone.attention : tone.muted, `! ${attention} attention`)}    ${paint(working ? tone.running : tone.muted, `● ${working} working`)}    ${paint(tone.muted, `✓ ${done} completed`)}`);
  if (view.attention) {
    top.push(paint(tone.accent, "  PRECISA DE VOCÊ"));
    if (!attentionItems.length) top.push("  Nenhuma pendência neste workspace");
    const ordered = selectedItem ? [selectedItem, ...attentionItems.filter(item => item !== selectedItem)] : attentionItems;
    const displayed = view.timeline && height < 16 && ordered.length > 1 ? [ordered[0]!] : ordered;
    for (const item of displayed) {
      const agent = agents.find(agent => agent.pane === item.pane);
      const name = clean(agent?.handle || agent?.agent || item.session?.client || "agente");
      const reason: Record<string, string> = { question: "pergunta", approval: "aprovação", error: "bloqueio", blocked: "bloqueio", review: "revisão" };
      const status = `${shorten(name, width < 54 ? Math.max(3, width - 17) : 24)} · ${reason[item.kind] || clean(item.kind)}`;
      const active = item.id === view.selected;
      if (active) selectedTop = top.length;
      top.push(paint(active ? tone.selected : tone.attention, ` ${active ? "❯" : " "} ${status}${width >= 54 ? ` · ${radarAge(item.timestamp)} · ${clean(item.title)}` : ""}`));
      if (width < 54) top.push(paint(active ? tone.selected : "1", `   ${radarAge(item.timestamp)} · ${clean(item.title)}`));
    }
  }
  if (view.timeline) {
    const activity = view.activity || [];
    const entry = activity[Math.min(view.activityIndex || 0, Math.max(0, activity.length - 1))];
    top.push(paint(tone.accent, `  TIMELINE ${activity.length ? `${(view.activityIndex || 0) + 1}/${activity.length}` : ""} · [ ]`));
    if (entry) {
      const states: Record<string, string> = { reconciling: "A reconciliar", confirmed: "Confirmado", failed: "Falhou", pending: "Pendente", reported: "Reportado" };
      const when = Number.isFinite(entry.observedAt) && entry.observedAt > 0 && entry.observedAt <= 8.64e15
        ? new Date(entry.observedAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
      top.push(paint(tone.phase, `  ${[states[entry.state] || clean(entry.state), clean(entry.kind), entry.stale && "desatualizado", when].filter(Boolean).join(" · ")}`));
      top.push(`  ${[clean(entry.label), clean(entry.branch)].filter(Boolean).join(" · ")}`);
      if (entry.evidence) top.push(...wrapEvidence(radarEvidence(entry.evidence), width));
      const snapshot = typeof entry.snapshot === "string" && /^[a-f0-9]{32,64}$/i.test(entry.snapshot) ? entry.snapshot : "";
      const sha = typeof entry.sha === "string" && /^[a-f0-9]{7,64}$/i.test(entry.sha) ? entry.sha : "";
      if (snapshot) top.push(`  Snapshot: ${width < 76 ? `${snapshot.slice(0, 12)}…` : snapshot}`);
      if (sha) top.push(`  SHA: ${width < 52 ? `${sha.slice(0, 12)}…` : sha}`);
      if (Array.isArray(entry.details) && entry.details.length) top.push(`  ${entry.details.map(clean).join(" · ")}`);
    } else top.push(`  ${clean(view.activityStatus || "Sem eventos")}`);
  }
  if (height >= 18) top.push(paint(tone.rule, `  ${"─".repeat(Math.max(0, width - 4))}`));
  if (latest) {
    const verified = stages.filter((stage) => stage.state === "done").length;
    const filled = stages.length ? Math.round(12 * verified / stages.length) : 0;
    const bar = width >= 58 && stages.length ? `  ${paint(tone.verified, "━".repeat(filled))}${paint(tone.rule, "─".repeat(12 - filled))}` : "";
    top.push(`  ${paint(tone.phase, "Phase")}  ${clean(phase?.id || "no stages")}  ${paint("1", `${verified}/${stages.length} verified`)}${bar}${view.global ? `  ·  ${clean(latest.project)}` : ""}`);
    if (height >= 11 && stages.length) {
      const offset = (view.stageOffset || 0) % stages.length;
      const stage = stages[offset]!;
      const waiting = findBlocked(radarJobs(stages)).find(job => job.id === stage.id && job.reason === "blocked");
      if (waiting) top.push("  " + clean(stage.id) + " ← " + waiting.deps.map(clean).join(", "));
      top.push(`  ${paint(tone.muted, `Stage ${offset + 1}/${stages.length}`)}  ${stageState(stage.state)}  ${clean(stage.id)}${stages.length > 1 ? "  ·  s next" : ""}`);
    }
  } else top.push(`  ${paint(tone.phase, "Phase")}  no associated run`);
  if (selected && height >= 9) {
    top.push(`  ${paint("1", "Selected")}  ${clean(selected.handle || selected.pane)}  ${paint(tone.muted, [selected.agent, selected.model, selected.branch, selected.weekly].filter(Boolean).map(clean).join(" · "))}`);
    if (selected.report) {
      const percent = selected.report.percent;
      const filled = Math.round((percent ?? 0) / 10);
      const bar = percent === null ? "" : `  ${paint(tone.running, "━".repeat(filled))}${paint(tone.rule, "─".repeat(10 - filled))} ${percent}% reported`;
      top.push(`  ${clean(selected.report.activity)}${bar}`);
    } else {
      const liveText = liveRunActivity(selected);
      top.push(`  ${liveText || "Update unavailable"}`);
    }
    const peers = scoped.filter(agent => agent.pane !== selected.pane && sameRadarWorktree(selected, agent));
    if (peers.length) {
      const shared = sharedWorktreeFiles(selected.pane, peers.map(peer => peer.pane), view.worktreeEditedFiles);
      const filesSuffix = shared.length
        ? ` · mesmo arquivo: ${shared.slice(0, 2).map(clean).join(", ")}${shared.length > 2 ? ` (+${shared.length - 2})` : ""}`
        : "";
      top.push(`  PRESENÇA · mesma worktree: ${peers.map(agent => clean(agent.handle || agent.pane)).join(", ")}${filesSuffix}`);
    }
  }
  if (selectedItem && !selectedItem.pane && height >= 9) top.push(`  SESSÃO FECHADA · ${clean(selectedItem.session?.client)} · r retomar`);
  const swarmPool = scoped.filter(agent => !attentionItems.some(item => item.pane === agent.pane));
  const useSwarmGrid = swarmPool.length > SWARM_GRID_THRESHOLD;
  if (view.notice && height >= 9) top.push(`  ${clean(view.notice)}`);
  else if (height >= 11 && !useSwarmGrid) {
    if (height >= 16) top.push("");
    top.push(`  ${paint(tone.accent, "Agents")}  ${paint(tone.muted, `${list.filter(agent => !attentionItems.some(item => item.pane === agent.pane)).length} visible`)}`);
  } else if (useSwarmGrid && height >= 16) {
    top.push("");
  }
  const footerLinesCount = height >= 16 ? 3 : 2;
  const header = top.slice(0, Math.max(0, height - (view.timeline ? footerLinesCount : footerLinesCount + 1)));
  const available = Math.max(0, height - header.length - footerLinesCount);
  let body: string[];
  let selectedBody: boolean;
  if (useSwarmGrid) {
    const swarmItems: SwarmGridAgent[] = swarmPool.map((agent) => {
      const label = agent.handle && agent.handle !== agent.agent ? clean(agent.handle) : clean(agent.agent || agent.pane);
      const activityText = agent.report ? clean(agent.report.activity) : liveRunActivity(agent);
      const projectSuffix = (view.global || !current) && agent.project ? clean(agent.project) : "";
      const snippet = [label, activityText || (agent.agent && agent.agent !== label ? clean(agent.agent) : ""), projectSuffix].filter(Boolean).join(" · ");
      const state: SwarmAgentState = agent.state === "failed" || agent.state === "error"
        ? "failed"
        : agent.attention !== "none" || agent.state === "blocked" || agent.state === "waiting"
          ? "blocked"
          : agent.state === "done"
            ? "done"
            : agent.state === "working" || agent.state === "running"
              ? "working"
              : "idle";
      return {
        id: agent.pane,
        label,
        snippet,
        state,
        progress: agent.report?.percent ?? null,
        selected: agent.pane === selected?.pane,
      };
    });
    const rendered = renderSwarmGridDetailed(swarmItems, { width, color, indent: "  ", maxLines: available });
    body = rendered.lines;
    selectedBody = Boolean(view.selected && rendered.visibleIds.has(view.selected));
  } else {
    const shownList = list.filter(agent => !attentionItems.some(item => item.pane === agent.pane));
    const index = Math.max(0, shownList.findIndex((agent) => agent.pane === selected?.pane));
    const start = Math.max(0, Math.min(index - Math.floor(available / 2), shownList.length - available));
    body = shownList.slice(start, start + available).map((agent) => {
      const isSelected = agent.pane === selected?.pane;
      const marker = agent.attention !== "none" ? "!" : agent.state === "working" ? "●" : agent.state === "done" ? "✓" : "○";
      const status = agent.attention !== "none" ? `attention: ${clean(agent.attentionReason || agent.state)}` : clean(agent.state || "unknown");
      const client = clean(agent.agent || "agent");
      const pane = clean(agent.pane);
      const handle = agent.handle && agent.handle !== agent.agent ? clean(agent.handle) : pane;
      const identity = width >= 54 ? `${client} · ${shorten(handle, 23)}` : `${shorten(pane, 13)} ${client}`;
      const project = view.global || !current ? ` · ${clean(agent.project)}` : "";
      const rowActivity = agent.report ? clean(agent.report.activity) : liveRunActivity(agent);
      const activity = width >= 74 && rowActivity ? `  ·  ${rowActivity}` : "";
      let label = ` ${isSelected ? "❯" : " "} ${marker}  ${identity}  ·  ${status}${project}${activity} `;
      if (isSelected) {
        const padTarget = Math.max(0, width - 1);
        const curWidth = Bun.stringWidth(label);
        if (curWidth < padTarget) label += " ".repeat(padTarget - curWidth);
      }
      return paint(isSelected ? tone.selected : agent.attention === "now" ? tone.attention : agent.attention === "soon" ? tone.phase : agent.state === "working" ? tone.running : tone.muted, label);
    });
    if (!list.length && available) body.push("  No agents in this view.");
    selectedBody = shownList.slice(start, start + available).some(agent => agent.pane === view.selected);
  }
  view.visibleSelection = (selectedTop >= 0 && selectedTop < header.length || selectedBody) ? view.selected : null;
  const footerRule = height >= 16 ? [paint(tone.rule, `  ${"─".repeat(Math.max(0, width - 4))}`)] : [];
  const footer = [
    ...footerRule,
    ...(width >= 54 ? [
      paint(tone.muted, `  ${view.expanded ? "▾" : "▸"} ${done} completed  ·  d toggle  ·  g ${view.global ? "workspace" : "global"}`),
      paint(tone.muted, "  ↑↓ / j k · Enter open · r resume · t timeline · Esc / q"),
    ] : [
      paint(tone.muted, width >= 24 ? "  t timeline · [ ] events" : "t [ ] r"),
      paint(tone.muted, width >= 24 ? "  jk · ↵ open · r · Esc/q" : "jk ↵ r Esc/q"),
    ]),
  ];
  return [...header, ...body, ...footer].slice(-height).map(clip).join("\r\n");
}

export function radarKey(agents: Agent[], view: View, key: { name?: string; ctrl?: boolean }, env: NodeJS.ProcessEnv = process.env): "close" | string | null {
  if (key.name === "q" || key.name === "escape" || (key.ctrl && key.name === "c")) return "close";
  if (key.name === "g") view.global = !view.global;
  if (key.name === "d") view.expanded = !view.expanded;
  if (key.name === "s") view.stageOffset = (view.stageOffset || 0) + 1;
  if (key.name === "t") { view.timeline = !view.timeline; view.activityIndex = 0; }
  if (key.name === "[" || key.name === "]") view.activityIndex = Math.max(0, Math.min((view.activity?.length || 1) - 1, (view.activityIndex || 0) + (key.name === "[" ? -1 : 1)));
  const list = radarRows(agents, view, env);
  const current = view.workspaceId === undefined ? workspace(agents, env) : view.workspaceId;
  const attention = visibleAttention(view, current);
  const choices = [...attention.map(item => item.id), ...list.filter(agent => !attention.some(item => item.pane === agent.pane)).map(agent => agent.pane)];
  if (view.selected && !choices.includes(view.selected)) { view.selected = null; view.disarmed = true; }
  if (!view.selected && !view.disarmed && !key.name) view.selected = choices[0] || null;
  if (["up", "k", "down", "j"].includes(key.name || "") && choices.length) {
    const index = choices.indexOf(view.selected || "");
    const delta = key.name === "up" || key.name === "k" ? -1 : 1;
    view.selected = choices[index < 0 ? 0 : Math.max(0, Math.min(choices.length - 1, index + delta))] || null;
    view.disarmed = false;
  }
  return key.name === "return" && view.selected && (view.visibleSelection === undefined || view.visibleSelection === view.selected) ? `focus:${view.selected}` : null;
}

export async function focusRadarPane(pane: string, run: RunCommand): Promise<string> {
  if (!/^[a-zA-Z0-9:_-]+$/.test(pane)) return "Focus unavailable: invalid pane";
  try {
    const result = await run([process.env.HERDR_BIN_PATH || "herdr", "agent", "focus", pane]);
    return result.ok ? `Focused ${pane}` : `Focus unavailable: ${clean(result.stderr || "command failed")}`;
  } catch (error) { return `Focus unavailable: ${clean(error instanceof Error ? error.message : error)}`; }
}

export async function focusVerifiedRadarAgent(agent: Agent, run: RunCommand): Promise<string> {
  if (!agent.terminalId || !agent.workspaceId) return "Foco indisponível: identidade da sessão não comprovada";
  try {
    const result = await run([process.env.HERDR_BIN_PATH || "herdr", "api", "snapshot"]);
    if (!result.ok) return "Foco indisponível: snapshot não disponível";
    const live = JSON.parse(result.stdout).result?.snapshot?.agents;
    if (!Array.isArray(live)) return "Foco indisponível: snapshot inválido";
    const match = live.filter((item: any) => item.pane_id === agent.pane && item.terminal_id === agent.terminalId && item.workspace_id === agent.workspaceId && (item.agent ?? null) === agent.agent
      && (!agent.nativeSession || item.agent_session?.kind === "id" && `${item.agent}:${item.agent_session.value}` === agent.nativeSession));
    if (match.length !== 1) return "Foco indisponível: identidade mudou";
    if (agent.nativeSession) {
      const data = await historyCommand(["list", "--no-index", "--client", agent.agent, "--search", agent.nativeSession.slice(agent.agent.length + 1), "--limit", "10000"], run);
      if (!Array.isArray(data.sessions) || data.sessions.length >= 10000) return "Foco indisponível: identidade ambígua";
      const aliases = data.sessions.filter((session: any) => `${session.client}:${session.native_id}` === agent.nativeSession);
      if (aliases.length !== 1 || !agent.cwd || aliases[0].cwd !== agent.cwd) return "Foco indisponível: identidade ambígua";
    }
    return focusRadarPane(agent.pane, run);
  } catch { return "Foco indisponível: snapshot inválido"; }
}

export function reconcileRadarSelection(view: View, previous: RadarAttention[], next: RadarAttention[]): void {
  if (!view.selected) return;
  const old = previous.find(item => item.id === view.selected);
  const pane = old?.pane || view.selected;
  const equivalent = next.filter(item => item.pane === pane);
  if (old && !next.some(item => item.id === old.id)) {
    view.selected = equivalent.length === 1 ? equivalent[0]!.id : pane;
  } else if (!old && equivalent.length === 1) view.selected = equivalent[0]!.id;
}

export async function readRadarInbox(run: RunCommand, root?: string): Promise<unknown[]> {
  const base = ["work-list", "--events", "--status", "open"];
  const [global, scoped] = await Promise.all([
    historyCommand([...base, "--limit", "100"], run),
    root ? historyCommand([...base, "--project", root, "--limit", "10000"], run) : Promise.resolve({ items: [] }),
  ]);
  if (!Array.isArray(global.items) || !Array.isArray(scoped.items)) throw new Error("Invalid inbox");
  return [...new Map([...global.items, ...scoped.items].map((item: any) => [item.id, item])).values()];
}

export async function runRadar(): Promise<void> {
  const input = process.stdin;
  const output = process.stdout;
  const view: View = { global: false, expanded: false, selected: null, notice: "", attention: [] };
  const lifetime = new AbortController();
  const run = createProcessCommandAdapter({ timeoutMs: 2500, signal: lifetime.signal });
  let agents: Awaited<ReturnType<typeof readOverview>> = [];
  let loading = false;
  let inboxLoading = false;
  let inboxUpdated = 0;
  let inboxItems: unknown = [];
  const worktreeRoots = new Map<string, Promise<string | null>>();
  const sessionRoots = new Map<string, string | null>();
  let activityRequest = 0;
  let worktreeFilesRequest = 0;
  let worktreeFilesLoading = false;
  let worktreeFilesUpdated = 0;
  let worktreeFilesSignature = "";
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
      agents = await readOverview(run, undefined, undefined, { radar: true, worktreeRoots });
      if (view.workspaceId === undefined) view.workspaceId = workspace(agents, process.env);
      { const next = radarAttention(agents, inboxItems, agents.radarContext?.roots, sessionRoots); reconcileRadarSelection(view, view.attention || [], next); view.attention = next; }
      const colliding = agents.filter(agent => agents.some(other => other.pane !== agent.pane && sameRadarWorktree(agent, other)));
      if (!colliding.length) {
        worktreeFilesRequest++;
        view.worktreeEditedFiles = undefined;
        worktreeFilesSignature = "";
      } else {
        const sig = colliding.map(agent => `${agent.pane}:${agent.nativeSession || ""}:${agent.worktreePath || ""}:${agent.cwd || ""}`).sort().join("|");
        if (!worktreeFilesLoading && (sig !== worktreeFilesSignature || Date.now() - worktreeFilesUpdated >= 10000)) {
          const request = ++worktreeFilesRequest;
          worktreeFilesLoading = true;
          worktreeFilesUpdated = Date.now();
          worktreeFilesSignature = sig;
          const path = "./radar-activity.js";
          void import(path).then(({ readWorktreeEditedFiles }) =>
            readWorktreeEditedFiles(colliding.map(agent => ({ pane: agent.pane, session: agent.nativeSession, worktreePath: agent.worktreePath, cwd: agent.cwd })))
          ).then(edited => {
            if (!closed && request === worktreeFilesRequest) { view.worktreeEditedFiles = edited; draw(); }
          }).catch(() => {}).finally(() => { worktreeFilesLoading = false; });
        }
      }
      if (view.notice.startsWith("Update unavailable:")) view.notice = "";
      if (!inboxLoading && Date.now() - inboxUpdated >= 15000) {
        inboxLoading = true;
        inboxUpdated = Date.now();
        const root = agents.radarContext?.projectRoots.find(entry => entry.workspaceId === view.workspaceId)?.path
          || agents.find(agent => agent.workspaceId === view.workspaceId && agent.worktreePath)?.worktreePath || undefined;
        void readRadarInbox(run, root).then(async items => {
          const data = { items };
          if (!closed) {
            const sessions = Array.isArray(data.items) ? data.items.flatMap((item: any) => Array.isArray(item?.sessions) ? item.sessions : []) : [];
            const missing = [...new Set<string>(sessions.map((session: any) => session?.cwd).filter((cwd: unknown): cwd is string => typeof cwd === "string" && isAbsolute(cwd) && !sessionRoots.has(cwd)))];
            for (const cwd of missing) sessionRoots.set(cwd, null);
            const prior = view.selected;
            inboxItems = data.items;
            { const next = radarAttention(agents, inboxItems, agents.radarContext?.roots, sessionRoots); reconcileRadarSelection(view, view.attention || [], next); view.attention = next; }
            radarKey(agents, view, {});
            if (view.timeline && prior !== view.selected) void loadActivity();
            draw();
            for (const cwd of missing) {
              if (closed) break;
              if (!worktreeRoots.has(cwd)) worktreeRoots.set(cwd, run(["git", "-C", cwd, "rev-parse", "--show-toplevel"]).then(result => {
                const path = result.ok ? result.stdout.trim() : "";
                return isAbsolute(path) && !/[\r\n\0]/.test(path) ? path : null;
              }).catch(() => null));
              sessionRoots.set(cwd, await worktreeRoots.get(cwd)!);
            }
            if (closed) return;
            const previous = view.selected;
            inboxItems = data.items;
            { const next = radarAttention(agents, inboxItems, agents.radarContext?.roots, sessionRoots); reconcileRadarSelection(view, view.attention || [], next); view.attention = next; }
            radarKey(agents, view, {});
            if (view.timeline && previous !== view.selected) void loadActivity();
            draw();
          }
        }).catch(() => { if (!closed) { view.notice = "Inbox indisponível"; draw(); } }).finally(() => { inboxLoading = false; });
      }
      radarKey(agents, view, {});
    } catch (error) {
      agents = agents.map((agent) => agent.report && agent.report.expiresAt <= Date.now()
        ? { ...agent, report: null, ...progressAttention(agent.state, null) } : agent);
      view.notice = `Update unavailable: ${clean(error instanceof Error ? error.message : error)}`;
    } finally { loading = false; draw(); }
  };
  const loadActivity = async () => {
    const request = ++activityRequest;
    view.activity = [];
    view.activityIndex = 0;
    view.activityStatus = "Carregando…";
    const item = view.attention?.find(entry => entry.id === view.selected);
    const agent = selectedAgent(agents, view);
    const session = item?.session?.key || agent?.nativeSession;
    if (!session && !agent) { view.activityStatus = "Sessão indisponível"; return; }
    try {
      const path = "./radar-activity.js";
      const { readRadarActivity } = await import(path);
      const data = await readRadarActivity({ session, pane: agent?.pane || "", handle: agent?.handle, cwd: item?.session?.cwd || agent?.cwd, branch: agent?.branch });
      if (request === activityRequest && !closed) { view.activity = Array.isArray(data) ? data : []; view.activityStatus = "Sem eventos"; }
    } catch {
      if (request === activityRequest && !closed) view.activityStatus = "Timeline indisponível";
    }
    draw();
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
  const keypress = async (text: string, key: { name?: string; ctrl?: boolean }) => {
    if (text === "[" || text === "]") key = { ...key, name: text };
    const previous = view.selected;
    const action = radarKey(agents, view, key);
    if (action === "close") { close(); return; }
    if (view.timeline && (key.name === "t" || previous !== view.selected)) void loadActivity();
    if (!view.timeline && key.name === "t") activityRequest++;
    if ((key.name === "return" || key.name === "r") && view.selected && view.visibleSelection === view.selected && (output.rows || 24) >= 3 && (output.columns || 80) >= 20) {
      const item = view.attention?.find(entry => entry.id === view.selected);
      const agent = selectedAgent(agents, view);
      try {
        if (item?.session && (key.name === "r" || key.name === "return" && item.pane)) {
          const result = await openSession(item.session, run, { verifyIdentity: true, workspaceId: item.workspaceId, ...(item.pane && agent ? { pane: { pane: agent.pane, terminalId: agent.terminalId, workspaceId: agent.workspaceId } } : {}) });
          view.notice = result.status === "focused" ? "Sessão aberta" : "Retomada solicitada";
        } else if (item?.pane && agent && key.name === "return") {
          view.notice = await focusVerifiedRadarAgent(agent, run);
        } else if (item && !item.pane) view.notice = "Pane fechado · pressione r para retomar";
        else if (agent && key.name === "return") view.notice = await focusVerifiedRadarAgent(agent, run);
      } catch { view.notice = "Sessão indisponível ou identidade ambígua"; }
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
