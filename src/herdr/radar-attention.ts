import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { redactSecrets } from "./pane-text.js";

export type RadarSession = { key: string; native_id: string; client: string; cwd: string; title: string; origin_account?: string };
export type RadarAttention = { id: string; pane: string | null; session: RadarSession | null; title: string; kind: string; timestamp: number; workspaceId: string | null };
type Source = { pane: string; agent: string; nativeSession?: string | null; worktreePath?: string | null; workspaceId?: string | null; cwd: string | null; state: string; attention: string; attentionReason: string | null; report: { inbox: string | null; activity: string; reportedAt: number } | null; workspaceRoots?: Array<{ path: string; workspaceId: string }> };

export function safeRadarText(value: unknown): string {
  return redactSecrets(String(value ?? "")).replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function within(path: string, root: string): boolean {
  const rel = relative(canonical(root), canonical(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function sameRadarWorktree(a: Source, b: Source): boolean {
  const roots = [a.worktreePath, b.worktreePath].filter((path): path is string => typeof path === "string" && isAbsolute(path));
  if (!a.cwd || !b.cwd || !roots.length) return false;
  const matching = roots.filter(root => within(a.cwd!, root) && within(b.cwd!, root));
  if (!matching.length) return false;
  return !roots.some(root => within(a.cwd!, root) !== within(b.cwd!, root));
}

export function sharedWorktreeFiles(
  selectedPane: string,
  peerPanes: readonly string[],
  editedFiles?: ReadonlyMap<string, readonly string[]> | Record<string, readonly string[]>,
): string[] {
  if (!editedFiles || !peerPanes.length) return [];
  const read = (pane: string): readonly string[] => {
    if (editedFiles instanceof Map) return editedFiles.get(pane) ?? [];
    if (typeof (editedFiles as ReadonlyMap<string, readonly string[]>).get === "function") {
      return (editedFiles as ReadonlyMap<string, readonly string[]>).get(pane) ?? [];
    }
    return (editedFiles as Record<string, readonly string[]>)[pane] ?? [];
  };
  const mine = new Set(read(selectedPane));
  if (!mine.size) return [];
  const shared = new Set<string>();
  for (const peer of peerPanes) {
    for (const file of read(peer)) {
      if (mine.has(file)) shared.add(file);
    }
  }
  return [...shared].sort();
}

const ALLOWED_CLIENTS = new Set(["claude", "codex", "kimi", "opencode", "agy", "antigravity"]);

function normalizeClient(client: string): string {
  return client === "agy" ? "antigravity" : client;
}

function matchesNativeSession(agent: Source, client: string, nativeId: string): boolean {
  if (!agent.nativeSession) return false;
  if (agent.nativeSession === `${client}:${nativeId}`) return true;
  const sepIdx = agent.nativeSession.indexOf(":");
  if (sepIdx <= 0) return false;
  return agent.nativeSession.slice(sepIdx + 1) === nativeId
    && normalizeClient(agent.nativeSession.slice(0, sepIdx)) === normalizeClient(client);
}

export function radarAttention(agents: Source[], items: unknown, workspaceRoots: Array<{ path: string; workspaceId: string }> = [], sessionRoots: ReadonlyMap<string, string | null> = new Map()): RadarAttention[] {
  const roots = [...workspaceRoots, ...agents.flatMap(a => [...(a.workspaceRoots || []), ...(a.worktreePath && a.workspaceId ? [{ path: a.worktreePath, workspaceId: a.workspaceId }] : [])])];
  const result: RadarAttention[] = [];
  const seen = new Set<string>();
  const represented = new Set<string>();
  if (Array.isArray(items)) for (const item of items) {
    if (!item || typeof item.id !== "string" || !/^[\w:-]{1,128}$/.test(item.id) || !["question", "approval", "error", "review"].includes(item.event?.kind)) continue;
    const session = Array.isArray(item.sessions) && item.sessions.length === 1 ? item.sessions[0] : null;
    if (!session || typeof session.key !== "string" || !/^[\w:-]+$/.test(session.key) || typeof session.native_id !== "string" || !session.native_id || !ALLOWED_CLIENTS.has(session.client) || typeof session.cwd !== "string" || !isAbsolute(session.cwd)) continue;
    const matches = agents.filter(a => matchesNativeSession(a, session.client, session.native_id) && a.cwd && canonical(a.cwd) === canonical(session.cwd));
    const agent = matches.length === 1 ? matches[0] : undefined;
    const sessionRoot = sessionRoots.get(session.cwd);
    const candidates = roots.filter(root => sessionRoot ? canonical(sessionRoot) === canonical(root.path)
      : sessionRoots.has(session.cwd) ? canonical(session.cwd) === canonical(root.path) : within(session.cwd, root.path))
      .sort((a, b) => canonical(b.path).length - canonical(a.path).length);
    const best = candidates[0];
    const tied = best && candidates.some(root => canonical(root.path) === canonical(best.path) && root.workspaceId !== best.workspaceId);
    const workspaceId = agent?.workspaceId || (!tied ? best?.workspaceId : null) || null;
    const timestamp = Date.parse(item.created_at);
    result.push({ id: `work:${item.id}`, pane: agent?.pane || null, session: { key: session.key, native_id: session.native_id, client: session.client, cwd: session.cwd, origin_account: typeof session.origin_account === "string" ? session.origin_account : undefined, title: safeRadarText(item.title) }, title: safeRadarText(item.title), kind: item.event.kind, timestamp: Number.isFinite(timestamp) ? timestamp : 0, workspaceId });
    seen.add(item.id);
    if (agent) represented.add(agent.pane);
  }
  for (const agent of agents) {
    if (agent.attention === "none" || represented.has(agent.pane) || (agent.report?.inbox && seen.has(agent.report.inbox))) continue;
    result.push({ id: `agent:${agent.pane}`, pane: agent.pane, session: null, title: safeRadarText(agent.report?.activity || agent.attentionReason || agent.state), kind: agent.attentionReason || "blocked", timestamp: agent.report?.reportedAt || 0, workspaceId: agent.workspaceId || null });
  }
  return result.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
}
