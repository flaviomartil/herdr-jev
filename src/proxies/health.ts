import { connect } from "node:net";
import { isValidHealthPath, type Proxy } from "./registry.js";

export const PROBE_TIMEOUT_MS = 1000;

export type Probe = (proxy: Proxy) => Promise<boolean>;

function tcp(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export const probe: Probe = async (proxy) => {
  if (!(await tcp(proxy.port, PROBE_TIMEOUT_MS))) return false;
  if (!proxy.health) return true;
  if (!isValidHealthPath(proxy.health)) return false;
  try {
    const base = `http://127.0.0.1:${proxy.port}`;
    const url = new URL(proxy.health, base);
    if (url.origin !== base) return false;
    const res = await fetch(url.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return res.status < 500;
  } catch {
    return false;
  }
};
