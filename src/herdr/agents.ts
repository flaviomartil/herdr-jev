import { basename, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { readGridWorkerRecords, readAllGridWorkerRecords, pruneGridWorkers, settleDeadRecords, updateGridWorkers, gridFileMtimeMs, type GridWorkerRecord } from "./launcher.js";
import { readOverview, matchRunForPane, formatOverviewRun } from "./overview.js";
import { listRunHistory, type RunHistoryEntry } from "../orchestration/run-history.js";
import { createHerdrClient, createProcessCommandAdapter, type HerdrClient } from "./client.js";
import { isTestGuardActive } from "./state-dir.js";
import { listHarnessRunsAsync, type HarnessWorkerRun } from "../harness/bridge.js";
import { canonicalSocketPath, probeSocket, readSocketInstance } from "./server-identity.js";
import { resolveHerdrSocketPath } from "./socket.js";
import { classifyRecord, observeQuiet, sameListingSource, type ListingSource, type LivePane, type PaneListing, type QuietObservation, type RecordVerdict, type ServerAccess } from "./stale-records.js";

export type AgentState = "blocked" | "working" | "idle" | "done" | "unknown";

export interface AgentRow {
  slot: number;
  state: AgentState;
  loud: boolean;
  handle: string | null;
  client: string | null;
  model: string | null;
  branch: string | null;
  commitsAhead: number | null;
  uncommitted: number | null;
  run: string | null;
  paneId?: string;
  callerPaneId?: string;
  runId?: string;
  runState?: string;
  role?: string;
  effort?: string;
  dead?: true;
  stale?: true;
}

export interface AgentProjectGroup {
  project: string;
  rows: AgentRow[];
}

export type GitRunner = (
  args: string[],
  cwd?: string,
) => Promise<{ ok: boolean; stdout: string; stderr: string; code?: number } | string>;

export interface AgentsViewDeps {
  stateDir?: string;
  git?: GitRunner;
  gitRunner?: GitRunner;
  overviewData?: readonly any[];
  readOverview?: () => Promise<any[]>;
  runs?: readonly RunHistoryEntry[];
  now?: number;
  workers?: readonly GridWorkerRecord[];
  client?: HerdrClient;
  herdrClient?: HerdrClient;
  harnessRuns?: readonly HarnessWorkerRun[] | null;
  showAll?: boolean;
  access?: ServerAccess;
}

export interface AgentsView {
  groups: AgentProjectGroup[];
  hiddenDead: number;
  hiddenStale: number;
}

const HARNESS_RUNS_TIMEOUT_MS = 3_000;

export const defaultGitRunner: GitRunner = async (args: string[], cwd?: string) => {
  const proc = spawnSync("git", args, { cwd: cwd ?? process.cwd(), encoding: "utf8" });
  return {
    ok: proc.status === 0,
    stdout: proc.stdout ?? "",
    stderr: proc.stderr ?? "",
    code: proc.status ?? 1,
  };
};

async function execGit(
  runner: GitRunner,
  args: string[],
  cwd?: string,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const res = await runner(args, cwd);
    if (typeof res === "string") {
      return { ok: true, stdout: res, stderr: "" };
    }
    return {
      ok: res.ok ?? (res.code === 0),
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  } catch (err) {
    return { ok: false, stdout: "", stderr: String(err) };
  }
}

function normalizeState(state?: string | null): AgentState {
  if (!state) return "unknown";
  const s = state.toLowerCase();
  if (s === "blocked") return "blocked";
  if (s === "working" || s === "running") return "working";
  if (s === "idle") return "idle";
  if (s === "done" || s === "completed" || s === "finished") return "done";
  return "unknown";
}

function stageAgentState(state: string): AgentState {
  if (state === "working" || state === "claimed") return "working";
  if (state === "blocked") return "blocked";
  if (state === "reported" || state === "verified" || state === "failed") return "done";
  return "unknown";
}

export function parseLivePanes(stdout: string): LivePane[] | null {
  if (!stdout || !stdout.trim()) return null;
  let parsed: any = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const firstBrace = stdout.indexOf("{");
    const lastBrace = stdout.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(stdout.slice(firstBrace, lastBrace + 1));
      } catch {
      }
    }
  }
  if (parsed) {
    const layout = parsed.result?.layout ?? parsed.layout ?? parsed.result?.panes ?? parsed.panes ?? parsed.result ?? parsed;
    const panes = Array.isArray(layout.panes)
      ? layout.panes
      : Array.isArray(layout)
      ? layout
      : [];
    const items = panes
      .map((p: any) => {
        if (typeof p === "string") return p.length > 0 ? { paneId: p } : null;
        const paneId = p?.pane_id ?? p?.id;
        if (typeof paneId !== "string" || paneId.length === 0) return null;
        const terminalId = typeof p?.terminal_id === "string" && p.terminal_id.length > 0 ? p.terminal_id : undefined;
        return terminalId ? { paneId, terminalId } : { paneId };
      })
      .filter((item: any): item is { paneId: string; terminalId?: string } => item !== null);
    return items.length > 0 ? items : null;
  }
  return null;
}

