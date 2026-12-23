import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withFileLock } from "../herdr/file-lock.js";
import { resolveStateDir } from "../herdr/state-dir.js";

export const ROUTE_CACHE_VERSION = 1;
export const ROUTE_CACHE_MAX_ENTRIES = 256;
export const ROUTE_CACHE_TTL_MS = 3_600_000;
const ROUTE_CACHE_LOCK_TIMEOUT_MS = 150;
const ROUTE_CACHE_FILE = "route-cache.json";

export type StoredAnswers = Record<string, Record<string, unknown>>;

interface StoredEntry {
  k: string;
  at: number;
  a: StoredAnswers;
}

export interface RouteDiskCacheOptions {
  dir: string;
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

const KEPT_FIELDS = ["type", "choice", "score", "noul", "confidence"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compactAnswers(answers: unknown): StoredAnswers | null {
  if (!isPlainObject(answers)) return null;
  const out: StoredAnswers = {};
  for (const [id, answer] of Object.entries(answers)) {
    if (!isPlainObject(answer)) return null;
    const kept: Record<string, unknown> = {};
    for (const field of KEPT_FIELDS) {
      const value = answer[field];
      if (typeof value === "string" || typeof value === "number") kept[field] = value;
    }
    const distribution = answer.probabilities;
    if (isPlainObject(distribution)) {
      const probabilities: Record<string, number> = {};
      for (const [key, value] of Object.entries(distribution)) {
        if (typeof value === "number") probabilities[key] = value;
      }
      kept.probabilities = probabilities;
    }
    out[id] = kept;
  }
  return out;
}

function parseEntries(raw: string): StoredEntry[] {
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; entries?: unknown };
    if (!isPlainObject(parsed) || parsed.v !== ROUTE_CACHE_VERSION || !Array.isArray(parsed.entries)) return [];
    return parsed.entries.filter(
      (entry): entry is StoredEntry =>
        isPlainObject(entry) && typeof entry.k === "string" && typeof entry.at === "number" && Number.isFinite(entry.at) && isPlainObject(entry.a),
    );
  } catch {
    return [];
  }
}

export class RouteDiskCache {
  private readonly file: string;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: RouteDiskCacheOptions) {
    this.file = join(options.dir, ROUTE_CACHE_FILE);
    this.maxEntries = Math.max(1, options.maxEntries ?? ROUTE_CACHE_MAX_ENTRIES);
    this.ttlMs = options.ttlMs ?? ROUTE_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private live(entry: StoredEntry, now: number): boolean {
    const age = now - entry.at;
    return age >= 0 && age < this.ttlMs;
  }

  private load(): StoredEntry[] {
    try {
      return parseEntries(readFileSync(this.file, "utf8"));
    } catch {
      return [];
    }
  }

  get(key: string): StoredAnswers | null {
    const now = this.now();
    for (const entry of this.load()) {
      if (entry.k === key && this.live(entry, now)) return entry.a;
    }
    return null;
  }

  async set(key: string, answers: unknown): Promise<boolean> {
    const compact = compactAnswers(answers);
    if (!compact) return false;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      return await withFileLock(
        `${this.file}.lock`,
        () => {
          const now = this.now();
          const kept = this.load().filter((entry) => entry.k !== key && this.live(entry, now));
          kept.push({ k: key, at: now, a: compact });
          const entries = kept.slice(-this.maxEntries);
          const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
          try {
            writeFileSync(tmp, JSON.stringify({ v: ROUTE_CACHE_VERSION, entries }), { mode: 0o600 });
            renameSync(tmp, this.file);
          } catch (error) {
            try {
              unlinkSync(tmp);
            } catch {
              void 0;
            }
            throw error;
          }
          return true;
        },
        { timeoutMs: ROUTE_CACHE_LOCK_TIMEOUT_MS },
      );
    } catch {
      return false;
    }
  }
}

export function openRouteDiskCache(env: NodeJS.ProcessEnv = process.env): RouteDiskCache | null {
  try {
    return new RouteDiskCache({ dir: resolveStateDir(env) });
  } catch {
    return null;
  }
}
