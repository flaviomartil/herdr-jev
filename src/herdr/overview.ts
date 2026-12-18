import { lstatSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { listRunHistory, runStateSummary, formatRunAge, type RunHistoryEntry } from "../orchestration/run-history.js";
import { readBoundedEvents } from "../panes/event-reader.js";
import { resolveEffectiveStatusEvent } from "../panes/events.js";
import { redactSecrets } from "./pane-text.js";
import { progressForAgent, progressAttention, PROGRESS_TTL_MS } from "./progress.js";
import { resolveAgentRepoMetadata } from "./sidebar-status.js";
import { resolveStateDir } from "./state-dir.js";

export const LIVE_RUN_STALE_TTL_MS = 15 * 60_000;
const EVENT_MODEL_TTL_MS = 24 * 60 * 60_000;
const RUN_DIR_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const KNOWN_CLIENTS = ["claude", "codex", "kimi", "opencode", "agy", "antigravity"] as const;

interface OverviewSnapshotAgentLike {
  agent?: unknown;
  cwd?: unknown;
  foreground_cwd?: unknown;
}

export interface LiveEventRunSummary {
  runId: string;
  cli: string | null;
  model: string | null;
  status: string | null;
  reason: string | null;
  tool: string | null;
  toolPhase: string | null;
  summary: string | null;
  active: boolean;
  lastEventAt: number;
}

interface LiveEventRunRecord extends LiveEventRunSummary {
  cwd: string | null;
  paneId: string | null;
  sessionId: string | null;
  pid: number | null;
  mtimeMs: number;
}

function normalizeClientName(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "antigravity" || lower === "agy") return "agy";
  return lower;
}