export async function readServerListing(client: HerdrClient): Promise<PaneListing | null> {
  try {
    if (!client.listPanes) return null;
    const res = await client.listPanes();
    if (!res.ok) return null;
    const panes = parseLivePanes(res.stdout);
    return panes ? { scope: "all", panes } : null;
  } catch {
    return null;
  }
}

export async function readBoundListing(client: HerdrClient, access: Pick<ServerAccess, "listingSource">): Promise<PaneListing | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = access.listingSource();
    const listing = await readServerListing(client);
    if (!listing) return null;
    if (sameListingSource(before, access.listingSource())) return { ...listing, source: before };
  }
  return null;
}

const REMOTE_LISTING_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_RECHECK_MS = 1_000;
const MAX_PROBE_RECHECK_MS = 30_000;

export function probeRecheckDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HERDR_JEV_PROBE_RECHECK_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_PROBE_RECHECK_MS;
  return Math.min(Number(raw), MAX_PROBE_RECHECK_MS);
}

export function createServerAccess(env: NodeJS.ProcessEnv = process.env, overrides: Partial<ServerAccess> = {}): ServerAccess {
  const listings = new Map<string, Promise<PaneListing | null>>();
  const observations = new Map<string, Promise<QuietObservation>>();
  const access: ServerAccess = {
    listingSource: () => {
      const resolved = resolveHerdrSocketPath(env);
      if (!resolved) return null;
      const socket = canonicalSocketPath(resolved);
      const found = readSocketInstance(socket);
      return found.kind === "present" && !found.weak ? { socket, instance: found.instance } : null;
    },
    listAt: (socket, fresh) => {
      let found = fresh ? undefined : listings.get(socket);
      if (!found) {
        const scoped: NodeJS.ProcessEnv = { ...env, HERDR_SOCKET_PATH: socket };
        delete scoped.HERDR_SESSION;
        found = readServerListing(createHerdrClient(createProcessCommandAdapter({ env: scoped, timeoutMs: REMOTE_LISTING_TIMEOUT_MS })));
        listings.set(socket, found);
      }
      return found;
    },
    probe: (socket) => probeSocket(socket),
    settle: () => new Promise((done) => setTimeout(done, probeRecheckDelayMs(env))),
    quiet: (socket) => {
      let found = observations.get(socket);
      if (!found) {
        found = observeQuiet(access, socket);
        observations.set(socket, found);
      }
      return found;
    },
    readInstance: readSocketInstance,
    canonical: (socket) => canonicalSocketPath(socket),
    ...overrides,
  };
  return access;
}

export async function buildAgentsView(
  callerPaneId?: string,
  deps?: AgentsViewDeps,
): Promise<AgentProjectGroup[]> {
  return (await buildAgentsViewDetailed(callerPaneId, deps)).groups;
}

