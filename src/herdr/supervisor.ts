import { createHash } from "node:crypto";
import { spawn, type SpawnOptions } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHerdrClient, createProcessCommandAdapter, readHerdrObservedState, type HerdrClient, type RunCommand } from "./client.js";
import { buildParentNotice, shouldEscalateToHuman, type HumanAlertOutcome } from "./child-notice.js";
import { summarizeChildStop, summarizeStall, summarySignature, type ChildStopState, type ChildSummary } from "./child-summary.js";
import type { DecideMode } from "./decide-mode.js";
import { HerdrWakeWatcher } from "./event-watcher.js";
import { acquireFileLock, type FileLockHandle } from "./file-lock.js";
import { readAllGridWorkerRecords } from "./launcher.js";
import { handleNotifyCommand } from "./notify.js";
import { converseWithPeer } from "./peer.js";
import { stableTextForHash } from "./pane-text.js";
import { resolveHerdrSocketPath } from "./socket.js";
import { isTestGuardActive, resolveStateDir } from "./state-dir.js";

export const DEFAULT_STALL_MINUTES = 20;
export const DEFAULT_TICK_MS = 60_000;
export const DEFAULT_STALL_CHECK_MS = 120_000;
export const MIN_TICK_SECONDS = 5;
const READ_LINES = 80;
const MAX_DELIVERY_ATTEMPTS = 12;
const ATTENTION_TTL_MS = 3_600_000;
const ATTENTION_REFRESH_MS = ATTENTION_TTL_MS / 2;
const GLOBAL_WAKE_KEY = "__global__";
const AGENT_HANDLE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const NOT_FOUND = /agent_not_found|pane_not_found|\bnot[ _]found\b/i;

export interface SupervisedChild {
  paneId: string;
  parentPaneId: string;
  handle: string;
  decide: DecideMode;
  objective: string;
  cwd: string | null;
}

export function listSupervisedChildren(stateDir?: string): SupervisedChild[] {
  const children: SupervisedChild[] = [];
  for (const record of readAllGridWorkerRecords(stateDir)) {
    if (!record.decide || !record.callerPaneId || record.callerPaneId === record.paneId) continue;
    children.push({
      paneId: record.paneId,
      parentPaneId: record.callerPaneId,
      handle: record.handle || record.paneId,
      decide: record.decide,
      objective: record.objective ?? "",
      cwd: record.cwd ?? null,
    });
  }
  return children;
}

export interface PendingNotice {
  signature: string;
  state: ChildStopState;
  text: string;
  since: number;
  attempts: number;
  humanNotified: boolean;
}

export interface ChildWatchState {
  nativeState?: string;
  handledState?: string;
  sawWorking?: boolean;
  lastSignature?: string;
  outputHash?: string;
  outputChangedAt?: number;
  stallNotified?: boolean;
  attention?: string;
  attentionState?: ChildStopState | "working";
  attentionReason?: string;
  attentionAt?: number;
  pending?: PendingNotice;
}

export interface WatchStore {
  get(paneId: string): ChildWatchState | undefined;
  set(paneId: string, value: ChildWatchState): void;
  delete(paneId: string): void;
  keys(): string[];
}

export function createMemoryWatchStore(): WatchStore {
  const map = new Map<string, ChildWatchState>();
  return {
    get: (paneId) => map.get(paneId),
    set: (paneId, value) => { map.set(paneId, value); },
    delete: (paneId) => { map.delete(paneId); },
    keys: () => [...map.keys()],
  };
}

export function createFileWatchStore(path: string): WatchStore {
  const map = new Map<string, ChildWatchState>();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [paneId, value] of Object.entries(parsed)) {
        if (value && typeof value === "object") map.set(paneId, value as ChildWatchState);
      }
    }
  } catch {
  }
  const persist = () => {
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(map)), { mode: 0o600 });
      renameSync(temporary, path);
    } catch {
      rmSync(temporary, { force: true });
    }
  };
  return {
    get: (paneId) => map.get(paneId),
    set: (paneId, value) => { map.set(paneId, value); persist(); },
    delete: (paneId) => { if (map.delete(paneId)) persist(); },
    keys: () => [...map.keys()],
  };
}

