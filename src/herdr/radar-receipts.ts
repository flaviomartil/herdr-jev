import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { historyCommand } from "./sessions.js";
import { isTestGuardActive, legacyStateDir, readToolEnv, resolveStateDir } from "./state-dir.js";

export type RadarReceipt = { id: string; observedAt: number; kind: "push" | "pr" | "checks"; label: string; state: "confirmed" | "reconciling" | "failed" | "pending" | "reported"; session: string; branch?: string; sha?: string; evidence?: string; details?: string[] };

const SESSION = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,239}$/;
const REPO = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
const SHA = /^[a-f0-9]{40}$/;
const LIMIT = 500;

export function receiptId(parts: readonly (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function database(stateDir?: string): Database {
  const dir = join(stateDir ?? resolveStateDir(), "radar-receipts-v1");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dir, "ledger.sqlite"), { create: true });
  db.run("PRAGMA busy_timeout = 5000");
  db.run("CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, session TEXT NOT NULL, alias TEXT NOT NULL, observed_at INTEGER NOT NULL, payload TEXT NOT NULL)");
  return db;
}

export function writeRadarReceipts(receipts: readonly RadarReceipt[], alias: string, stateDir?: string): void {
  if (!SESSION.test(alias) || receipts.some(r => !SESSION.test(r.session) || !/^[a-f0-9]{64}$/.test(r.id))) throw new Error("Invalid receipt identity");
  const db = database(stateDir);
  try {
    db.transaction(() => {
      const upsert = db.query(`INSERT INTO receipts (id, session, alias, observed_at, payload) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET payload = CASE WHEN json_extract(receipts.payload, '$.state') = 'confirmed' THEN receipts.payload ELSE json_set(excluded.payload, '$.observedAt', receipts.observed_at) END`);
      for (const receipt of receipts) upsert.run(receipt.id, receipt.session, alias, receipt.observedAt, JSON.stringify(receipt));
      db.run(`DELETE FROM receipts WHERE id IN (SELECT id FROM receipts ORDER BY observed_at DESC, rowid DESC LIMIT -1 OFFSET ${LIMIT})`);
    }).immediate();
  } finally { db.close(); }
}

export function readRadarReceipts(sessionKeys: readonly string[], stateDir?: string): RadarReceipt[] {
  const keys = [...new Set(sessionKeys.filter(key => SESSION.test(key)))];
  if (!keys.length) return [];
  const env = process.env;
  const plugin = !env.HERDR_PLUGIN_ID || env.HERDR_PLUGIN_ID === "herdr-jev" ? env.HERDR_PLUGIN_STATE_DIR : undefined;
  const configured = env.HERDR_JEV_STATE_DIR?.trim() || plugin?.trim();
  if (!stateDir && !configured && isTestGuardActive(env)) throw new Error("state_dir_required_in_tests");
  const root = stateDir ?? (configured ? resolve(configured === "~" ? homedir() : configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured) : readToolEnv(env).stateDir ?? legacyStateDir(env));
  const path = join(root, "radar-receipts-v1", "ledger.sqlite");
  if (!existsSync(path)) return [];
  let db: Database;
  try { db = new Database(path, { readonly: true, create: false }); }
  catch (error) { if (!existsSync(path)) return []; throw error; }
  try {
    db.run("PRAGMA busy_timeout = 5000");
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'receipts'").get()) return [];
    const marks = keys.map(() => "?").join(",");
    const rows = db.query(`SELECT payload FROM receipts WHERE session IN (${marks}) OR alias IN (${marks}) ORDER BY observed_at DESC, rowid DESC LIMIT ${LIMIT}`).all(...keys, ...keys) as { payload: string }[];
    return rows.map(row => JSON.parse(row.payload) as RadarReceipt);
  } finally { db.close(); }
}

export function validBranch(branch: string): boolean {
  return branch.length > 0 && branch.length <= 200 && !branch.startsWith("-") && !branch.startsWith("/") && !branch.endsWith("/")
    && !branch.endsWith(".") && !branch.includes("..") && !branch.includes("@{") && !/[\x00-\x20\x7f~^:?*\\\[]/.test(branch)
    && branch.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"));
}

export async function recordPush(input: { session: string; repository: string; branch: string; sha: string; event: string }, deps: {
  stateDir?: string; run?: RunCommand; history?: (args: string[]) => Promise<unknown>;
} = {}): Promise<RadarReceipt> {
  const repository = input.repository.toLowerCase();
  const sha = input.sha.toLowerCase();
  if (!SESSION.test(input.session) || !REPO.test(repository) || repository.split("/").some(part => part === "." || part === "..")
    || !validBranch(input.branch) || !SHA.test(sha) || !/^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,239}$/.test(input.event)) throw new Error("Invalid push receipt input");
  const source = await (deps.history ?? historyCommand)(["show", "--session", input.session, "--no-index", "--limit", "1", "--budget", "512"]);
  const session = (source as { session?: { key?: unknown } })?.session?.key;
  if (typeof session !== "string" || !SESSION.test(session)) throw new Error("Harness session could not be resolved");
  const id = receiptId(["push", session, repository, input.branch, sha, input.event]);
  const base: RadarReceipt = { id, observedAt: Date.now(), kind: "push", label: `Push · ${repository}`, state: "reconciling", session, branch: input.branch, sha };
  writeRadarReceipts([base], input.session, deps.stateDir);
  const run = deps.run ?? createProcessCommandAdapter({ timeoutMs: 20_000, maxOutputBytes: 4096, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false", SSH_ASKPASS_REQUIRE: "never", GIT_SSH_COMMAND: "ssh -oBatchMode=yes", GCM_INTERACTIVE: "never" } });
  const ref = `refs/heads/${input.branch}`;
  let confirmed = false;
  try {
    const result = await run(["git", "ls-remote", "--exit-code", "--", `https://github.com/${repository}.git`, ref]);
    confirmed = result.ok && result.stdout.trim() === `${sha}\t${ref}`;
  } catch {}
  const receipt: RadarReceipt = confirmed ? { ...base, state: "confirmed", evidence: `https://github.com/${repository}/commit/${sha}` } : base;
  writeRadarReceipts([receipt], input.session, deps.stateDir);
  return readRadarReceipts([session], deps.stateDir).find(item => item.id === id) ?? receipt;
}