export async function buildAgentsViewDetailed(
  callerPaneId?: string,
  deps?: AgentsViewDeps,
): Promise<AgentsView> {
  const git = deps?.git ?? deps?.gitRunner ?? defaultGitRunner;
  let workers: GridWorkerRecord[] = [];
  if (deps?.workers) {
    workers = [...deps.workers];
  } else if (callerPaneId) {
    workers = readGridWorkerRecords(callerPaneId, deps?.stateDir);
  } else if (process.env.HERDR_PANE_ID) {
    workers = readGridWorkerRecords(process.env.HERDR_PANE_ID, deps?.stateDir);
  } else {
    workers = readAllGridWorkerRecords(deps?.stateDir);
  }

  const herdr = deps?.client ?? deps?.herdrClient ?? (deps?.workers || deps?.stateDir ? undefined : createHerdrClient());
  const access = deps?.access ?? createServerAccess(process.env, deps?.client || deps?.herdrClient ? { listAt: async () => null } : {});
  let livePanes: LivePane[] | null = null;
  let liveScope: "all" | "tab" = "all";
  let liveSource: ListingSource | null = null;
  let liveSourceStable = true;
  const fallbackCaller = callerPaneId ?? process.env.HERDR_PANE_ID;
  if (herdr) {
    try {
      if (herdr.listPanes) {
        for (let attempt = 0; attempt < 2; attempt++) {
          const before = access.listingSource();
          const res = await herdr.listPanes();
          livePanes = res.ok ? parseLivePanes(res.stdout) : null;
          liveSourceStable = sameListingSource(before, access.listingSource());
          liveSource = before;
          if (liveSourceStable || !livePanes) break;
        }
      }
      if (!livePanes && herdr.paneLayout && fallbackCaller) {
        const res = await herdr.paneLayout(fallbackCaller);
        if (res.ok) {
          livePanes = parseLivePanes(res.stdout);
          liveScope = "tab";
        }
      }
    } catch {
    }
  }

  if (livePanes) {
    const live = new Set(livePanes.map((p) => p.paneId));
    const byTerminal = new Map<string, string>();
    for (const p of livePanes) {
      if (p.terminalId) byTerminal.set(p.terminalId, p.paneId);
    }
    const deadWorkers: GridWorkerRecord[] = [];
    const liveWorkers: GridWorkerRecord[] = [];
    const movedByCaller = new Map<string, Map<string, string>>();
    for (const w of workers) {
      const caller = w.callerPaneId ?? fallbackCaller;
      const verifiable = !!caller && live.has(caller) && !(liveScope === "tab" && w.layout === "tab");
      if (live.has(w.paneId)) {
        liveWorkers.push(w);
      } else if (w.terminalId && byTerminal.has(w.terminalId)) {
        const nextPaneId = byTerminal.get(w.terminalId)!;
        liveWorkers.push({ ...w, paneId: nextPaneId });
        if (caller && nextPaneId !== w.paneId) {
          let moves = movedByCaller.get(caller);
          if (!moves) {
            moves = new Map();
            movedByCaller.set(caller, moves);
          }
          moves.set(w.paneId, nextPaneId);
        }
      } else if (!verifiable) {
        liveWorkers.push(w);
      } else {
        deadWorkers.push(w);
      }
    }
    if (movedByCaller.size > 0) {
      for (const [caller, moves] of movedByCaller) {
        try {
          updateGridWorkers(
            caller,
            (records) => records.map((r) => (moves.has(r.paneId) ? { ...r, paneId: moves.get(r.paneId)! } : r)),
            deps?.stateDir,
          );
        } catch {
        }
      }
      workers = liveWorkers;
    }
    if (deadWorkers.length > 0) {
      workers = liveWorkers;
      try {
        const { kept } = settleDeadRecords(deadWorkers);
        pruneGridWorkers(deadWorkers.map((w) => w.paneId), deps?.stateDir, { kept });
      } catch {
      }
    }
  }

  const listing: PaneListing | null = livePanes && liveSourceStable ? { scope: liveScope, panes: livePanes, source: liveSource } : null;
  const now = deps?.now ?? Date.now();
  const fileAgeOf = (worker: GridWorkerRecord): number | null => {
    const owner = worker.callerPaneId ?? fallbackCaller;
    const modified = owner ? gridFileMtimeMs(owner, deps?.stateDir) : null;
    return modified === null ? null : now - modified;
  };
  const verdicts = new Map<GridWorkerRecord, RecordVerdict["kind"]>();
  for (const worker of workers) {
    verdicts.set(worker, (await classifyRecord(worker, listing, access, { fileAgeMs: worker.server ? null : fileAgeOf(worker) })).kind);
  }
  const provenDead = new Set(workers.filter((worker) => verdicts.get(worker) === "dead"));
  const staleLegacy = new Set(workers.filter((worker) => verdicts.get(worker) === "stale"));
  let hiddenDead = 0;
  let hiddenStale = 0;
  if (!deps?.showAll && (provenDead.size > 0 || staleLegacy.size > 0)) {
    hiddenDead = provenDead.size;
    hiddenStale = staleLegacy.size;
    workers = workers.filter((worker) => !provenDead.has(worker) && !staleLegacy.has(worker));
  }

  let overviewData: any[] = [];
  if (deps?.overviewData) {
    overviewData = [...deps.overviewData];
  } else if (deps?.readOverview) {
    try {
      overviewData = await deps.readOverview();
    } catch {
      overviewData = [];
    }
  } else {
    try {
      overviewData = await readOverview();
    } catch {
      overviewData = [];
    }
  }

  let runs: readonly RunHistoryEntry[] = [];
  if (deps?.runs) {
    runs = deps.runs;
  } else {
    try {
      runs = listRunHistory();
    } catch {
      runs = [];
    }
  }

  let harnessRuns: readonly HarnessWorkerRun[] = [];
  if (workers.some((worker) => worker.runId)) {
    if (deps?.harnessRuns !== undefined) harnessRuns = deps.harnessRuns ?? [];
    else harnessRuns = (await listHarnessRunsAsync({ limit: 100, kind: "all" }, { timeout: HARNESS_RUNS_TIMEOUT_MS })) ?? [];
  }

  const groupsMap = new Map<string, AgentRow[]>();
  const siblingCwds: Array<string | null> = overviewData.length > 0
    ? overviewData.map((a) => (typeof a?.cwd === "string" ? a.cwd : null))
    : workers.map((w) => (typeof w.cwd === "string" ? w.cwd : null));
  const stageAnchors = new Map<string, { project: string; row: AgentRow }>();
  const listedStages = new Set<string>();

  for (let i = 0; i < workers.length; i++) {
    const worker = workers[i];
    const slot = i + 1;
    const overviewAgent = overviewData.find(
      (a) =>
        a.pane === worker.paneId ||
        (worker.terminalId && (a.terminalId === worker.terminalId || a.terminal_id === worker.terminalId)) ||
        (worker.handle && a.handle === worker.handle),
    );

    const harnessRun = worker.runId ? harnessRuns.find((candidate) => candidate.id === worker.runId) : undefined;
    const pipeline = harnessRun?.kind === "pipeline" ? harnessRun : undefined;
    const stage = pipeline ? pipeline.stages?.find((candidate) => candidate.role === worker.role) : harnessRun?.stages?.[0];
    const workerCwd = (typeof pipeline?.cwd === "string" && pipeline.cwd) || worker.cwd || overviewAgent?.cwd || process.cwd();

    const topLevelRes = await execGit(git, ["rev-parse", "--show-toplevel"], workerCwd);
    let project = "unknown";
    if (topLevelRes.ok && topLevelRes.stdout.trim()) {
      project = basename(topLevelRes.stdout.trim());
    } else if (workerCwd) {
      project = basename(workerCwd);
    }

    const state = normalizeState(overviewAgent?.state);
    const loud = state === "blocked";
    const handle = worker.handle ?? overviewAgent?.handle ?? null;
    const client = overviewAgent?.agent ?? overviewAgent?.client ?? worker.client ?? null;
    const model = overviewAgent?.model ?? worker.model ?? null;

    let branch = worker.branch ?? overviewAgent?.branch ?? null;
    if (!branch) {
      const branchRes = await execGit(git, ["rev-parse", "--abbrev-ref", "HEAD"], workerCwd);
      if (branchRes.ok && branchRes.stdout.trim()) {
        branch = branchRes.stdout.trim();
      }
    }

    let commitsAhead: number | null = null;
    if (worker.forkSha) {
      const revListRes = await execGit(git, ["rev-list", "--count", `${worker.forkSha}..HEAD`], workerCwd);
      if (revListRes.ok) {
        const val = parseInt(revListRes.stdout.trim(), 10);
        commitsAhead = Number.isFinite(val) ? val : null;
      }
    }

    let uncommitted: number | null = null;
    const statusRes = await execGit(git, ["status", "--porcelain"], workerCwd);
    if (statusRes.ok) {
      uncommitted = statusRes.stdout
        .split("\n")
        .filter((l) => l.trim().length > 0).length;
    }

    let run: string | null = null;
    if (overviewAgent && typeof overviewAgent.run === "string") {
      run = overviewAgent.run.length > 0 ? overviewAgent.run : null;
    } else {
      const matched = matchRunForPane(runs, {
        pane: worker.paneId,
        handle,
        agent: client,
        cwd: workerCwd,
      }, { siblingCwds });
      if (matched) {
        const formatted = formatOverviewRun(matched, deps?.now);
        run = formatted.length > 0 ? formatted : null;
      }
    }

    const runState = stage?.state ?? (typeof harnessRun?.state === "string" ? harnessRun.state : undefined);
    const role = worker.role ?? stage?.role;
    const effort = typeof stage?.effort === "string" ? stage.effort : undefined;
    if (!run && runState) run = harnessRun?.kind === "pipeline" ? `${role ?? "stage"}${effort ? `/${effort}` : ""}: ${runState}` : `worker: ${runState}`;

    const row: AgentRow = {
      slot,
      state,
      loud,
      handle,
      client,
      model,
      branch,
      commitsAhead,
      uncommitted,
      run,
      paneId: worker.paneId,
      callerPaneId: worker.callerPaneId ?? callerPaneId,
      ...(worker.runId ? { runId: worker.runId } : {}),
      ...(worker.runId && runState ? { runState } : {}),
      ...(role ? { role } : {}),
      ...(effort ? { effort } : {}),
      ...(provenDead.has(worker) ? { dead: true as const } : {}),
      ...(staleLegacy.has(worker) ? { stale: true as const } : {}),
    };

    const groupRows = groupsMap.get(project) ?? [];
    groupRows.push(row);
    groupsMap.set(project, groupRows);
    if (worker.runId && pipeline) {
      if (!stageAnchors.has(worker.runId)) stageAnchors.set(worker.runId, { project, row });
      if (role) listedStages.add(`${worker.runId}:${role}`);
    }
  }

  let slot = workers.length;
  for (const [runId, anchor] of stageAnchors) {
    const pipeline = harnessRuns.find((candidate) => candidate.id === runId && candidate.kind === "pipeline");
    for (const stage of pipeline?.stages ?? []) {
      if (!stage.role || stage.pane || stage.state === "queued" || listedStages.has(`${runId}:${stage.role}`)) continue;
      const effort = typeof stage.effort === "string" ? stage.effort : undefined;
      const runState = stage.state ?? "unknown";
      const rows = groupsMap.get(anchor.project) ?? [];
      let after = rows.indexOf(anchor.row);
      while (rows[after + 1]?.runId === runId && !rows[after + 1]?.paneId) after += 1;
      rows.splice(after + 1, 0, {
        slot: ++slot,
        state: stageAgentState(runState),
        loud: runState === "blocked",
        handle: stage.agent ?? null,
        client: stage.client ?? null,
        model: stage.model ?? null,
        branch: anchor.row.branch,
        commitsAhead: anchor.row.commitsAhead,
        uncommitted: anchor.row.uncommitted,
        run: `${stage.role}${effort ? `/${effort}` : ""}: ${runState}`,
        ...(anchor.row.callerPaneId ? { callerPaneId: anchor.row.callerPaneId } : {}),
        runId,
        runState,
        role: stage.role,
        ...(effort ? { effort } : {}),
      });
      groupsMap.set(anchor.project, rows);
    }
  }

  const result: AgentProjectGroup[] = [];
  let shown = 0;
  for (const [project, rows] of groupsMap) {
    for (const row of rows) row.slot = ++shown;
    result.push({ project, rows });
  }

  return { groups: result, hiddenDead, hiddenStale };
}