function cleanEventText(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = redactSecrets(raw).replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export function listLiveEventRuns(
  stateDir?: string,
  limit = 100,
  now = Date.now(),
  checkPidAlive: (pid: number) => boolean = isProcessAlive,
): LiveEventRunRecord[] {
  let root: string | null = stateDir ?? null;
  if (!root) {
    try {
      root = resolveStateDir();
    } catch {
      return [];
    }
  }
  const runsRoot = join(root, "runs");
  let entries: Array<{ runId: string; evPath: string; mtimeMs: number }> = [];
  try {
    for (const dirent of readdirSync(runsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory() || !RUN_DIR_NAME.test(dirent.name) || dirent.name === "." || dirent.name === "..") {
        continue;
      }
      const evPath = join(runsRoot, dirent.name, "events.jsonl");
      try {
        const stat = lstatSync(evPath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) continue;
        entries.push({ runId: dirent.name, evPath, mtimeMs: stat.mtimeMs });
      } catch {
        continue;
      }
    }
  } catch {
    return [];
  }
  entries = entries.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, Math.max(0, limit));

  const results: LiveEventRunRecord[] = [];
  for (const item of entries) {
    const read = readBoundedEvents(item.evPath);
    if (!read || (read.events.length === 0 && read.headEvents.length === 0)) continue;

    const { headEvents, tailEvents } = read;
    const allMeta = headEvents.length > 0 ? [...headEvents, ...tailEvents] : tailEvents;
    const startEv = [...read.events].reverse().find((e) => e.type === "start");
    const effectiveStatus = resolveEffectiveStatusEvent(read.events);
    const lastStatus = effectiveStatus?.event;
    const lastTool = [...tailEvents].reverse().find((e) => e.type === "tool");
    const lastReceipt = [...tailEvents].reverse().find((e) => e.type === "receipt");
    const lastOut = [...tailEvents].reverse().find((e) => e.type === "out");
    const exitEv = [...tailEvents].reverse().find((e) => e.type === "exit");
    const interruptedEv = tailEvents.find((e) => e.type === "interrupted");
    const timeoutEv = tailEvents.find((e) => e.type === "timeout");

    let cli: string | null = null;
    if (typeof startEv?.cli === "string" && startEv.cli.trim()) cli = normalizeClientName(startEv.cli);
    else if (typeof startEv?.agent === "string" && startEv.agent.trim()) cli = normalizeClientName(startEv.agent);
    else {
      const cliEv = allMeta.find((e) => typeof e.cli === "string" && e.cli.trim());
      if (cliEv && typeof cliEv.cli === "string") cli = normalizeClientName(cliEv.cli);
      else if (item.runId.startsWith("codex-")) cli = "codex";
      else if (item.runId.startsWith("claude-")) cli = "claude";
      else if (item.runId.startsWith("opencode-")) cli = "opencode";
      else if (item.runId.startsWith("agy-") || item.runId.startsWith("antigravity-")) cli = "agy";
      else if (item.runId.startsWith("kimi-")) cli = "kimi";
    }

    let model: string | null = null;
    for (let i = allMeta.length - 1; i >= 0; i--) {
      const candidate = cleanModel(typeof allMeta[i]?.model === "string" ? (allMeta[i]!.model as string) : null);
      if (candidate) {
        model = candidate;
        break;
      }
    }

    const cwd = typeof startEv?.cwd === "string" && startEv.cwd.trim() ? startEv.cwd.trim() : null;
    const paneId = typeof startEv?.paneId === "string" && startEv.paneId.trim()
      ? startEv.paneId.trim()
      : typeof startEv?.pane === "string" && startEv.pane.trim()
        ? startEv.pane.trim()
        : null;
    const sessionEv = [...allMeta].reverse().find((e) => typeof e.sessionId === "string" && (e.sessionId as string).trim());
    const sessionId = typeof sessionEv?.sessionId === "string" ? sessionEv.sessionId.trim() : null;
    const pid = typeof startEv?.pid === "number" && Number.isInteger(startEv.pid) && startEv.pid > 0 ? startEv.pid : null;

    const statusRaw = effectiveStatus?.status ?? null;
    const tool = typeof lastTool?.tool === "string" ? cleanEventText(lastTool.tool, 48) : null;
    const toolPhase = typeof lastTool?.phase === "string"
      ? cleanEventText(lastTool.phase, 24)
      : typeof lastTool?.status === "string"
        ? cleanEventText(lastTool.status, 24)
        : null;
    const reason = typeof lastStatus?.reason === "string" ? cleanEventText(lastStatus.reason, 48) : null;

    const lastEv = tailEvents[tailEvents.length - 1] ?? headEvents[headEvents.length - 1];
    const lastEventAt = typeof lastEv?.t === "number" && Number.isFinite(lastEv.t) && lastEv.t > 0
      ? lastEv.t
      : read.mtimeMs;

    const hasTerminalEvent = Boolean(exitEv || interruptedEv || timeoutEv);
    const isInactiveStatus = statusRaw === "idle" || statusRaw === "error";
    const active = !hasTerminalEvent && !isInactiveStatus && (
      pid !== null
        ? checkPidAlive(pid)
        : (now - lastEventAt) < LIVE_RUN_STALE_TTL_MS
    );

    let status: string | null = null;
    if (exitEv) {
      status = typeof exitEv.outcome === "string" && exitEv.outcome.trim()
        ? cleanEventText(exitEv.outcome, 24)
        : exitEv.code === 0 ? "done" : "failed";
    } else if (interruptedEv) {
      status = "interrupted";
    } else if (timeoutEv) {
      status = "timeout";
    } else if (statusRaw) {
      status = cleanEventText(statusRaw, 24);
    } else if (toolPhase === "start") {
      status = "working";
    } else if (startEv) {
      status = "working";
    }

    const summary = cleanEventText(lastTool?.summary ?? lastTool?.command)
      ?? cleanEventText(lastStatus?.message)
      ?? cleanEventText(lastReceipt?.summary)
      ?? cleanEventText(lastOut?.line)
      ?? null;

    results.push({
      runId: item.runId,
      cli,
      model,
      cwd,
      paneId,
      sessionId,
      pid,
      active,
      status,
      reason,
      tool,
      toolPhase,
      summary,
      lastEventAt,
      mtimeMs: read.mtimeMs,
    });
  }
  return results;
}