export type DeliveryResult =
  | { status: "delivered" }
  | { status: "busy"; detail?: string }
  | { status: "uncertain"; detail?: string }
  | { status: "failed"; detail?: string };

export type ParentDelivery = (parentPaneId: string, text: string) => Promise<DeliveryResult>;
export type HumanEscalation = (child: SupervisedChild, summary: ChildSummary, nativeState: string) => Promise<HumanAlertOutcome>;

const BUSY_PARENT = /Peer is (?:working|blocked|unknown)|draft_hold|Resolve repository trust|Resolve the selection menu/;
const UNCERTAIN_SUBMISSION = /Message acknowledgement uncertain/;

export function createParentDelivery(herdr: HerdrClient): ParentDelivery {
  return async (parentPaneId, text) => {
    try {
      await converseWithPeer({ target: parentPaneId, text, wait: false, timeoutMs: 30_000 }, herdr);
      return { status: "delivered" };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (BUSY_PARENT.test(detail)) return { status: "busy", detail };
      if (UNCERTAIN_SUBMISSION.test(detail)) return { status: "uncertain", detail };
      return { status: "failed", detail };
    }
  };
}

export function createHumanEscalation(run: RunCommand): HumanEscalation {
  return async (child, summary, nativeState) => {
    const reason = summary.state === "approval" ? "approval" : summary.state === "error" ? "error" : "question";
    const result = await handleNotifyCommand({
      pane: child.paneId,
      project: child.cwd ? basename(child.cwd) : "child",
      attention: "now",
      reason,
      ...(AGENT_HANDLE.test(child.handle) ? { agent: child.handle } : {}),
      task: summary.text ?? summary.reason,
      jevState: "blocked",
      reasonConfidence: 1,
      nativeStatus: nativeState,
    }, run);
    if (result.sent) return "alerted";
    return result.skippedReason === "cooldown" ? "cooldown" : "failed";
  };
}

export interface SupervisorDeps {
  run: RunCommand;
  listChildren: () => SupervisedChild[];
  store: WatchStore;
  deliver: ParentDelivery;
  escalate: HumanEscalation;
  now?: () => number;
  stallMs?: number;
  stallCheckMs?: number;
  herdrBin?: string;
  log?: (message: string) => void;
}

const SETTLED_STATES = new Set(["blocked", "done", "idle", "unknown"]);