export function formatAgentsTable(groups: AgentProjectGroup[]): string {
  const allRows = groups.flatMap((group) => group.rows);
  if (allRows.length === 0) {
    return "No tracked grid agents.";
  }
  const width = (minimum: number, values: string[]) => Math.max(minimum, ...values.map((value) => value.length + 2));
  const countsOf = (r: AgentProjectGroup["rows"][number]) => `${r.commitsAhead ?? "-"}/${r.uncommitted ?? "-"}`;
  const countsWidth = width(6, allRows.map(countsOf));
  const handleWidth = width(14, allRows.map((r) => r.handle ?? "-"));
  const clientWidth = width(13, allRows.map((r) => r.client ?? "-"));
  const modelWidth = width(13, allRows.map((r) => r.model ?? "-"));
  const branchWidth = width(18, allRows.map((r) => r.branch ?? "-"));
  const header = `  #  STATE    ${"C/U".padEnd(countsWidth)}${"HANDLE".padEnd(handleWidth)}${"CLIENT".padEnd(clientWidth)}${"MODEL".padEnd(modelWidth)}${"BRANCH".padEnd(branchWidth)}RUN`;
  const lines: string[] = [];
  for (const group of groups) {
    if (lines.length > 0) lines.push("");
    lines.push(group.project);
    lines.push(header);
    for (const r of group.rows) {
      const slotStr = String(r.slot).padEnd(3);
      const stateText = (r.dead ? "dead" : r.stale ? "stale" : r.state).padEnd(8);
      const stateStr = r.loud ? `\x1b[7m\x1b[31m${stateText}\x1b[0m` : stateText;
      const counts = countsOf(r).padEnd(countsWidth);
      const handle = (r.handle ?? "-").padEnd(handleWidth);
      const client = (r.client ?? "-").padEnd(clientWidth);
      const model = (r.model ?? "-").padEnd(modelWidth);
      const branch = (r.branch ?? "-").padEnd(branchWidth);
      const run = r.run ?? "";
      lines.push(`  ${slotStr}${stateStr} ${counts}${handle}${client}${model}${branch}${run}`.trimEnd());
    }
  }
  return lines.join("\n");
}