function matchEventRunForAgent(
  eventRuns: readonly LiveEventRunRecord[],
  target: { pane: string; agent?: string | null; sessionId?: string | null; pid?: number | null; cwd?: string | null },
  siblings: ReadonlyArray<{ agent?: string | null; cwd?: string | null }>,
  now: number,
  options?: { includeHistoricalModel?: boolean },
): LiveEventRunRecord | undefined {
  if (!eventRuns.length) return undefined;
  const maxAgeMs = options?.includeHistoricalModel ? EVENT_MODEL_TTL_MS : PROGRESS_TTL_MS;
  const eligible = eventRuns.filter((r) => r.active || (now - r.lastEventAt < maxAgeMs));
  if (!eligible.length) return undefined;
  const byRecency = (a: LiveEventRunRecord, b: LiveEventRunRecord) =>
    (b.active ? 1 : 0) - (a.active ? 1 : 0) || b.lastEventAt - a.lastEventAt || b.mtimeMs - a.mtimeMs;

  const targetCli = normalizeClientName(target.agent);
  const isClientCompatible = (run: LiveEventRunRecord): boolean => {
    const runCli = normalizeClientName(run.cli);
    return !runCli || !targetCli || runCli === targetCli;
  };
  const isSessionCompatible = (run: LiveEventRunRecord): boolean =>
    !run.sessionId || !target.sessionId || run.sessionId === target.sessionId;

  const byPane = eligible
    .filter((r) => r.paneId && r.paneId === target.pane && isClientCompatible(r) && isSessionCompatible(r))
    .sort(byRecency);
  if (byPane[0]) return byPane[0];

  if (target.sessionId) {
    const bySession = eligible.filter(
      (r) => r.sessionId && r.sessionId === target.sessionId && isClientCompatible(r),
    ).sort(byRecency);
    if (bySession[0]) return bySession[0];
  }

  if (typeof target.pid === "number" && Number.isInteger(target.pid) && target.pid > 0) {
    const byPid = eligible
      .filter((r) => r.pid !== null && r.pid === target.pid && isClientCompatible(r) && isSessionCompatible(r))
      .sort(byRecency);
    if (byPid[0]) return byPid[0];
  }

  if (targetCli && target.cwd) {
    const normCwd = normalizeCwd(target.cwd);
    const matchingSiblings = siblings.filter(
      (s) => normalizeClientName(s.agent) === targetCli && typeof s.cwd === "string" && s.cwd.length > 0 && normalizeCwd(s.cwd) === normCwd,
    ).length;
    if (matchingSiblings < 2) {
      const byCliCwd = eligible.filter(
        (r) => !r.paneId && normalizeClientName(r.cli) === targetCli && isSessionCompatible(r) && r.cwd && normalizeCwd(r.cwd) === normCwd,
      ).sort(byRecency);
      if (byCliCwd[0]) return byCliCwd[0];
    }
  }
  return undefined;
}

