import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { healthFile, type HealthData } from "../failover/health.js";
import { readBoundedHead } from "../herdr/bounded-read.js";
import { defaultIsPidAlive } from "../herdr/file-lock.js";
import { redactSecrets } from "../herdr/pane-text.js";
import { isTestGuardActive, legacyStateDir, resolveStateDir } from "../herdr/state-dir.js";
import { readBoundedEvents } from "../panes/event-reader.js";
import { exitOutcome, resolveEffectiveStatusEvent, summarize } from "../panes/events.js";

const RECENT_RUN_LIMIT = 100;

export const PRIMARY_HARNESSES = ["claude", "codex", "agy", "opencode", "pi"] as const;

export interface HudHarnessSummary {
  harness: string;
  active: number;
  running: number;
  blocked?: number;
  retry?: number;
  recoverable: number;
  reconcileRequired: number;
  completed: number;
  total: number;
}

export interface HudRunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface HudRunEntry {
  runId: string;
  harness: string;
  model: string | null;
  state: string;
  cwd: string | null;
  startedAt: number | null;
  endedAt: number | null;
  lastEventAt: number | null;
  lastActivity: string | null;
  toolCount: number;
  usage?: HudRunUsage;
  usagePartial?: boolean;
}

export interface HudSessionEntry {
  sessionKey: string;
  harness: string;
  rawClient: string;
  state: string;
  updatedAt: string;
  createdAt: string;
  recoveryAttempts: number;
}

export interface HudEvidenceEntry {
  runId: string;
  harness: string;
  kind: "test" | "lint" | "build" | "run";
  status: "pass" | "fail";
  exitCode: number | null;
  command: string | null;
  summary: string;
  cwd: string | null;
  timestamp: number;
}

export interface HudLockoutEntry {
  key: string;
  reason: string;
  at: number;
  until: number;
  remainingMs: number;
}

export interface HudBreakerEntry {
  cli: string;
  fails: number;
  openUntil: number;
  remainingMs: number;
  state: "open" | "closed";
  cooldownMs: number;
}

export interface HudState {
  generatedAt: string;
  agents: {
    harnesses: HudHarnessSummary[];
    runs: HudRunEntry[];
    sessions: HudSessionEntry[];
  };
  evidence: HudEvidenceEntry[];
  health: {
    lockouts: HudLockoutEntry[];
    breakers: HudBreakerEntry[];
    activeLockouts: number;
    openBreakers: number;
  };
}

