import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { listRunHistory, runStateSummary, formatRunAge, type RunHistoryEntry } from "../orchestration/run-history.js";
import { progressForAgent, progressAttention, PROGRESS_TTL_MS } from "./progress.js";
import { resolveAgentRepoMetadata } from "./sidebar-status.js";
import { basename, isAbsolute } from "node:path";

function runReferencesPane(
  projection: Record<string, any>,
  paneId: string,
  handle?: string | null,
  agentName?: string | null,
  includeLocators = false,
): boolean {
  const targets = new Set([paneId, handle, agentName].filter((id): id is string => typeof id === "string" && id.length > 0));
  if (!targets.size) return false;

  const matches = (value: unknown) => typeof value === "string" && targets.has(value);
  const references = (item: any) => {
    if (!includeLocators) return matches(item.pane) || matches(item.agent) || matches(item.pane_id);
    const explicitPane = [item.locator?.pane, item.pane, item.pane_id].find(value => typeof value === "string" && value.length > 0);
    if (explicitPane) return explicitPane === paneId;
    return Boolean(handle && [item.locator?.agent, item.agent, item.actor].includes(handle));
  };

  if (references(projection)) return true;

  const tasks = Array.isArray(projection.tasks) ? projection.tasks : Array.isArray(projection.stages) ? projection.stages : [];
  for (const task of tasks) {
    if (!task || typeof task !== "object") continue;
    if (references(task)) return true;
    if (Array.isArray(task.attempts)) {
      for (const attempt of task.attempts) {
        if (!attempt || typeof attempt !== "object") continue;
        if (references(attempt)) return true;
      }
    }
  }
  return false;
}

function normalizeCwd(cwd: string): string {
  return cwd.replace(/\/+$/, "") || "/";
}

function runMatchesCwd(projection: Record<string, any>, paneCwd?: string | null): boolean {
  if (!paneCwd || typeof paneCwd !== "string") return false;
  const cwd = projection.cwd ?? projection.run?.cwd;
  return typeof cwd === "string" && cwd.length > 0 && normalizeCwd(cwd) === normalizeCwd(paneCwd);
}

function hasRunReferences(projection: Record<string, any>): boolean {
  const has = (item: any) => [item?.pane, item?.pane_id, item?.agent, item?.actor,
    item?.locator?.pane, item?.locator?.agent].some((value) => typeof value === "string" && value.length > 0);
  if (has(projection)) return true;
  const tasks = Array.isArray(projection.tasks) ? projection.tasks : Array.isArray(projection.stages) ? projection.stages : [];
  return tasks.some((task: any) => has(task) || (Array.isArray(task?.attempts) && task.attempts.some(has)));
}

export function matchRunForPane(
  runs: readonly RunHistoryEntry[],
  pane: { pane: string; handle?: string | null; agent?: string | null; cwd?: string | null },
  options?: { siblingCwds?: readonly (string | null | undefined)[]; unreferencedCwdOnly?: boolean; includeLocators?: boolean },
): RunHistoryEntry | undefined {
  const sorted = [...runs].sort((a, b) => b.timestampMs - a.timestampMs || b.mtimeMs - a.mtimeMs);
  const directMatch = sorted.find((r) => runReferencesPane(r.projection, pane.pane, pane.handle, pane.agent, options?.includeLocators));
  if (directMatch) return directMatch;
  if (pane.cwd) {
    if (options?.siblingCwds) {
      const normalized = normalizeCwd(pane.cwd);
      const matchingPanes = options.siblingCwds.filter(
        (cwd) => typeof cwd === "string" && cwd.length > 0 && normalizeCwd(cwd) === normalized,
      ).length;
      if (matchingPanes >= 2) return undefined;
    }
    return sorted.find((r) => (!options?.unreferencedCwdOnly || !hasRunReferences(r.projection)) && runMatchesCwd(r.projection, pane.cwd));
  }
  return undefined;
}