function formatLiveEventRunSummary(run?: LiveEventRunRecord, now?: number): string {
  if (!run) return "";
  const statusPart = run.status === "blocked" && run.reason ? `blocked(${run.reason})` : (run.status || "");
  const parts = [statusPart, run.tool || ""].filter(Boolean);
  const head = parts.join(" · ");
  const age = run.lastEventAt > 0 ? formatRunAge(run.lastEventAt, now) : "";
  return [head, age].filter(Boolean).join(" ").trim();
}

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
  options?: { radar?: boolean; worktreeRoots?: Map<string, Promise<string | null>>; isPidAlive?: (pid: number) => boolean },
) {
  const result = await run([process.env.HERDR_BIN_PATH || "herdr", "api", "snapshot"]);
  if (!result.ok) throw new Error(result.stderr || "Herdr snapshot unavailable");
  const snapshot = JSON.parse(result.stdout).result?.snapshot;
  if (!Array.isArray(snapshot?.agents) || !Array.isArray(snapshot?.workspaces)) {
    throw new Error("Invalid Herdr snapshot");
  }
  const effectiveNow = now ?? Date.now();
  const runs = Array.isArray(runsOrStateDir)
    ? runsOrStateDir
    : listRunHistory(typeof runsOrStateDir === "string" ? runsOrStateDir : undefined);
  const eventRuns = Array.isArray(runsOrStateDir)
    ? []
    : listLiveEventRuns(
        typeof runsOrStateDir === "string" ? runsOrStateDir : undefined,
        100,
        effectiveNow,
        options?.isPidAlive,
      );
  const branches = new Map<string, Promise<string | null>>();
  const radarRoots: Array<{ path: string; workspaceId: string }> = options?.radar ? snapshot.workspaces.flatMap((item: any) => {
    const path = item?.worktree?.checkout_path || item?.worktree?.path || item?.worktree?.repo_root || item?.cwd
      || (Array.isArray(snapshot.worktrees) ? snapshot.worktrees.find((tree: any) => tree?.open_workspace_id === item?.workspace_id)?.path : null);
    return typeof path === "string" && typeof item?.workspace_id === "string" ? [{ path, workspaceId: item.workspace_id }] : [];
  }) : [];
  const projectRoots = [...radarRoots];
  const snapshotAgents = snapshot.agents as ReadonlyArray<OverviewSnapshotAgentLike>;
  const siblingAgents: Array<{ agent: string | null; cwd: string | null }> = snapshotAgents.map((a) => {
    const rawCwd = a.foreground_cwd || a.cwd;
    return {
      agent: typeof a.agent === "string" ? a.agent : null,
      cwd: typeof rawCwd === "string" ? rawCwd : null,
    };
  });
  const siblingCwds: Array<string | null> = siblingAgents.map((a) => a.cwd);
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
    const nativeSessionId = agent.agent_session?.kind === "id" && typeof agent.agent_session.value === "string"
      ? agent.agent_session.value : null;
    const agentPid = typeof agent.pid === "number" ? agent.pid
      : typeof agent.foreground_pid === "number" ? agent.foreground_pid
        : typeof agent.process_pid === "number" ? agent.process_pid : null;
    const matchedEventRun = matchEventRunForAgent(eventRuns, {
      pane,
      agent: agent.agent || null,
      sessionId: nativeSessionId,
      pid: agentPid,
      cwd: typeof cwd === "string" ? cwd : null,
    }, siblingAgents, effectiveNow);
    const matchedModelRun = matchedEventRun ?? (!tokens.quota_model && !tokens.jev_model
      ? matchEventRunForAgent(eventRuns, {
          pane,
          agent: agent.agent || null,
          sessionId: nativeSessionId,
          pid: agentPid,
          cwd: typeof cwd === "string" ? cwd : null,
        }, siblingAgents, effectiveNow, { includeHistoricalModel: true })
      : undefined);
    const liveRun: LiveEventRunSummary | null = matchedEventRun ? {
      runId: matchedEventRun.runId,
      cli: matchedEventRun.cli,
      model: matchedEventRun.model,
      status: matchedEventRun.status,
      reason: matchedEventRun.reason,
      tool: matchedEventRun.tool,
      toolPhase: matchedEventRun.toolPhase,
      summary: matchedEventRun.summary,
      active: matchedEventRun.active,
      lastEventAt: matchedEventRun.lastEventAt,
    } : null;
    const attentionInfo = (!report && state !== "blocked" && liveRun?.active && liveRun.status === "blocked")
      ? {
          attention: "now",
          attentionReason: liveRun.reason && ["question", "approval", "error"].includes(liveRun.reason) ? liveRun.reason : "blocked",
        }
      : progressAttention(state, report);
    const radarHandle = handle && !(KNOWN_CLIENTS as readonly string[]).includes(String(handle).toLowerCase())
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
      ...attentionInfo,
      agent: agent.agent ?? null,
      model: cleanModel(tokens.quota_model || tokens.jev_model) || cleanModel(matchedModelRun?.model),
      parent: tokens.jev_parent || null,
      role: tokens.jev_role || null,
      handle,
      branch: repoMeta.branch ?? (typeof cwd === "string" ? await branches.get(cwd) : null),
      cwd: typeof cwd === "string" ? cwd : null,
      weekly: weekly.map((key) => tokens[key]).find(Boolean) ?? null,
      context: tokens.quota_context || null,
      run: formatOverviewRun(matchedRun, now) || formatLiveEventRunSummary(matchedEventRun, effectiveNow),
      liveRun,
      ...(options?.radar ? {
        nativeSession: nativeSessionId && (KNOWN_CLIENTS as readonly string[]).includes(agent.agent)
          ? `${agent.agent}:${nativeSessionId}` : null,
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
