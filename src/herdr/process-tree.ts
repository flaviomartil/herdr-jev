import { spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { join } from "node:path";

/**
 * `detached` for children whose tree we may kill. POSIX needs it so the child leads its own
 * process group. Windows has no groups (taskkill /T walks the tree instead), and there a
 * detached child gets no console, which loses the output of MSYS programs.
 */
export const SPAWN_DETACHED = process.platform !== "win32";

export interface TreeKillDeps {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  taskkill?: (pid: number) => boolean;
}

export interface ChildKillDeps {
  platform?: NodeJS.Platform;
  killTree?: (pid: number, signal: NodeJS.Signals) => boolean;
}

/** Force-kill a Windows process and all of its descendants. */
export function taskkillTree(pid: number): boolean {
  const exe = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  const result = spawnSync(exe, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
  return result.status === 0;
}

/**
 * Signal a whole process tree. POSIX signals the process group led by `pid` (the child must
 * have been spawned detached). Windows has no process groups or signals, so the PID tree is
 * force-killed with taskkill whatever the signal.
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals, deps: TreeKillDeps = {}): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if ((deps.platform ?? process.platform) === "win32") return (deps.taskkill ?? taskkillTree)(pid);
  try {
    (deps.kill ?? process.kill)(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Signal the tree of a child we spawned, falling back to the direct child. On Windows a PID
 * is free for reuse once the child has exited, so an exited child is never signalled there.
 */
export function killChildTree(child: ChildProcess, signal: NodeJS.Signals, deps: ChildKillDeps = {}): boolean {
  const pid = child.pid;
  if (pid === undefined) return false;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32" && (child.exitCode !== null || child.signalCode !== null)) return false;
  const killTree = deps.killTree ?? ((p: number, s: NodeJS.Signals) => killProcessTree(p, s, { platform }));
  if (killTree(pid, signal)) return true;
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
}