export function cleanModel(model?: string | null): string | null {
  if (typeof model !== "string") return null;
  const cleaned = model.replace(/^[\s\u200B\u200C\u200D\uFEFF]+|[\s\u200B\u200C\u200D\uFEFF]+$/g, "").trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function formatOverviewRun(entry?: RunHistoryEntry, now?: number): string {
  if (!entry) return "";
  const summary = runStateSummary(entry.projection);
  const age = formatRunAge(entry.timestampMs, now);
  return `${summary} ${age}`.trim();
}

export async function readOverview(
  run: RunCommand = createProcessCommandAdapter(),
  runsOrStateDir?: readonly RunHistoryEntry[] | string,
  now?: number,
  options?: { radar?: boolean; worktreeRoots?: Map<string, Promise<string | null>> },
) {
  const result = await run([process.env.HERDR_BIN_PATH || "herdr", "api", "snapshot"]);
  if (!result.ok) throw new Error(result.stderr || "Herdr snapshot unavailable");
  const snapshot = JSON.parse(result.stdout).result?.snapshot;
  if (!Array.isArray(snapshot?.agents) || !Array.isArray(snapshot?.workspaces)) {
    throw new Error("Invalid Herdr snapshot");
  }
  const runs = Array.isArray(runsOrStateDir)
    ? runsOrStateDir
    : listRunHistory(typeof runsOrStateDir === "string" ? runsOrStateDir : undefined);
  const branches = new Map<string, Promise<string | null>>();
  const radarRoots: Array<{ path: string; workspaceId: string }> = options?.radar ? snapshot.workspaces.flatMap((item: any) => {
    const path = item?.worktree?.checkout_path || item?.worktree?.path || item?.worktree?.repo_root || item?.cwd
      || (Array.isArray(snapshot.worktrees) ? snapshot.worktrees.find((tree: any) => tree?.open_workspace_id === item?.workspace_id)?.path : null);
    return typeof path === "string" && typeof item?.workspace_id === "string" ? [{ path, workspaceId: item.workspace_id }] : [];
  }) : [];
  const projectRoots = [...radarRoots];
  const siblingCwds: Array<string | null> = snapshot.agents.map((a: any) => {
    const c = a.foreground_cwd || a.cwd;
    return typeof c === "string" ? c : null;
  });
  const agents = await Promise.all(snapshot.agents.map(async (agent: any) => {
    const cwd = agent.foreground_cwd || agent.cwd;
    const repoMeta = resolveAgentRepoMetadata(agent, snapshot);
    let worktreePath = repoMeta.worktreePath;
    if (options?.radar && typeof cwd === "string" && isAbsolute(cwd)) {
      const cache = options.worktreeRoots ?? new Map<string, Promise<string | null>>();
      if (!cache.has(cwd)) cache.set(cwd, run(["git", "-C", cwd, "rev-parse", "--show-toplevel"]).then(result => {
        const path = result.ok ? result.stdout.trim() : "";
        return isAbsolute(path) && !/[\r\n\0]/.test(path) ? path : null;
      }).catch(() => null));
      worktreePath = await cache.get(cwd)! || null;
    }
    if (options?.radar && worktreePath && repoMeta.workspaceId) radarRoots.push({ path: worktreePath, workspaceId: repoMeta.workspaceId });
    if (!options?.radar && repoMeta.branch === null && typeof cwd === "string" && !branches.has(cwd)) {
      branches.set(cwd, run(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])
        .then((git) => git.ok ? git.stdout.trim() : null));
    }
    const tokens = agent.tokens ?? {};
    const weekly = ["quota_week_normal", "quota_week_warning", "quota_week_danger", "quota_week_unknown",
      "quota_week_inline_normal", "quota_week_inline_warning", "quota_week_inline_danger", "quota_week_inline_unknown"];
    const pane = agent.pane_id;
    const handle = tokens.jev_handle || null;
    const matchedRun = matchRunForPane(runs, {
      pane,
      handle,
      agent: agent.agent || null,
      cwd: typeof cwd === "string" ? cwd : null,
    }, { siblingCwds });
    const report = progressForAgent(agent, now);
    const state = agent.agent_status ?? "unknown";
    const radarHandle = handle && !["codex", "claude", "kimi", "opencode"].includes(String(handle).toLowerCase())
      && snapshot.agents.filter((item: any) => item.tokens?.jev_handle === handle).length === 1 ? handle : null;
    const radarRun = options?.radar ? matchRunForPane(runs, {
      pane, handle: radarHandle, cwd: typeof cwd === "string" ? cwd : null,
    }, { siblingCwds, unreferencedCwdOnly: true, includeLocators: true }) : undefined;
    const stages = radarRun?.projection.tasks ?? radarRun?.projection.stages;
    return {
      project: options?.radar && worktreePath && (!repoMeta.project || repoMeta.project === agent.workspace_id)
        ? basename(worktreePath) : repoMeta.project ?? agent.workspace_id,
      pane: agent.pane_id,
      state,
      report: report ? { ...report, expiresAt: report.reportedAt + PROGRESS_TTL_MS } : null,
      ...progressAttention(state, report),
      agent: agent.agent,
      model: cleanModel(tokens.quota_model || tokens.jev_model),
      parent: tokens.jev_parent || null,
      role: tokens.jev_role || null,
      handle,
      branch: repoMeta.branch ?? (typeof cwd === "string" ? await branches.get(cwd) : null),
      cwd: typeof cwd === "string" ? cwd : null,
      weekly: weekly.map((key) => tokens[key]).find(Boolean) ?? null,
      context: tokens.quota_context || null,
      run: formatOverviewRun(matchedRun, now),
      ...(options?.radar ? {
        nativeSession: agent.agent_session?.kind === "id" && typeof agent.agent_session.value === "string"
          && ["claude", "codex", "kimi", "opencode"].includes(agent.agent)
          ? `${agent.agent}:${agent.agent_session.value}` : null,
        terminalId: typeof agent.terminal_id === "string" ? agent.terminal_id : null,
        worktreePath,
        workspaceId: repoMeta.workspaceId,
        focusedWorkspaceId: typeof snapshot.focused_workspace_id === "string" ? snapshot.focused_workspace_id : null,
        focusedPaneId: typeof snapshot.focused_pane_id === "string" ? snapshot.focused_pane_id : null,
        stages: Array.isArray(stages) ? stages.flatMap((stage: any) => stage && typeof stage === "object"
          && typeof stage.id === "string" && typeof stage.state === "string"
          ? [{ id: stage.id, state: stage.state, ...(Array.isArray(stage.deps)
            ? { deps: stage.deps.filter((id: unknown) => typeof id === "string") } : {}) }] : []) : [],
        hasRun: Boolean(radarRun),
        runTimestamp: radarRun?.timestampMs ?? null,
      } : {}),
    };
  }));
  const rank: Record<string, number> = { now: 2, soon: 1, none: 0 };
  const sorted = agents.sort((a, b) => rank[b.attention]! - rank[a.attention]!) as typeof agents & { radarContext?: { focusedWorkspaceId: string | null; roots: Array<{ path: string; workspaceId: string }>; projectRoots: Array<{ path: string; workspaceId: string }> } };
  if (options?.radar) Object.defineProperty(sorted, "radarContext", { value: {
    focusedWorkspaceId: typeof snapshot.focused_workspace_id === "string" ? snapshot.focused_workspace_id : null,
    roots: radarRoots,
    projectRoots,
  } });
  return sorted;
}
