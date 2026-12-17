import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { resolveStateDir } from "../../../herdr/state-dir.js";

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 120_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function localRoot(): string {
  return join(resolveStateDir(), "local-harness");
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function ensureDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

export function writeRecord(path: string, body: unknown): void {
  ensureDirectory(join(path, ".."));
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const text = JSON.stringify({ digest: sha256(canonicalJson(body)), body });
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

export function readRecord<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  let parsed: any;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("local_state_invalid"); }
  if (!parsed || typeof parsed !== "object" || typeof parsed.digest !== "string" || parsed.body === undefined
    || sha256(canonicalJson(parsed.body)) !== parsed.digest) throw new Error("local_state_invalid");
  return parsed.body as T;
}

function holderGone(path: string): boolean {
  try {
    const pid = Number(readFileSync(path, "utf8").split(":")[0]);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  } catch {
    return false;
  }
}

function lockExpired(path: string): boolean {
  try { return Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS; } catch { return false; }
}

export function withLock<T>(name: string, action: () => T): T {
  const directory = join(localRoot(), "locks");
  ensureDirectory(directory);
  const path = join(directory, `${name}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try { writeSync(fd, `${process.pid}:${Date.now()}`); } finally { closeSync(fd); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (holderGone(path) || lockExpired(path)) {
        try { unlinkSync(path); } catch {}
        continue;
      }
      if (Date.now() > deadline) throw new Error("local_state_locked");
      Atomics.wait(sleeper, 0, 0, 10);
    }
  }
  try {
    return action();
  } finally {
    try { unlinkSync(path); } catch {}
  }
}

export function runPath(id: string): string {
  return join(localRoot(), "runs", `${id}.json`);
}

let lastCreatedAt = 0;

export function nextCreatedAt(): string {
  lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
  return new Date(lastCreatedAt).toISOString();
}

export function localRunIds(): string[] {
  try {
    return readdirSync(join(localRoot(), "runs")).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
  } catch {
    return [];
  }
}

export function hasLocalRun(id: string): boolean {
  return existsSync(runPath(id));
}

export function reviewKey(identity: { client: string; session: string; cwd: string }): string {
  return sha256(canonicalJson([identity.client, identity.session, resolve(identity.cwd)]));
}

export function reviewDirectory(identity: { client: string; session: string; cwd: string }): string {
  return join(localRoot(), "reviews", reviewKey(identity));
}

export function hasLocalReview(identity: { client: string; session: string; cwd: string }): boolean {
  return existsSync(join(reviewDirectory(identity), "state.json"));
}

export function modPath(id: string): string {
  return join(localRoot(), "mods", `${id}.json`);
}
