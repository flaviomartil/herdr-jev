import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { killChildTree, SPAWN_DETACHED } from "../herdr/process-tree.js";
import { UNSUPPORTED_ERROR, errorCode, resultErrorCode, resolveHarnessBinary, resolveHarnessRoot } from "./binary.js";

export interface HarnessProbe<T> {
  ok: boolean;
  value?: T;
  error?: string;
  unsupported?: boolean;
}

export interface HarnessProcessScope {
  readonly groups: Map<number, ChildProcess>;
  stopped: boolean;
}

export function createHarnessProcessScope(): HarnessProcessScope {
  return { groups: new Map(), stopped: false };
}

export interface ProbeOptions {
  timeout?: number;
  acceptNonZeroJson?: boolean;
  env?: NodeJS.ProcessEnv;
  scope?: HarnessProcessScope;
  killGraceMs?: number;
}


function interpretProbe<T>(status: number | null, stdout: string, stderr: string, options: ProbeOptions): HarnessProbe<T> {
  let parsed: any;
  let parseable = false;
  try { parsed = JSON.parse(stdout); parseable = true; } catch {}
  const failed = status !== 0;
  if (failed && parseable && options.acceptNonZeroJson && parsed && typeof parsed === "object" && typeof parsed.status === "string") {
    return { ok: true, value: parsed as T };
  }
  const code = failed || !parseable ? errorCode(stdout, stderr) : resultErrorCode(parsed);
  if (code === undefined) return { ok: true, value: parsed as T };
  return { ok: false, error: code, unsupported: UNSUPPORTED_ERROR.test(code) };
}

function probeInvocation(args: string[]): string[] | null {
  const root = resolveHarnessRoot();
  const binary = resolveHarnessBinary();
  if (!binary || !root) return null;
  return [binary, ...args, "--root", root];
}

export function harnessProbe<T = any>(args: string[], options: ProbeOptions = {}): HarnessProbe<T> {
  const argv = probeInvocation(args);
  if (!argv) return { ok: false, error: "harness_unavailable", unsupported: true };
  const result = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: options.timeout ?? 10_000, maxBuffer: 4 * 1024 * 1024, env: options.env ?? process.env });
  if (result.error) return { ok: false, error: (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "harness_command_timeout" : "harness_command_failed" };
  return interpretProbe<T>(result.status, result.stdout ?? "", result.stderr ?? "", options);
}

const HARNESS_KILL_GRACE_MS = 5_000;
const STDOUT_LIMIT_BYTES = 4 * 1024 * 1024;
const STDERR_LIMIT_BYTES = 1024 * 1024;
const defaultScope = createHarnessProcessScope();

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  killChildTree(child, signal);
}

function tracked(scope: HarnessProcessScope, child: ChildProcess): boolean {
  return child.pid !== undefined && scope.groups.get(child.pid) === child;
}

export function interruptHarnessProcesses(scope: HarnessProcessScope = defaultScope): void {
  scope.stopped = true;
  for (const child of scope.groups.values()) signalGroup(child, "SIGTERM");
}

export async function terminateHarnessProcesses(scope: HarnessProcessScope = defaultScope, graceMs = HARNESS_KILL_GRACE_MS): Promise<void> {
  interruptHarnessProcesses(scope);
  const children = [...scope.groups.values()];
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && children.some((child) => tracked(scope, child))) await new Promise((done) => setTimeout(done, 25));
  for (const child of children) if (tracked(scope, child)) signalGroup(child, "SIGKILL");
}

const GUARD_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

export interface ProcessGuardOptions {
  graceMs?: number;
  cleanup?: (willExit: boolean) => void;
}

interface GuardEntry {
  scope: HarnessProcessScope;
  options: ProcessGuardOptions;
}

const guardEntries = new Set<GuardEntry>();
let guardRelease: (() => void) | undefined;
let defaultScopeGuard: (() => void) | undefined;
let deferredDefaultProbes: Array<() => void> | undefined;