export type HerdrWorktreeRunner = (
  args: string[],
  cwd: string,
) => { status: number | null; stdout: string; stderr: string; error?: Error & { code?: string } };

const defaultHerdrWorktreeRunner: HerdrWorktreeRunner = (args, cwd) => {
  const herdrBin = process.env.HERDR_BIN_PATH || "herdr";
  const res = spawnSync(herdrBin, args, {
    cwd,
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error as (Error & { code?: string }) | undefined,
  };
};

function isPreMutationWorktreeFallback(res: {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error & { code?: string };
}): boolean {
  if (res.error?.code === "ETIMEDOUT") return false;
  if (res.error?.code === "ENOENT") return true;
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (/\btimed[ -]?out\b/i.test(combined)) return false;
  try {
    const parsed = JSON.parse(combined);
    const code = parsed?.error?.code;
    if (code === "unknown_command" || code === "unsupported" || code === "method_not_found") return true;
  } catch {
  }
  return /\b(?:unknown[ _-]command|unrecognized subcommand|unexpected argument|unsupported|not implemented|not supported)\b/i.test(
    combined,
  );
}

export async function setupWorktree(
  options: { worktree?: boolean | string; name?: string; gitRunner?: any; herdrRunner?: HerdrWorktreeRunner },
  finalCwd: string,
): Promise<{ worktreePath: string | null; worktreeBranch: string | null; error?: string }> {
  const runner: GitRunner = options.gitRunner || defaultGitRunner;
  const toplevelRes = await execGit(runner, ["rev-parse", "--show-toplevel"], finalCwd);
  if (!toplevelRes.ok) {
    return { worktreePath: null, worktreeBranch: null, error: `Error: Directory is not inside a git repository (${finalCwd})` };
  }
  const repoDir = toplevelRes.stdout.trim();
  const slug = (typeof options.worktree === "string" && options.worktree) ? options.worktree : (options.name || Math.random().toString(36).substring(2, 8));
  if (slug.startsWith("codex/")) {
    return { worktreePath: null, worktreeBranch: null, error: `Error: Worktree branch name cannot start with codex/` };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug) || slug.includes("..") || slug.endsWith(".lock") || slug.endsWith(".")) {
    return { worktreePath: null, worktreeBranch: null, error: `Error: Invalid worktree slug` };
  }
  const branchName = `wt/${slug}`;
  const targetDir = `${repoDir}-wt-${slug}`;
  if (dirname(targetDir) !== dirname(repoDir)) {
    return { worktreePath: null, worktreeBranch: null, error: `Error: targetDir must be a sibling of repoDir` };
  }
  const herdrRunner =
    options.herdrRunner ??
    (!options.gitRunner && process.env.HERDR_ENV === "1" && !isTestGuardActive() ? defaultHerdrWorktreeRunner : undefined);
  const targetCommonDirRes = await execGit(runner, ["rev-parse", "--path-format=absolute", "--git-common-dir"], targetDir);
  if (targetCommonDirRes.ok && targetCommonDirRes.stdout.trim() !== "") {
    const commonDirRes = await execGit(runner, ["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir);
    if (commonDirRes.ok && targetCommonDirRes.stdout.trim() === commonDirRes.stdout.trim()) {
      const targetBranchRes = await execGit(runner, ["rev-parse", "--abbrev-ref", "HEAD"], targetDir);
      if (targetBranchRes.ok && targetBranchRes.stdout.trim() === branchName) {
        if (herdrRunner) {
          herdrRunner(["worktree", "open", "--cwd", repoDir, "--path", targetDir, "--branch", branchName, "--no-focus"], repoDir);
        }
        return { worktreePath: targetDir, worktreeBranch: branchName };
      }
      return { worktreePath: null, worktreeBranch: null, error: `Error: Directory ${targetDir} is a worktree but not on branch ${branchName}` };
    } else {
      return { worktreePath: null, worktreeBranch: null, error: `Error: Directory ${targetDir} already exists but is not a worktree of ${repoDir}` };
    }
  } else {
    const branchRes = await execGit(runner, ["show-ref", "--verify", `refs/heads/${branchName}`], repoDir);
    if (branchRes.ok && branchRes.stdout.trim() !== "") {
      return { worktreePath: null, worktreeBranch: null, error: `Error: Branch ${branchName} already exists` };
    }
    if (herdrRunner) {
      const nativeCreate = herdrRunner(
        ["worktree", "create", "--cwd", repoDir, "--branch", branchName, "--path", targetDir, "--no-focus"],
        repoDir,
      );
      if (nativeCreate.status === 0 && !nativeCreate.error) {
        try {
          const parsed = JSON.parse(nativeCreate.stdout);
          const wt = parsed?.result?.worktree ?? parsed?.worktree;
          return {
            worktreePath: typeof wt?.path === "string" && wt.path ? wt.path : targetDir,
            worktreeBranch: typeof wt?.branch === "string" && wt.branch ? wt.branch : branchName,
          };
        } catch {
          return { worktreePath: targetDir, worktreeBranch: branchName };
        }
      }
      if (!isPreMutationWorktreeFallback(nativeCreate)) {
        const detail = nativeCreate.error?.message || nativeCreate.stderr.trim() || nativeCreate.stdout.trim() || `exit ${nativeCreate.status}`;
        return { worktreePath: null, worktreeBranch: null, error: `Error creating worktree via herdr: ${detail}` };
      }
    }
    const addRes = await execGit(runner, ["worktree", "add", "-b", branchName, targetDir, "HEAD"], repoDir);
    if (!addRes.ok) {
      return { worktreePath: null, worktreeBranch: null, error: `Error creating worktree: ${addRes.stderr}` };
    }
    return { worktreePath: targetDir, worktreeBranch: branchName };
  }
}