export interface LoadHudStateOptions {
  stateDir?: string;
  healthPath?: string;
  sessionsDbPath?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

const NO_UNTIL_TTL_MS = 86_400_000;

export function normalizeHarnessName(raw: string | null | undefined): string {
  const lower = (raw ?? "").trim().toLowerCase();
  if (!lower) return "unknown";
  if (lower === "antigravity" || lower === "agy") return "agy";
  return lower;
}

function resolveHudStateDir(options: LoadHudStateOptions, env: NodeJS.ProcessEnv): string | null {
  if (options.stateDir) return options.stateDir;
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

function resolveSessionsDbPath(options: LoadHudStateOptions, env: NodeJS.ProcessEnv): string {
  if (options.sessionsDbPath) return options.sessionsDbPath;
  const explicit = env.HERDR_JEV_SESSIONS_DB?.trim();
  if (explicit) return explicit;
  const home = env.HOME?.trim() || homedir();
  return join(home, ".local", "state", "ai-harness", "control-plane", "sessions.sqlite3");
}

function inferHarnessFromRunId(runId: string, events: Array<{ type: string; [key: string]: unknown }>): string {
  for (const ev of events) {
    if (typeof ev.cli === "string" && ev.cli.trim()) return normalizeHarnessName(ev.cli);
    if (typeof ev.agent === "string" && ev.agent.trim()) return normalizeHarnessName(ev.agent);
  }
  if (runId.startsWith("opencode-")) return "opencode";
  if (runId.startsWith("claude-")) return "claude";
  if (runId.startsWith("codex-")) return "codex";
  if (runId.startsWith("agy-") || runId.startsWith("antigravity-")) return "agy";
  if (runId.startsWith("pi-")) return "pi";
  return "unknown";
}

function recordedProcessesAllDead(start: { [key: string]: unknown } | undefined): boolean {
  const pids = [start?.wrapperPid, start?.pid].filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0);
  return pids.length > 0 && pids.every((pid) => defaultIsPidAlive(pid) === "esrch");
}

function readRunsAndEvidence(stateDir: string | null): {
  runs: HudRunEntry[];
  evidence: HudEvidenceEntry[];
} {
  if (!stateDir) return { runs: [], evidence: [] };
  const runsRoot = join(stateDir, "runs");
  if (!existsSync(runsRoot)) return { runs: [], evidence: [] };

  const runs: HudRunEntry[] = [];
  const evidence: HudEvidenceEntry[] = [];

  let entries: string[];
  try {
    const recent: Array<{ name: string; mtimeMs: number }> = [];
    for (const dirent of readdirSync(runsRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      try {
        recent.push({ name: dirent.name, mtimeMs: statSync(join(runsRoot, dirent.name, "events.jsonl")).mtimeMs });
      } catch {
        continue;
      }
    }
    entries = recent
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, RECENT_RUN_LIMIT)
      .map((d) => d.name);
  } catch {
    return { runs: [], evidence: [] };
  }

  for (const runId of entries) {
    const evPath = join(runsRoot, runId, "events.jsonl");
    const read = readBoundedEvents(evPath);
    if (!read || (read.events.length === 0 && read.headEvents.length === 0)) continue;

    const { events, headEvents, tailEvents } = read;
    const allMeta = headEvents.length > 0 ? [...headEvents, ...tailEvents] : tailEvents;

    const sum = summarize(runId, events);
    const newestFirst = [...events].reverse();
    const startEv = newestFirst.find((e) => e.type === "start");
    if (sum.state === "running" && recordedProcessesAllDead(startEv)) continue;
    const lastExit = newestFirst.find((e) => e.type === "exit");
    const harness = inferHarnessFromRunId(runId, startEv ? [startEv, ...allMeta] : allMeta);
    const lastEv = tailEvents[tailEvents.length - 1] ?? headEvents[headEvents.length - 1];
    const effectiveStatus = resolveEffectiveStatusEvent(events);
    const lastStatus = effectiveStatus?.event;
    const statusValue = effectiveStatus?.status ?? null;
    let effectiveState: string = sum.state;
    if (effectiveState === "running" && statusValue) {
      if (statusValue === "idle") effectiveState = "idle";
      else if (statusValue === "error") effectiveState = "failed";
      else if (statusValue === "blocked") effectiveState = "blocked";
      else if (statusValue === "retry") effectiveState = "retry";
    }

    const toolEvents = tailEvents.filter((e) => e.type === "tool");
    const lastTool = toolEvents[toolEvents.length - 1];
    const lastOut = [...tailEvents].reverse().find((e) => e.type === "out");
    let lastActivity: string | null = null;
    if ((effectiveState === "blocked" || effectiveState === "retry") && lastStatus) {
      const detail = typeof lastStatus.reason === "string" && lastStatus.reason.trim()
        ? lastStatus.reason.trim()
        : typeof lastStatus.message === "string" && lastStatus.message.trim()
          ? lastStatus.message.trim()
          : "";
      lastActivity = redactSecrets(detail ? `${effectiveState}: ${detail}` : effectiveState).slice(0, 100);
    } else if (lastTool && typeof lastTool.tool === "string") {
      const toolDetail = typeof lastTool.summary === "string" && lastTool.summary.trim()
        ? lastTool.summary.trim()
        : typeof lastTool.command === "string" && lastTool.command.trim()
          ? lastTool.command.trim()
          : "";
      lastActivity = redactSecrets(`${lastTool.tool}${toolDetail ? `: ${toolDetail}` : ""}`).slice(0, 100);
    } else if (lastOut && typeof lastOut.line === "string") {
      lastActivity = redactSecrets(lastOut.line).slice(0, 100);
    }

    const headModelEv = !sum.model && headEvents.length > 0
      ? [...headEvents].reverse().find((e) => typeof e.model === "string" && e.model.trim())
      : undefined;
    const model = sum.model ?? (typeof headModelEv?.model === "string" ? headModelEv.model.trim() : null);
    const cwd = typeof startEv?.cwd === "string" && startEv.cwd.trim() ? startEv.cwd.trim() : null;

    const usage: HudRunUsage | undefined = sum.usage
      ? {
          inputTokens: sum.usage.inputTokens,
          outputTokens: sum.usage.outputTokens,
          cacheReadTokens: sum.usage.cacheReadTokens,
          costUsd: sum.usage.costUsd ?? 0,
        }
      : undefined;

    runs.push({
      runId,
      harness,
      model,
      state: effectiveState,
      cwd,
      startedAt: sum.startedAt,
      endedAt: sum.endedAt,
      lastEventAt: typeof lastEv?.t === "number" ? lastEv.t : null,
      lastActivity,
      toolCount: sum.toolCount,
      ...(usage ? { usage, ...(read.truncated ? { usagePartial: true } : {}) } : {}),
    });

    for (const ev of tailEvents) {
      if (ev.type === "receipt" || ev.type === "verification") {
        const rawKind = typeof ev.kind === "string" ? ev.kind.toLowerCase() : "test";
        const kind = rawKind === "lint" || rawKind === "build" || rawKind === "test" ? rawKind : "test";
        const exitCode = typeof ev.exitCode === "number" ? ev.exitCode : null;
        const status = ev.status === "pass" || ev.status === "fail"
          ? ev.status
          : typeof ev.ok === "boolean"
            ? (ev.ok ? "pass" : "fail")
            : (exitCode === 0 ? "pass" : "fail");
        const command = typeof ev.command === "string" ? redactSecrets(ev.command).slice(0, 200) : null;
        const summaryText = typeof ev.summary === "string"
          ? redactSecrets(ev.summary).slice(0, 240)
          : (typeof ev.output === "string" ? redactSecrets(ev.output).slice(0, 240) : "");
        evidence.push({
          runId,
          harness,
          kind,
          status,
          exitCode,
          command,
          summary: summaryText || (command ?? `${kind} ${status}`),
          cwd: typeof ev.cwd === "string" ? ev.cwd : cwd,
          timestamp: typeof ev.t === "number" ? ev.t : 0,
        });
      } else if (ev.type === "exit") {
        const exitCode = typeof ev.code === "number" ? ev.code : null;
        const outcome = ev === lastExit ? sum.state : exitOutcome(ev);
        const tail = typeof ev.tail === "string" ? redactSecrets(ev.tail).slice(0, 240) : "";
        evidence.push({
          runId,
          harness,
          kind: "run",
          status: outcome === "done" ? "pass" : "fail",
          exitCode,
          command: null,
          summary: tail || `${runId}: ${outcome}`,
          cwd,
          timestamp: typeof ev.t === "number" ? ev.t : 0,
        });
      }
    }
  }

  runs.sort((a, b) => (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0));
  evidence.sort((a, b) => b.timestamp - a.timestamp);
  return { runs: runs.slice(0, 50), evidence: evidence.slice(0, 60) };
}

interface SessionAggregateRow {
  client: string;
  state: string;
  count: number;
}

interface SessionDetailRow {
  session_key: string;
  client: string;
  state: string;
  recovery_attempts: number;
  created_at: string;
  updated_at: string;
}

function readSessionsDb(dbPath: string): {
  counts: Map<string, Record<string, number>>;
  sessions: HudSessionEntry[];
} {
  const counts = new Map<string, Record<string, number>>();
  const sessions: HudSessionEntry[] = [];
  if (!dbPath || !existsSync(dbPath)) return { counts, sessions };

  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, create: false });
    const aggRows = db.query(
      "SELECT client, state, COUNT(*) AS count FROM sessions GROUP BY client, state",
    ).all() as SessionAggregateRow[];

    for (const row of aggRows) {
      const harness = normalizeHarnessName(row.client);
      const bucket = counts.get(harness) ?? {};
      bucket[row.state] = (bucket[row.state] ?? 0) + Number(row.count ?? 0);
      counts.set(harness, bucket);
    }

    const recentRows = db.query(
      "SELECT session_key, client, state, recovery_attempts, created_at, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 30",
    ).all() as SessionDetailRow[];

    for (const row of recentRows) {
      sessions.push({
        sessionKey: row.session_key,
        harness: normalizeHarnessName(row.client),
        rawClient: row.client,
        state: row.state,
        updatedAt: row.updated_at,
        createdAt: row.created_at,
        recoveryAttempts: Number(row.recovery_attempts ?? 0),
      });
    }
  } catch {
    return { counts: new Map(), sessions: [] };
  } finally {
    try {
      db?.close();
    } catch {
      void 0;
    }
  }
  return { counts, sessions };
}

