import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type LockReason = "quota" | "overload" | "auth" | "model_gone" | "proxy_down";

export interface Lockout {
  until?: number;
  reason: LockReason;
  at: number;
}

export interface Breaker {
  fails: number;
  openUntil: number;
  cooldownMs: number;
  closedAt?: number;
}

export interface HealthData {
  lockouts: Record<string, Lockout>;
  breakers: Record<string, Breaker>;
}

export interface HealthOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  pidAlive?: (pid: number) => boolean;
  lockWaitMs?: number;
}

const LOCK_TTL_MS = 10_000;
const LOCK_WAIT_MS = 3000;
const NO_UNTIL_TTL_MS = 86_400_000;
const BREAKER_THRESHOLD = 3;
const BREAKER_BASE_MS = 5000;
const BREAKER_MAX_MS = 120_000;
const GC_AGE_MS = 86_400_000;
// A lockout end comes from worker output (retry-after, "resets in ..."), which is untrusted text.
// Weekly quotas reset within 7 days, so a later end is treated as a parsing or injection artifact.
export const MAX_LOCKOUT_MS = 7 * 86_400_000;

/** Cap a lockout end parsed from worker output. Lockouts set by hand (`health lock --until`) are not capped. */
export function capParsedLockoutEnd(until: number, now: number): number {
  return Math.min(until, now + MAX_LOCKOUT_MS);
}

const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh)$/;

export const DEFAULT_ACCOUNT = "default";
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function accountCli(cli: string, account?: string): string {
  return account && account !== DEFAULT_ACCOUNT ? `${cli}@${account}` : cli;
}

export function normalizeLockModel(model: string): string {
  return model.replace(EFFORT_SUFFIX, "") || model;
}

export function healthDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.HERDR_JEV_HEALTH_DIR?.trim();
  if (override) return override;
  const state = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(state, "herdr-jev");
}