export class ChildSupervisor {
  private readonly run: RunCommand;
  private readonly store: WatchStore;
  private readonly herdr: string;
  private readonly stallMs: number;
  private readonly stallCheckMs: number;
  private lastStallCheckAt = Number.NEGATIVE_INFINITY;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: SupervisorDeps) {
    this.run = deps.run;
    this.store = deps.store;
    this.herdr = deps.herdrBin ?? process.env.HERDR_BIN_PATH ?? "herdr";
    this.stallMs = deps.stallMs ?? DEFAULT_STALL_MINUTES * 60_000;
    this.stallCheckMs = deps.stallCheckMs ?? DEFAULT_STALL_CHECK_MS;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(message: string): void {
    this.deps.log?.(message);
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  handleWake(keys: readonly string[]): Promise<void> {
    return this.serialize(() => this.wake(keys));
  }

  private async wake(keys: readonly string[]): Promise<void> {
    const everything = keys.includes(GLOBAL_WAKE_KEY);
    for (const child of this.deps.listChildren()) {
      try {
        const childWoke = everything || keys.includes(child.paneId);
        if (childWoke) {
          const state = await this.readState(child.paneId);
          if (state === "gone") {
            this.forget(child);
            continue;
          }
          if (state) await this.checkChild(child, state, false);
        }
        if (childWoke || keys.includes(child.parentPaneId)) await this.flushPending(child);
      } catch (error) {
        this.log(`wake ${child.paneId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  checkAll(states: ReadonlyMap<string, string>): Promise<void> {
    return this.serialize(async () => {
      for (const child of this.deps.listChildren()) {
        const state = states.get(child.paneId);
        if (!state) continue;
        try {
          await this.checkChild(child, state, true);
          await this.flushPending(child);
        } catch (error) {
          this.log(`resync ${child.paneId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    });
  }

  tick(): Promise<void> {
    return this.serialize(() => this.sweep());
  }

  private async sweep(): Promise<void> {
    const children = this.deps.listChildren();
    if (children.length === 0 && this.store.keys().length === 0) return;
    const states = await this.listStates();
    if (!states) return;
    this.dropUnlisted(children, states);
    if (children.length === 0) return;
    const stallDue = this.now() - this.lastStallCheckAt >= this.stallCheckMs;
    if (stallDue) this.lastStallCheckAt = this.now();
    for (const child of children) {
      const state = states.get(child.paneId);
      if (!state) continue;
      try {
        await this.checkChild(child, state, true);
        if (state === "working" && stallDue) await this.checkStall(child);
        await this.flushPending(child);
        await this.refreshAttention(child);
      } catch (error) {
        this.log(`tick ${child.paneId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private dropUnlisted(children: readonly SupervisedChild[], states: ReadonlyMap<string, string>): void {
    const listed = new Set(children.map((child) => child.paneId));
    for (const paneId of this.store.keys()) {
      if (!listed.has(paneId) && !states.has(paneId)) this.store.delete(paneId);
    }
  }

  private async listStates(): Promise<Map<string, string> | null> {
    const res = await this.run([this.herdr, "agent", "list"]);
    if (!res.ok) return null;
    try {
      const parsed = JSON.parse(res.stdout);
      const agents = parsed?.result?.agents ?? parsed?.agents;
      if (!Array.isArray(agents)) return null;
      const states = new Map<string, string>();
      for (const agent of agents) {
        if (typeof agent?.pane_id === "string" && typeof agent?.agent_status === "string") states.set(agent.pane_id, agent.agent_status);
      }
      return states;
    } catch {
      return null;
    }
  }

  private async readState(paneId: string): Promise<string | "gone" | null> {
    const res = await this.run([this.herdr, "agent", "get", paneId]);
    if (!res.ok) return NOT_FOUND.test(`${res.stdout}\n${res.stderr}`) ? "gone" : null;
    return readHerdrObservedState(res);
  }

  private forget(child: SupervisedChild): void {
    this.store.delete(child.paneId);
    this.log(`forget ${child.paneId}: pane no longer available`);
  }

  private async readText(paneId: string, source: "visible" | "recent"): Promise<string | null> {
    const res = await this.run([this.herdr, "agent", "read", paneId, "--source", source, "--lines", String(READ_LINES)]);
    return res.ok ? res.stdout : null;
  }

  private async detectionRule(paneId: string): Promise<string | null> {
    try {
      const res = await this.run([this.herdr, "agent", "explain", paneId, "--json"]);
      if (!res.ok) return null;
      const id = JSON.parse(res.stdout)?.matched_rule?.id;
      return typeof id === "string" ? id : null;
    } catch {
      return null;
    }
  }

  private async checkChild(child: SupervisedChild, state: string, fromTick: boolean): Promise<void> {
    const rec: ChildWatchState = { ...(this.store.get(child.paneId) ?? {}) };
    if (state === "working") {
      const stalled = rec.stallNotified === true || rec.pending?.state === "stalled";
      rec.sawWorking = true;
      rec.nativeState = "working";
      rec.handledState = undefined;
      rec.lastSignature = undefined;
      if (rec.pending && rec.pending.state !== "stalled") rec.pending = undefined;
      this.store.set(child.paneId, rec);
      if (!stalled) await this.setAttention(child, "working", "");
      return;
    }
    if (!SETTLED_STATES.has(state)) return;
    if (state !== "blocked" && fromTick && rec.handledState === state) return;

    const text = await this.readText(child.paneId, state === "blocked" ? "visible" : "recent");
    if (text === null) return;
    const rule = state === "blocked" ? await this.detectionRule(child.paneId) : null;
    const summary = summarizeChildStop({ text, nativeState: state, detectionRule: rule });
    rec.nativeState = state;
    rec.stallNotified = false;
    rec.outputHash = undefined;
    rec.outputChangedAt = undefined;
    const ignorable = !summary
      || (state === "idle" && !rec.sawWorking)
      || (state === "unknown" && summary.state !== "error" && summary.state !== "approval");
    if (ignorable || !summary) {
      rec.handledState = state;
      this.store.set(child.paneId, rec);
      return;
    }
    const signature = summarySignature(summary);
    rec.handledState = state;
    if (rec.lastSignature === signature) {
      this.store.set(child.paneId, rec);
      return;
    }
    rec.lastSignature = signature;
    await this.queueNotice(child, rec, summary, state, signature);
  }

  private async checkStall(child: SupervisedChild): Promise<void> {
    const rec: ChildWatchState = { ...(this.store.get(child.paneId) ?? {}) };
    const text = await this.readText(child.paneId, "recent");
    if (text === null) return;
    const hash = createHash("sha256").update(stableTextForHash(text)).digest("hex").slice(0, 24);
    const now = this.now();
    if (rec.outputHash !== hash || rec.outputChangedAt === undefined) {
      rec.outputHash = hash;
      rec.outputChangedAt = now;
      rec.stallNotified = false;
      if (rec.pending?.state === "stalled") rec.pending = undefined;
      this.store.set(child.paneId, rec);
      if (rec.attention?.startsWith("stalled")) await this.setAttention(child, "working", "");
      return;
    }
    const idleMs = now - rec.outputChangedAt;
    if (rec.stallNotified || idleMs < this.stallMs) return;
    rec.stallNotified = true;
    const summary = summarizeStall(text, Math.max(1, Math.round(idleMs / 60_000)));
    await this.queueNotice(child, rec, summary, "working", `stall:${rec.outputChangedAt}`);
  }

  private async queueNotice(
    child: SupervisedChild,
    rec: ChildWatchState,
    summary: ChildSummary,
    nativeState: string,
    signature: string,
  ): Promise<void> {
    const humanAlert = shouldEscalateToHuman(child.decide, summary.state)
      ? await this.escalateToHuman(child, summary, nativeState)
      : undefined;
    const text = buildParentNotice({
      decide: child.decide,
      childName: child.handle,
      childPane: child.paneId,
      objective: child.objective,
      summary,
      nativeState,
      ...(humanAlert ? { humanAlert } : {}),
    });
    rec.pending = { signature, state: summary.state, text, since: this.now(), attempts: 0, humanNotified: humanAlert === "alerted" };
    this.store.set(child.paneId, rec);
    await this.setAttention(child, summary.state, summary.reason);
    await this.flushPending(child);
  }

  private async escalateToHuman(child: SupervisedChild, summary: ChildSummary, nativeState: string): Promise<HumanAlertOutcome> {
    try {
      const outcome = await this.deps.escalate(child, summary, nativeState);
      return outcome === "alerted" || outcome === "cooldown" ? outcome : "failed";
    } catch (error) {
      this.log(`escalate ${child.paneId}: ${error instanceof Error ? error.message : String(error)}`);
      return "failed";
    }
  }

  private async flushPending(child: SupervisedChild): Promise<void> {
    const rec = this.store.get(child.paneId);
    const pending = rec?.pending;
    if (!rec || !pending) return;
    const result = await this.deps.deliver(child.parentPaneId, pending.text);
    const latest = { ...(this.store.get(child.paneId) ?? rec) };
    if (latest.pending?.signature !== pending.signature) return;
    if (result.status === "busy") return;
    if (result.status === "delivered" || result.status === "uncertain") {
      latest.pending = undefined;
      this.log(`${result.status} ${pending.state} notice for ${child.paneId} to ${child.parentPaneId}`);
    } else {
      const attempts = pending.attempts + 1;
      latest.pending = attempts >= MAX_DELIVERY_ATTEMPTS ? undefined : { ...pending, attempts };
      this.log(`failed ${pending.state} notice for ${child.paneId} (attempt ${attempts}): ${result.detail ?? "unknown"}`);
    }
    this.store.set(child.paneId, latest);
  }

  private async setAttention(child: SupervisedChild, state: ChildStopState | "working", reason: string): Promise<void> {
    const attention = attentionToken(child.decide, state);
    const marker = `${attention}:${reason}`;
    const before = this.store.get(child.paneId);
    const now = this.now();
    if (before?.attention === marker && before.attentionAt !== undefined && now - before.attentionAt < ATTENTION_REFRESH_MS) return;
    const clean = reason.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 100);
    const res = await this.run([
      this.herdr, "pane", "report-metadata", child.paneId, "--source", "herdr-jev", "--ttl-ms", String(ATTENTION_TTL_MS),
      "--token", `jev_attention=${attention}`, "--token", `jev_attention_reason=${clean}`, "--token", `jev_decide=${child.decide}`,
    ]);
    if (res.ok) {
      this.store.set(child.paneId, { ...(this.store.get(child.paneId) ?? {}), attention: marker, attentionState: state, attentionReason: reason, attentionAt: now });
    }
  }

  private async refreshAttention(child: SupervisedChild): Promise<void> {
    const rec = this.store.get(child.paneId);
    if (!rec?.attention || rec.attentionState === undefined) return;
    await this.setAttention(child, rec.attentionState, rec.attentionReason ?? "");
  }
}

export function attentionToken(decide: DecideMode, state: ChildStopState | "working"): string {
  if (state === "working" || state === "done" || state === "stalled") return state;
  return decide === "permission" ? "needs-you" : "needs-parent";
}

export function supervisorLockPath(env: NodeJS.ProcessEnv = process.env): string {
  const scope = resolveHerdrSocketPath(env) ?? "default";
  const hash = createHash("sha256").update(scope).digest("hex").slice(0, 16);
  return join(resolveStateDir(env), `supervise-${hash}.lock`);
}

export function resolveStallMinutes(value: string | number | undefined, env: NodeJS.ProcessEnv = process.env): number {
  const candidate = Number(value ?? env.HERDR_JEV_STALL_MINUTES ?? DEFAULT_STALL_MINUTES);
  return Number.isFinite(candidate) && candidate > 0 ? candidate : DEFAULT_STALL_MINUTES;
}

export function parseTickSeconds(value: string | number | undefined): number {
  if (value === undefined) return DEFAULT_TICK_MS;
  const text = String(value).trim();
  const seconds = text === "" ? Number.NaN : Number(text);
  if (!Number.isFinite(seconds) || seconds < MIN_TICK_SECONDS) throw new Error(`Invalid --tick-seconds: a number of at least ${MIN_TICK_SECONDS} is required`);
  return Math.round(seconds * 1000);
}

export interface SupervisorRunOptions {
  debounceMs?: number;
  tickMs?: number;
  stallMinutes?: number;
  once?: boolean;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export async function runSupervisor(options: SupervisorRunOptions = {}): Promise<{ status: string; tracked: string[]; children: number }> {
  const tickMs = options.tickMs === undefined ? DEFAULT_TICK_MS : parseTickSeconds(options.tickMs / 1000);
  const env = options.env ?? process.env;
  const log = options.log ?? (() => undefined);
  let lock: FileLockHandle;
  try {
    lock = await acquireFileLock(supervisorLockPath(env), { timeoutMs: 0 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ETIMEDOUT" || code === "EEXIST") return { status: "already_running", tracked: [], children: 0 };
    throw error;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const run = createProcessCommandAdapter({ env });
    const herdr = createHerdrClient(run);
    const hash = createHash("sha256").update(resolveHerdrSocketPath(env) ?? "default").digest("hex").slice(0, 16);
    const store = createFileWatchStore(join(resolveStateDir(env), "supervise", `state-${hash}.json`));
    const supervisor = new ChildSupervisor({
      run,
      store,
      listChildren: () => listSupervisedChildren(),
      deliver: createParentDelivery(herdr),
      escalate: createHumanEscalation(run),
      stallMs: resolveStallMinutes(options.stallMinutes, env) * 60_000,
      log,
    });

    let resolveStop: ((status: string) => void) | null = null;
    const stopPromise = new Promise<string>((resolve) => { resolveStop = resolve; });
    const watcher = new HerdrWakeWatcher({
      env,
      debounceMs: options.debounceMs ?? 1000,
      onResync: async (snapshot) => {
        const root = (snapshot as Record<string, any> | null)?.snapshot ?? snapshot;
        const agents = Array.isArray((root as any)?.agents) ? (root as any).agents : [];
        const states = new Map<string, string>();
        for (const agent of agents) {
          if (typeof agent?.pane_id === "string" && typeof agent?.agent_status === "string") states.set(agent.pane_id, agent.agent_status);
        }
        await supervisor.checkAll(states);
      },
      onWake: (keys) => supervisor.handleWake(keys),
      onError: (error) => log(`watcher: ${error.message}`),
      onTerminalStop: (reason) => resolveStop?.(reason || "stopped"),
    });

    const started = await watcher.start();
    if (!started.started) return { status: started.reason || "unavailable", tracked: watcher.getTrackedPaneIds(), children: listSupervisedChildren().length };
    if (options.once) {
      await supervisor.tick();
      const tracked = watcher.getTrackedPaneIds();
      watcher.stop();
      return { status: "synced", tracked, children: listSupervisedChildren().length };
    }

    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      timer = setTimeout(() => {
        supervisor.tick().catch((error) => log(`tick: ${error instanceof Error ? error.message : String(error)}`)).finally(schedule);
      }, tickMs);
    };
    schedule();

    const finish = () => {
      stopped = true;
      watcher.stop();
      resolveStop?.("stopped");
    };
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);
    try {
      const status = await stopPromise;
      return { status, tracked: watcher.getTrackedPaneIds(), children: listSupervisedChildren().length };
    } finally {
      stopped = true;
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
    }
  } finally {
    if (timer) clearTimeout(timer);
    lock.release();
  }
}

export type SupervisorLaunch = "started" | "already_running" | "disabled" | "failed";

export interface EnsureSupervisorDeps {
  spawnProcess?: (command: string, args: string[], options: SpawnOptions) => { unref(): void };
  entry?: string;
}

function supervisionDisabled(env: NodeJS.ProcessEnv): boolean {
  return ["0", "false", "off", "no"].includes((env.HERDR_JEV_SUPERVISE ?? "").trim().toLowerCase());
}

export async function ensureSupervisorRunning(env: NodeJS.ProcessEnv = process.env, deps: EnsureSupervisorDeps = {}): Promise<SupervisorLaunch> {
  if (supervisionDisabled(env)) return "disabled";
  if (isTestGuardActive(env) && !deps.spawnProcess) return "disabled";
  try {
    const lockPath = supervisorLockPath(env);
    try {
      (await acquireFileLock(lockPath, { timeoutMs: 0 })).release();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ETIMEDOUT" || code === "EEXIST") return "already_running";
      throw error;
    }
    const entry = deps.entry ?? fileURLToPath(new URL("../../bin/herdr-jev.js", import.meta.url));
    const logPath = join(resolveStateDir(env), "supervise.log");
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
    const logFd = openSync(logPath, "a", 0o600);
    try {
      const launch = deps.spawnProcess ?? ((command, args, options) => spawn(command, args, options));
      launch(process.execPath, [entry, "supervise"], { detached: true, stdio: ["ignore", logFd, logFd], env }).unref();
    } finally {
      closeSync(logFd);
    }
    return "started";
  } catch {
    return "failed";
  }
}