function readHealthSnapshot(
  options: LoadHudStateOptions,
  stateDir: string | null,
  env: NodeJS.ProcessEnv,
  now: number,
): HudState["health"] {
  const candidates = [
    ...(options.healthPath ? [options.healthPath] : []),
    ...(env.HERDR_JEV_HEALTH_DIR?.trim() ? [join(env.HERDR_JEV_HEALTH_DIR.trim(), "health.json")] : []),
    ...(stateDir ? [join(stateDir, "health.json")] : []),
    ...(!isTestGuardActive(env) ? [healthFile(env)] : []),
  ];
  const file = candidates.find((p) => existsSync(p));
  if (!file) {
    return { lockouts: [], breakers: [], activeLockouts: 0, openBreakers: 0 };
  }
  try {
    const raw = readBoundedHead(file, 64 * 1024);
    if (!raw) return { lockouts: [], breakers: [], activeLockouts: 0, openBreakers: 0 };
    const parsed = JSON.parse(raw) as Partial<HealthData>;
    const lockouts: HudLockoutEntry[] = [];
    for (const [key, lockout] of Object.entries(parsed.lockouts ?? {})) {
      if (!lockout || typeof lockout !== "object") continue;
      const until = lockout.until ?? (lockout.at + NO_UNTIL_TTL_MS);
      if (until > now) {
        lockouts.push({
          key,
          reason: String(lockout.reason ?? "unknown"),
          at: Number(lockout.at ?? 0),
          until,
          remainingMs: until - now,
        });
      }
    }
    lockouts.sort((a, b) => a.until - b.until);

    const breakers: HudBreakerEntry[] = [];
    for (const [cli, breaker] of Object.entries(parsed.breakers ?? {})) {
      if (!breaker || typeof breaker !== "object") continue;
      const openUntil = Number(breaker.openUntil ?? 0);
      const isOpen = openUntil > now;
      breakers.push({
        cli: normalizeHarnessName(cli),
        fails: Number(breaker.fails ?? 0),
        openUntil,
        remainingMs: isOpen ? openUntil - now : 0,
        state: isOpen ? "open" : "closed",
        cooldownMs: Number(breaker.cooldownMs ?? 0),
      });
    }
    breakers.sort((a, b) => Number(b.state === "open") - Number(a.state === "open") || b.fails - a.fails);

    return {
      lockouts,
      breakers,
      activeLockouts: lockouts.length,
      openBreakers: breakers.filter((b) => b.state === "open").length,
    };
  } catch {
    return { lockouts: [], breakers: [], activeLockouts: 0, openBreakers: 0 };
  }
}

