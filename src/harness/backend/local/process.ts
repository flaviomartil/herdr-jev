import { spawn, type ChildProcess } from "node:child_process";
import { isTestSafeBinary } from "../../../herdr/client.js";
import { SPAWN_DETACHED } from "../../../herdr/process-tree.js";
import { isTestGuardActive } from "../../../herdr/state-dir.js";
import type { HarnessProcessScope } from "../../process-scope.js";

const KILL_GRACE_MS = 2_000;
const DRAIN_MS = 2_000;
const OUTPUT_LIMIT_BYTES = 32 * 1024 * 1024;

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  interrupted: boolean;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try { process.kill(SPAWN_DETACHED ? -child.pid : child.pid, signal); } catch { try { child.kill(signal); } catch {} }
}

function assertExecutable(program: string, env: NodeJS.ProcessEnv): void {
  if (!isTestGuardActive()) return;
  const path = program.includes("/") ? program : Bun.which(program, { PATH: env.PATH ?? "" });
  if (!path || !isTestSafeBinary(path)) throw new Error("test_guard_blocked_command");
}

export function runGroupedCommand(argv: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; input?: string; timeoutMs: number; scope?: HarnessProcessScope }): Promise<CommandResult> {
  return new Promise((resolvePromise, reject) => {
    let child: ChildProcess;
    try {
      assertExecutable(argv[0]!, options.env ?? process.env);
      child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env: options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"], detached: SPAWN_DETACHED });
    } catch (error) {
      reject(error);
      return;
    }
    const scope = options.scope;
    if (scope && child.pid !== undefined) scope.groups.set(child.pid, child);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let truncated = false;
    let finished = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      signalGroup(child, "SIGTERM");
      killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs);
    const collect = (chunks: Buffer[], chunk: Buffer, used: number): number => {
      if (truncated) return used;
      if (used + chunk.length > OUTPUT_LIMIT_BYTES) {
        truncated = true;
        stop();
        return used;
      }
      chunks.push(chunk);
      return used + chunk.length;
    };
    child.stdout?.on("data", (chunk: Buffer) => { outBytes = collect(out, chunk, outBytes); });
    child.stderr?.on("data", (chunk: Buffer) => { errBytes = collect(err, chunk, errBytes); });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.input ?? "");
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (scope && child.pid !== undefined && scope.groups.get(child.pid) === child) scope.groups.delete(child.pid);
      signalGroup(child, "SIGKILL");
      resolvePromise({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut, truncated, interrupted: scope?.stopped === true });
    };
    child.on("error", () => finish(null));
    child.on("exit", (code) => {
      clearTimeout(timer);
      setTimeout(() => finish(code), DRAIN_MS).unref?.();
    });
    child.on("close", (code) => finish(code));
  });
}
