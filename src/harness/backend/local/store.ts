import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { resolveStateDir } from "../../../herdr/state-dir.js";

const BUSY_TIMEOUT_MS = 15_000;

export type DatabaseName = "runs" | "reviews";

const SCHEMA: Record<DatabaseName, string> = {
  runs: `CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mods (id TEXT PRIMARY KEY, body TEXT NOT NULL, digest TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS runs_created ON runs(json_extract(body, '$.createdAt'));
CREATE INDEX IF NOT EXISTS runs_request ON runs(json_extract(body, '$.requestDigest'));`,
  reviews: `CREATE TABLE IF NOT EXISTS reviews (key TEXT PRIMARY KEY, revision INTEGER NOT NULL, status TEXT NOT NULL, verification_digest TEXT, review_digest TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS review_scopes (key TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL, verdict TEXT NOT NULL, digest TEXT, reason TEXT, PRIMARY KEY(key, name));`,
};

export function localRoot(): string {
  return join(resolveStateDir(), "local-harness");
}

export function databasePath(name: DatabaseName): string {
  return join(localRoot(), `${name}.db`);
}

export function evidenceDirectory(): string {
  return join(localRoot(), "review-evidence");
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

function sqliteBusy(error: unknown): boolean {
  return error instanceof Error && error.name === "SQLiteError" && /^SQLITE_(?:BUSY|LOCKED)/.test((error as { code?: string }).code ?? "");
}

function sqliteFailure(error: unknown): Error {
  if (error instanceof Error && error.name === "SQLiteError") {
    return new Error(sqliteBusy(error) ? "local_state_locked" : "local_state_invalid");
  }
  return error instanceof Error ? error : new Error("local_state_invalid");
}

function openDatabase(name: DatabaseName): Database {
  mkdirSync(localRoot(), { recursive: true, mode: 0o700 });
  const path = databasePath(name);
  const fresh = !existsSync(path);
  let db: Database | undefined;
  try {
    const opened = new Database(path, { create: true });
    db = opened;
    if (fresh) try { chmodSync(path, 0o600); } catch {}
    opened.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    let delay = 10;
    for (;;) {
      try {
        opened.exec("PRAGMA journal_mode = WAL");
        opened.exec(SCHEMA[name]);
        return opened;
      } catch (error) {
        if (!sqliteBusy(error) || Date.now() >= deadline) throw error;
        Bun.sleepSync(delay);
        delay = Math.min(delay * 2, 250);
      }
    }
  } catch (error) {
    db?.close();
    throw sqliteFailure(error);
  }
}

export function withDatabase<T>(name: DatabaseName, action: (db: Database) => T): T {
  const db = openDatabase(name);
  try {
    return action(db);
  } catch (error) {
    throw sqliteFailure(error);
  } finally {
    db.close();
  }
}

export function inTransaction<T>(name: DatabaseName, action: (db: Database) => T): T {
  return withDatabase(name, (db) => db.transaction(() => action(db)).immediate());
}

export function hasDatabase(name: DatabaseName): boolean {
  return existsSync(databasePath(name));
}

type Table = "runs" | "mods";
interface Stored { body: string; digest: string }

export function loadBody<T>(db: Database, table: Table, id: string): T | null {
  const row = db.query(`SELECT body, digest FROM ${table} WHERE id=?`).get(id) as Stored | null;
  return row ? parseBody<T>(row) : null;
}

export function parseBody<T>(row: Stored): T {
  if (sha256(row.body) !== row.digest) throw new Error("local_state_invalid");
  try { return JSON.parse(row.body) as T; } catch { throw new Error("local_state_invalid"); }
}

export function storeBody(db: Database, table: Table, id: string, value: unknown): void {
  const body = canonicalJson(value);
  db.query(`INSERT INTO ${table}(id, body, digest) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, digest=excluded.digest`).run(id, body, sha256(body));
}

export function insertBody(db: Database, table: Table, id: string, value: unknown): boolean {
  const body = canonicalJson(value);
  return db.query(`INSERT OR IGNORE INTO ${table}(id, body, digest) VALUES (?,?,?)`).run(id, body, sha256(body)).changes === 1;
}

export function nextCreatedAt(db: Database): string {
  const row = db.query("SELECT MAX(json_extract(body, '$.createdAt')) AS latest FROM runs").get() as { latest: unknown } | null;
  const latest = typeof row?.latest === "string" ? Date.parse(row.latest) : 0;
  return new Date(Math.max(Date.now(), Number.isFinite(latest) ? latest + 1 : 0)).toISOString();
}

export function localRunIds(): string[] {
  if (!hasDatabase("runs")) return [];
  return withDatabase("runs", (db) => (db.query("SELECT id FROM runs").all() as Array<{ id: string }>).map((row) => row.id));
}

export function hasLocalRun(id: string): boolean {
  return hasDatabase("runs") && withDatabase("runs", (db) => db.query("SELECT 1 AS found FROM runs WHERE id=?").get(id) !== null);
}

export function reviewKey(identity: { client: string; session: string; cwd: string }): string {
  return sha256(canonicalJson([identity.client, identity.session, resolve(identity.cwd)]));
}

export function hasLocalReview(identity: { client: string; session: string; cwd: string }): boolean {
  return hasDatabase("reviews") && withDatabase("reviews", (db) => db.query("SELECT 1 AS found FROM reviews WHERE key=?").get(reviewKey(identity)) !== null);
}
