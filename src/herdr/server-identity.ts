import { statSync } from "node:fs";
import { resolveHerdrSocketPath } from "./socket.js";

export interface HerdrServerIdentity {
  socket: string;
  instance: string;
}

export type SocketInstance =
  | { kind: "present"; instance: string }
  | { kind: "absent" }
  | { kind: "unknown" };

export type SocketInstanceReader = (socketPath: string) => SocketInstance;

export type ServerInstanceState = "same" | "replaced" | "gone" | "unknown";

export const readSocketInstance: SocketInstanceReader = (socketPath) => {
  try {
    const stats = statSync(socketPath, { bigint: true });
    if (stats.ino === 0n) return { kind: "unknown" };
    const born = stats.birthtimeNs > 0n ? stats.birthtimeNs : stats.ctimeNs;
    return { kind: "present", instance: `${stats.ino}:${born}` };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unknown" };
  }
};

export function currentServerIdentity(
  env: NodeJS.ProcessEnv = process.env,
  read: SocketInstanceReader = readSocketInstance,
): HerdrServerIdentity | null {
  const socket = resolveHerdrSocketPath(env);
  if (!socket) return null;
  const found = read(socket);
  return found.kind === "present" ? { socket, instance: found.instance } : null;
}

export function serverInstanceState(
  identity: HerdrServerIdentity,
  read: SocketInstanceReader = readSocketInstance,
): ServerInstanceState {
  const found = read(identity.socket);
  if (found.kind === "absent") return "gone";
  if (found.kind === "unknown") return "unknown";
  return found.instance === identity.instance ? "same" : "replaced";
}

export function parseServerIdentity(value: unknown): HerdrServerIdentity | null {
  if (!value || typeof value !== "object") return null;
  const { socket, instance } = value as Record<string, unknown>;
  return typeof socket === "string" && socket && typeof instance === "string" && instance ? { socket, instance } : null;
}

export function sameServerIdentity(left: HerdrServerIdentity | null | undefined, right: HerdrServerIdentity | null | undefined): boolean {
  return !!left && !!right && left.socket === right.socket && left.instance === right.instance;
}