export const healthFile = (env: NodeJS.ProcessEnv = process.env): string => join(healthDir(env), "health.json");
export const routeLogFile = (env: NodeJS.ProcessEnv = process.env): string => join(healthDir(env), "route-log.jsonl");

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class Health {
  private readonly env: NodeJS.ProcessEnv;
  private readonly clock: () => number;
  private readonly alive: (pid: number) => boolean;
  private readonly lockWaitMs: number;

  constructor(opts: HealthOptions = {}) {
    this.env = opts.env ?? process.env;
    this.clock = opts.now ?? Date.now;
    this.alive = opts.pidAlive ?? defaultPidAlive;
    this.lockWaitMs = opts.lockWaitMs ?? LOCK_WAIT_MS;
  }

  get file(): string {
    return healthFile(this.env);
  }

  private lockFile(): string {
    return `${this.file}.lock`;
  }

  private parseLock(raw: string): { pid?: number; nonce?: string; expires?: number } | null {
    try {
      const held = JSON.parse(raw) as { pid?: number; nonce?: string; expires?: number };
      if (!held || typeof held !== "object") return null;
      return held;
    } catch {
      return null;
    }
  }

  private isHeldStale(held: { pid?: number; expires?: number }): boolean {
    if (typeof held.expires === "number" && held.expires < this.clock()) return true;
    return typeof held.pid === "number" && !this.alive(held.pid);
  }

  private locked<T>(fn: () => T): T {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = this.lockFile();
    const deadline = Date.now() + this.lockWaitMs;
    const myNonce = randomBytes(8).toString("hex");
    let myIno = -1;
    for (;;) {
      try {
        const fd = openSync(lock, "wx", 0o600);
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, nonce: myNonce, expires: this.clock() + LOCK_TTL_MS }), 0, "utf8");
          myIno = fstatSync(fd).ino;
        } catch (err) {
          try { unlinkSync(lock); } catch { void 0; }
          throw err;
        } finally {
          closeSync(fd);
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        let st: ReturnType<typeof statSync>;
        let raw: string;
        try {
          st = statSync(lock);
          raw = readFileSync(lock, "utf8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          if (Date.now() > deadline) throw new Error("health lock timeout");
          pause(15);
          continue;
        }
        const held = this.parseLock(raw);
        const stale = held === null ? Date.now() - st.mtimeMs >= 2000 : this.isHeldStale(held);
        if (stale) {
          try {
            const curStat = statSync(lock);
            const curRaw = readFileSync(lock, "utf8");
            const curHeld = this.parseLock(curRaw);
            const sameIdentity = curStat.ino === st.ino && (held === null ? curHeld === null : curHeld?.nonce === held.nonce && curHeld?.pid === held.pid && curHeld?.expires === held.expires);
            if (sameIdentity) {
              unlinkSync(lock);
              continue;
            }
          } catch {
            continue;
          }
        }
        if (Date.now() > deadline) throw new Error("health lock timeout");
        pause(15);
      }
    }
    try {
      return fn();
    } finally {
      try {
        const curStat = statSync(lock);
        const curHeld = this.parseLock(readFileSync(lock, "utf8"));
        if (curStat.ino === myIno && curHeld?.nonce === myNonce) {
          unlinkSync(lock);
        }
      } catch {
        void 0;
      }
    }
  }

  read(): HealthData {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<HealthData>;
      return { lockouts: parsed.lockouts ?? {}, breakers: parsed.breakers ?? {} };
    } catch {
      return { lockouts: {}, breakers: {} };
    }
  }

  private write(data: HealthData): void {
    const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  private mutate(fn: (data: HealthData) => void): void {
    this.locked(() => {
      const data = this.read();
      fn(data);
      this.write(data);
    });
  }

  lockoutFor(cli: string, model: string, account?: string): Lockout | undefined {
    cli = accountCli(cli, account);
    const data = this.read();
    const now = this.clock();
    const plain = normalizeLockModel(model);
    for (const key of new Set([`${cli}/${model}`, `${cli}/${plain}`, `${cli}/*`])) {
      const found = data.lockouts[key];
      if (!found) continue;
      const end = found.until ?? found.at + NO_UNTIL_TTL_MS;
      if (end > now) return { ...found, until: end };
    }
    return undefined;
  }

  breakerUntil(cli: string, account?: string): number {
    cli = accountCli(cli, account);
    const open = this.read().breakers[cli]?.openUntil ?? 0;
    return open > this.clock() ? open : 0;
  }

  lock(key: string, reason: LockReason, until?: number): void {
    this.mutate((data) => {
      data.lockouts[key] = { reason, at: this.clock(), ...(until ? { until } : {}) };
    });
  }

  clearLockout(key: string): void {
    this.mutate((data) => {
      delete data.lockouts[key];
    });
  }

  failure(cli: string, account?: string): Breaker {
    cli = accountCli(cli, account);
    let result!: Breaker;
    this.mutate((data) => {
      const now = this.clock();
      const prior = data.breakers[cli] ?? { fails: 0, openUntil: 0, cooldownMs: 0 };
      const fails = prior.fails + 1;
      let cooldownMs = prior.cooldownMs;
      let openUntil = prior.openUntil;
      if (fails >= BREAKER_THRESHOLD) {
        cooldownMs = prior.cooldownMs === 0 ? BREAKER_BASE_MS : Math.min(prior.cooldownMs * 2, BREAKER_MAX_MS);
        openUntil = now + cooldownMs;
      }
      result = { fails, openUntil, cooldownMs };
      data.breakers[cli] = result;
    });
    return result;
  }

  success(cli: string, account?: string): void {
    cli = accountCli(cli, account);
    this.mutate((data) => {
      if (data.breakers[cli]) {
        data.breakers[cli] = { fails: 0, openUntil: 0, cooldownMs: 0, closedAt: this.clock() };
      }
    });
  }

  gc(): void {
    this.mutate((data) => {
      const now = this.clock();
      for (const [key, value] of Object.entries(data.lockouts)) {
        if ((value.until ?? value.at + NO_UNTIL_TTL_MS) <= now) delete data.lockouts[key];
      }
      for (const [key, value] of Object.entries(data.breakers)) {
        if (value.fails === 0 && value.closedAt !== undefined && now - value.closedAt > GC_AGE_MS) delete data.breakers[key];
      }
    });
  }

  routeLog(entry: Record<string, unknown>): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      appendFileSync(routeLogFile(this.env), `${JSON.stringify({ t: this.clock(), ...entry })}\n`, { mode: 0o600 });
    } catch {
      void 0;
    }
  }

  exists(): boolean {
    return existsSync(this.file);
  }
}
