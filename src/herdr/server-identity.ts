import { realpathSync, statSync } from "node:fs";
import net from "node:net";
import { isAllowedTestSocketPath, resolveHerdrSocketPath } from "./socket.js";
import { isTestGuardActive } from "./state-dir.js";

export interface HerdrServerIdentity {
  socket: string;
  instance: string;
  weak?: true;
}

export type SocketInstance =
  | { kind: "present"; instance: string; weak: boolean }
  | { kind: "absent" }
  | { kind: "unknown" };

export type SocketInstanceReader = (socketPath: string) => SocketInstance;

export type ServerInstanceState = "same" | "replaced" | "gone" | "unknown";

export const readSocketInstance: SocketInstanceReader = (socketPath) => {
  try {
    const stats = statSync(socketPath, { bigint: true });
    if (stats.ino === 0n) return { kind: "unknown" };
    const weak = !(stats.birthtimeNs > 0n);
    return { kind: "present", instance: `${stats.ino}:${weak ? stats.ctimeNs : stats.birthtimeNs}`, weak };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unknown" };
  }
};

export function canonicalSocketPath(socketPath: string, real: (path: string) => string = realpathSync): string {
  try {
    return real(socketPath);
  } catch {
    return socketPath;
  }
}

export function currentServerIdentity(
  env: NodeJS.ProcessEnv = process.env,
  read: SocketInstanceReader = readSocketInstance,
  real: (path: string) => string = realpathSync,
): HerdrServerIdentity | null {
  const resolved = resolveHerdrSocketPath(env);
  if (!resolved) return null;
  let socket: string;
  try {
    socket = real(resolved);
  } catch {
    return null;
  }
  const found = read(socket);
  if (found.kind !== "present") return null;
  return { socket, instance: found.instance, ...(found.weak ? { weak: true as const } : {}) };
}

export function serverInstanceState(
  identity: HerdrServerIdentity,
  read: SocketInstanceReader = readSocketInstance,
): ServerInstanceState {
  const found = read(identity.socket);
  if (found.kind === "absent") return "gone";
  if (found.kind === "unknown" || found.weak || identity.weak) return "unknown";
  return found.instance === identity.instance ? "same" : "replaced";
}

export function parseServerIdentity(value: unknown): HerdrServerIdentity | null {
  if (!value || typeof value !== "object") return null;
  const { socket, instance, weak } = value as Record<string, unknown>;
  if (typeof socket !== "string" || !socket || typeof instance !== "string" || !instance) return null;
  return { socket, instance, ...(weak === true ? { weak: true as const } : {}) };
}

export function sameServerIdentity(left: HerdrServerIdentity | null | undefined, right: HerdrServerIdentity | null | undefined): boolean {
  return !!left && !!right && left.socket === right.socket && left.instance === right.instance;
}

export type SocketProbeResult = "listening" | "nothing_listening" | "unknown";

export function probeSocket(socketPath: string, timeoutMs = 2_000): Promise<SocketProbeResult> {
  if (isTestGuardActive() && !isAllowedTestSocketPath(socketPath)) return Promise.resolve("unknown");
  return new Promise((resolve) => {
    const connection = net.createConnection(socketPath);
    const finish = (result: SocketProbeResult) => {
      clearTimeout(timer);
      connection.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish("unknown"), timeoutMs);
    connection.once("connect", () => finish("listening"));
    connection.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "nothing_listening" : "unknown"));
  });
}