function installGuard(): void {
  if (guardRelease) return;
  const onExit = () => {
    for (const entry of guardEntries) {
      for (const child of entry.scope.groups.values()) signalGroup(child, "SIGKILL");
      try { entry.options.cleanup?.(true); } catch {}
    }
  };
  let stopping = false;
  const handlers = GUARD_SIGNALS.map((signal) => {
    const handler = () => {
      const others = process.listenerCount(signal) > 1;
      if (stopping) return;
      stopping = true;
      const entries = [...guardEntries];
      if (!others && entries.some(entry => entry.scope === defaultScope)) deferredDefaultProbes = [];
      Promise.all(entries.map((entry) => terminateHarnessProcesses(entry.scope, entry.options.graceMs))).catch(() => {}).finally(() => {
        const willExit = !others && !process.listeners(signal).some(listener => listener !== handler);
        for (const entry of entries) {
          try { entry.options.cleanup?.(willExit); } catch {}
        }
        if (!others && !willExit) process.emit(signal, signal);
        stopping = false;
        if (!willExit) return;
        guardEntries.clear();
        defaultScopeGuard = undefined;
        releaseGuard();
        process.kill(process.pid, signal);
      });
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  process.on("exit", onExit);
  guardRelease = () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
    process.off("exit", onExit);
  };
}

function releaseGuard(): void {
  guardRelease?.();
  guardRelease = undefined;
}

export function registerProcessGuard(scope: HarnessProcessScope, options: ProcessGuardOptions = {}): () => void {
  const entry: GuardEntry = { scope, options };
  guardEntries.add(entry);
  installGuard();
  return () => {
    guardEntries.delete(entry);
    if (guardEntries.size === 0) releaseGuard();
  };
}

function guardDefaultScope(): void {
  if (defaultScopeGuard) return;
  defaultScopeGuard = registerProcessGuard(defaultScope, {
    cleanup: (willExit) => {
      if (willExit) return;
      defaultScope.stopped = false;
      const deferred = deferredDefaultProbes;
      deferredDefaultProbes = undefined;
      deferred?.forEach(resolve => resolve());
    },
  });
}

function releaseDefaultScopeGuard(): void {
  defaultScopeGuard?.();
  defaultScopeGuard = undefined;
}

export function harnessProbeAsync<T = any>(args: string[], options: ProbeOptions = {}): Promise<HarnessProbe<T>> {
  const argv = probeInvocation(args);
  if (!argv) return Promise.resolve({ ok: false, error: "harness_unavailable", unsupported: true });
  const scope = options.scope ?? defaultScope;
  if (scope.stopped) return Promise.resolve({ ok: false, error: "harness_interrupted" });
  const grace = options.killGraceMs ?? HARNESS_KILL_GRACE_MS;
  return new Promise((resolvePromise) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env: options.env ?? process.env, detached: SPAWN_DETACHED, windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let stopReason: string | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let backstop: ReturnType<typeof setTimeout> | undefined;
    const pid = child.pid;
    if (pid !== undefined) {
      scope.groups.set(pid, child);
      if (scope === defaultScope) guardDefaultScope();
    }
    const finish = (value: HarnessProbe<T>) => {
      if (settled) return;
      settled = true;
      if (pid !== undefined) {
        scope.groups.delete(pid);
        if (scope === defaultScope && scope.groups.size === 0) releaseDefaultScopeGuard();
      }
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(backstop);
      if (scope === defaultScope && deferredDefaultProbes) {
        deferredDefaultProbes.push(() => resolvePromise(value));
        return;
      }
      resolvePromise(value);
    };
    const stop = (reason: string) => {
      if (stopReason || settled) return;
      stopReason = reason;
      signalGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        signalGroup(child, "SIGKILL");
        backstop = setTimeout(() => finish({ ok: false, error: reason }), 1000);
      }, grace);
    };
    const timer = setTimeout(() => stop("harness_command_timeout"), options.timeout ?? 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stopReason) return;
      if (stdoutBytes + chunk.length > STDOUT_LIMIT_BYTES) { stop("harness_output_overflow"); return; }
      stdout.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => { if (stderrBytes < STDERR_LIMIT_BYTES) { stderr.push(chunk); stderrBytes += chunk.length; } });
    const stoppedError = () => stopReason ?? (scope.stopped ? "harness_interrupted" : undefined);
    child.on("error", () => finish({ ok: false, error: stoppedError() ?? "harness_command_failed" }));
    child.on("close", (code) => {
      const error = stoppedError();
      if (error) return finish({ ok: false, error });
      finish(interpretProbe<T>(code, Buffer.concat(stdout).toString("utf8"), Buffer.concat(stderr).toString("utf8"), options));
    });
  });
}