export function loadHudState(options: LoadHudStateOptions = {}): HudState {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const stateDir = resolveHudStateDir(options, env);
  const dbPath = resolveSessionsDbPath(options, env);

  const { runs, evidence } = readRunsAndEvidence(stateDir);
  const dbData = readSessionsDb(dbPath);
  const health = readHealthSnapshot(options, stateDir, env, now);

  const harnessSet = new Set<string>(PRIMARY_HARNESSES);
  for (const h of dbData.counts.keys()) {
    if (h && h !== "unknown") harnessSet.add(h);
  }
  for (const r of runs) {
    if (r.harness && r.harness !== "unknown") harnessSet.add(r.harness);
  }

  const harnesses: HudHarnessSummary[] = [];
  for (const harness of harnessSet) {
    const dbCounts = dbData.counts.get(harness) ?? {};
    const hRuns = runs.filter((r) => r.harness === harness);
    const running = hRuns.filter((r) => r.state === "running").length;
    const blocked = hRuns.filter((r) => r.state === "blocked").length;
    const retry = hRuns.filter((r) => r.state === "retry").length;
    const localDone = hRuns.filter((r) => r.state === "done").length;
    const activeDb = dbCounts.active ?? 0;
    const recoverable = dbCounts.recoverable ?? 0;
    const reconcileRequired = dbCounts.reconcile_required ?? 0;
    const completed = (dbCounts.completed ?? 0) + localDone;
    const total = activeDb + recoverable + reconcileRequired + completed + running + blocked + retry;
    harnesses.push({
      harness,
      active: activeDb + running + blocked + retry,
      running,
      blocked,
      retry,
      recoverable,
      reconcileRequired,
      completed,
      total,
    });
  }

  return {
    generatedAt: new Date(now).toISOString(),
    agents: {
      harnesses,
      runs,
      sessions: dbData.sessions,
    },
    evidence,
    health,
  };
}
