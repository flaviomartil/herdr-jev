import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { listRunHistory, type RunHistoryEntry } from "../orchestration/run-history.js";
import { resolveHarnessRoot } from "../harness/bridge.js";
import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { legacyStateDir, readToolEnv } from "./state-dir.js";
import { readRadarReceipts, type RadarReceipt } from "./radar-receipts.js";

export type RadarActivityEntry = { id: string; observedAt: number; kind: "push" | "pr" | "checks" | "turn" | "test" | "review"; label: string; state: "confirmed" | "reconciling" | "failed" | "pending" | "reported"; branch?: string; sha?: string; snapshot?: string; evidence?: string; stale?: boolean; session?: string; runId?: string; details?: string[] };
type Subject = { session?: string | null; pane: string; handle?: string | null; cwd?: string | null; branch?: string | null };
type History = { session?: { key?: string; client?: string; native_id?: string }; messages?: Message[] };
type Message = { event_id?: string; role?: string; kind?: string; timestamp?: string; text?: string; meta?: Record<string, any> };
type Deps = { stateDir?: string; historyPath?: string; harnessStateDir?: string; runs?: readonly RunHistoryEntry[]; history?: (args: string[]) => Promise<History>; receipts?: (keys: readonly string[], stateDir?: string) => RadarReceipt[]; currentHead?: string | null; currentSnapshot?: string | null; uniqueHandle?: boolean; run?: RunCommand };

const identity = /^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,239}$/;
const hash = /^[a-f0-9]{40,64}$/i;
const clients = new Set(["claude", "codex", "kimi", "opencode", "agy", "antigravity", "kiro", "pi"]);

function gitSnapshot(cwd: string): string | undefined {
  const deadline = Date.now() + 4000;
  const git = (args: string[]): string => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("snapshot_timeout");
    const result = spawnSync("git", ["--no-optional-locks", "-C", cwd, "-c", "diff.external=", ...args],
      { encoding: "utf8", timeout: remaining, maxBuffer: 8 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error("snapshot_unavailable");
    return result.stdout;
  };
  const once = () => {
    const values = [git(["rev-parse", "HEAD"]), git(["diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD"]), git(["ls-files", "-z", "--others", "--exclude-standard"])];
    const paths = values[2]!.split("\0").filter(Boolean);
    if (paths.length > 200) throw new Error("snapshot_limit");
    const hashes = paths.map(path => git(["hash-object", "--", path]));
    return createHash("sha256").update(JSON.stringify([values, hashes])).digest("hex");
  };
  try { const first = once(); return first === once() ? first : undefined; } catch { return undefined; }
}

function stateDir(): string {
  const value = process.env.HERDR_JEV_STATE_DIR || (process.env.HERDR_PLUGIN_ID && process.env.HERDR_PLUGIN_ID !== "herdr-jev" ? undefined : process.env.HERDR_PLUGIN_STATE_DIR);
  if (value?.trim()) return resolve(value.replace(/^~(?=\/|$)/, homedir()));
  return readToolEnv().stateDir || legacyStateDir();
}

export function historyPath(): string {
  const home = process.env.HOME || homedir();
  const state = process.env.AI_HARNESS_STATE_HOME || join(process.env.XDG_STATE_HOME || join(home, ".local/state"), "ai-harness");
  return join(process.env.AI_HARNESS_HISTORY_HOME || join(state, "history"), "index.sqlite3");
}

function harnessStateDir(): string | undefined {
  try {
    const root = resolveHarnessRoot();
    if (!root) return undefined;
    const config = Bun.YAML.parse(readFileSync(join(root, "harness.yml"), "utf8")) as { paths?: { state?: unknown } };
    const configured = config.paths?.state;
    if (typeof configured !== "string" || !configured) return undefined;
    const expanded = configured.replace(/^~(?=\/|$)/, homedir());
    const path = isAbsolute(expanded) ? resolve(expanded) : resolve(root, expanded);
    const defaultPath = join(homedir(), ".local/state/ai-harness/control-plane");
    const override = process.env.AI_HARNESS_STATE_DIR?.trim();
    return path === defaultPath && override ? resolve(override.replace(/^~(?=\/|$)/, homedir())) : path;
  } catch { return undefined; }
}

function readHistory(ref: string, path: string): History {
  if (!identity.test(ref) || !existsSync(path)) throw new Error("history_unavailable");
  const db = new Database(path, { readonly: true });
  try {
    let session = db.query("SELECT key, client, native_id FROM sessions WHERE key=?").get(ref) as History["session"];
    if (!session) {
      const i = ref.indexOf(":");
      const client = i > 0 && clients.has(ref.slice(0, i)) ? ref.slice(0, i) : null;
      const native = client ? ref.slice(i + 1) : ref;
      const found = (client
        ? (client === "agy" || client === "antigravity"
            ? db.query("SELECT key, client, native_id FROM sessions WHERE native_id=? AND client IN ('agy', 'antigravity') LIMIT 2").all(native)
            : db.query("SELECT key, client, native_id FROM sessions WHERE native_id=? AND client=? LIMIT 2").all(native, client))
        : db.query("SELECT key, client, native_id FROM sessions WHERE native_id=? LIMIT 2").all(native)) as NonNullable<History["session"]>[];
      if (found.length > 1) throw new Error("history_ambiguous");
      if (!found.length) throw new Error("history_unavailable");
      session = found[0];
    }
    const rows = db.query("SELECT event_id, role, kind, timestamp, substr(text,1,32768) AS text, meta FROM messages WHERE session_key=? ORDER BY seq DESC, event_id DESC LIMIT 200").all(session!.key!) as Array<Omit<Message, "meta"> & { meta: string }>;
    let bytes = 0;
    const messages = rows.filter(row => {
      if (bytes >= 32768) return false;
      bytes += Buffer.byteLength(row.text ?? "");
      return true;
    }).reverse().map(row => ({ ...row, meta: JSON.parse(row.meta) as Record<string, any> }));
    const parents = new Map(messages.filter(m => m.meta.nativeUuid).map(m => [m.meta.nativeUuid, m.meta.parentUuid]));
    if (!parents.size) return { session, messages };
    let leaf = [...messages].reverse().find(m => m.meta.nativeUuid)?.meta.nativeUuid;
    const keep = new Set<string>();
    while (leaf && !keep.has(leaf)) { keep.add(leaf); leaf = parents.get(leaf); }
    return { session, messages: messages.filter(m => !m.meta.nativeUuid || keep.has(m.meta.nativeUuid)) };
  } finally { db.close(); }
}

function time(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function state(value: unknown, evidence?: unknown): RadarActivityEntry["state"] {
  if (value === "failed") return "failed";
  if (value === "blocked" || value === "unknown") return "reconciling";
  if (value === "done" && evidence === "verified") return "confirmed";
  if (value === "done" || value === "settled_unverified" || value === "reported") return "reported";
  return "pending";
}

function attemptMatches(attempt: any, subject: Subject): boolean {
  const pane = attempt?.locator?.pane ?? attempt?.pane ?? attempt?.pane_id;
  if (typeof pane === "string" && pane) return pane === subject.pane;
  const handle = subject.handle;
  return !!handle && !clients.has(handle.toLowerCase()) && [attempt?.locator?.agent, attempt?.agent, attempt?.actor].includes(handle);
}

function runEntries(runs: readonly RunHistoryEntry[], subject: Subject, deps: Deps): RadarActivityEntry[] {
  const entries: RadarActivityEntry[] = [];
  for (const run of runs) {
    const tasks = Array.isArray(run.projection.tasks) ? run.projection.tasks : [];
    for (let ti = 0; ti < tasks.length; ti++) {
      const task = tasks[ti];
      if (!task || typeof task !== "object") continue;
      const name = String(task.kind ?? task.title ?? task.id ?? "").toLowerCase();
      const kind = /review/.test(name) ? "review" : /test|verif/.test(name) ? "test" : null;
      if (!kind) continue;
      const attempts = Array.isArray(task.attempts) ? task.attempts : [];
      for (let ai = 0; ai < attempts.length; ai++) {
        const attempt = attempts[ai];
        if (!attempt || !attemptMatches(attempt, subject)) continue;
        const sha = typeof attempt.head === "string" && hash.test(attempt.head) && attempt.head.length === 40 ? attempt.head.toLowerCase() : undefined;
        const snapshot = typeof attempt.snapshot === "string" && hash.test(attempt.snapshot) && attempt.snapshot.length === 64 ? attempt.snapshot.toLowerCase() : undefined;
        const currentHead = deps.currentHead?.toLowerCase();
        const currentSnapshot = deps.currentSnapshot?.toLowerCase();
        const comparable = !!(sha && currentHead && hash.test(currentHead) && currentHead.length === 40 || snapshot && currentSnapshot && hash.test(currentSnapshot) && currentSnapshot.length === 64);
        const stale = !!(sha && currentHead && hash.test(currentHead) && currentHead.length === 40 && sha !== currentHead || snapshot && currentSnapshot && hash.test(currentSnapshot) && currentSnapshot.length === 64 && snapshot !== currentSnapshot);
        entries.push({ id: `run:${run.id}:${ti}:${ai}`, observedAt: time(attempt.ended_at ?? attempt.started_at, run.timestampMs), kind,
          label: `${kind === "review" ? "Review" : "Teste"} · tentativa ${ai + 1}`, state: state(attempt.state ?? attempt.outcome?.result, attempt.outcome?.evidence), runId: run.id,
          ...(sha ? { sha } : {}), ...(snapshot ? { snapshot } : {}),
          ...(comparable ? { stale } : {}), details: comparable ? [] : ["Versão indisponível para comparação"] });
      }
    }
  }
  return entries;
}

function runSummaries(runs: readonly RunHistoryEntry[], subject: Subject): RadarActivityEntry[] {
  return runs.flatMap(run => {
    const tasks = Array.isArray(run.projection.tasks) ? run.projection.tasks : [];
    const attempts = tasks.flatMap((task: any) => Array.isArray(task?.attempts) ? task.attempts : []).filter((attempt: any) => attemptMatches(attempt, subject));
    if (!attempts.length) return [];
    const verified = attempts.filter((attempt: any) => state(attempt.state ?? attempt.outcome?.result, attempt.outcome?.evidence) === "confirmed").length;
    return [{ id: `run-summary:${run.id}`, observedAt: run.timestampMs, kind: "turn" as const, label: "Resumo de run", state: "reported" as const, runId: run.id,
      details: [`${attempts.length} tentativas; ${verified} verified`, "Histórico de turnos indisponível"] }];
  });
}

function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}

function reviewEvidence(runs: readonly RunHistoryEntry[], subject: Subject, deps: Deps): RadarActivityEntry[] {
  const root = deps.harnessStateDir ?? harnessStateDir();
  if (!root) return [];
  const matching = runs.filter(run => (Array.isArray(run.projection.tasks) ? run.projection.tasks : []).some((task: any) =>
    Array.isArray(task?.attempts) && task.attempts.some((attempt: any) => attemptMatches(attempt, subject)))).slice(0, 20);
  if (!matching.length) return [];
  let tasks: Database | undefined;
  let governance: Database | undefined;
  try {
    tasks = new Database(join(root, "tasks.sqlite3"), { readonly: true });
    governance = new Database(join(root, "governance.sqlite3"), { readonly: true });
    const targets = new Map<string, { runId: string; cwd: string; revision: number; verification: string | null; approved: Set<string> }>();
    for (const run of matching) {
      const row = tasks.query("SELECT json_extract(body,'$.client') AS client, json_extract(body,'$.cwd') AS cwd FROM external_runs WHERE id=? AND (json_extract(body,'$.kind')='pipeline' OR json_extract(body,'$.kind') IS NULL)").get(run.id) as { client: string; cwd: string } | null;
      if (!row || !clients.has(row.client) || typeof row.cwd !== "string" || !isAbsolute(row.cwd) || subject.cwd && resolve(subject.cwd) !== resolve(row.cwd)) continue;
      const key = createHash("sha256").update(JSON.stringify([row.client, run.id, resolve(row.cwd)])).digest("hex");
      const review = governance.query("SELECT revision, verification_digest FROM shared_reviews WHERE key=?").get(key) as { revision: number; verification_digest: string | null } | null;
      if (!review || !Number.isSafeInteger(review.revision)) continue;
      const scopes = governance.query("SELECT digest FROM shared_review_scopes WHERE key=? AND verdict='APPROVE'").all(key) as { digest: string }[];
      targets.set(key, { runId: run.id, cwd: row.cwd, revision: review.revision, verification: review.verification_digest, approved: new Set(scopes.map(s => s.digest)) });
    }
    if (!targets.size) return [];
    const dir = join(root, "review-evidence");
    const names = readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).slice(0, 5000);
    const candidates = names.flatMap(name => {
      try { const stat = lstatSync(join(dir, name)); return stat.isFile() && !stat.isSymbolicLink() && stat.size <= 65536 ? [{ name, mtime: stat.mtimeMs }] : []; } catch { return []; }
    }).sort((a, b) => b.mtime - a.mtime);
    const records = new Map<string, { data: any; mtime: number }>();
    let bytes = 0;
    const load = (name: string, mtime?: number) => {
      const digest = name.replace(/\.json$/, "");
      if (!/^[a-f0-9]{64}$/.test(digest)) return;
      if (records.has(digest)) return;
      try {
        const path = join(dir, `${digest}.json`);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536 || bytes + stat.size > 8 * 1024 * 1024) return;
        bytes += stat.size;
        const data = JSON.parse(readFileSync(path, "utf8"));
        if (!data || Array.isArray(data) || createHash("sha256").update(JSON.stringify(canonical(data))).digest("hex") !== digest
          || !targets.has(data.reviewKey) || !Number.isSafeInteger(data.revision) || !/^[a-f0-9]{64}$/.test(data.snapshot)
          || !["verify", "judge"].includes(data.kind) || typeof data.passed !== "boolean"
          || ![data.commandDigest, data.stdoutDigest, data.stderrDigest].every((v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v))) return;
        records.set(digest, { data, mtime: mtime ?? stat.mtimeMs });
      } catch {}
    };
    for (const target of targets.values()) {
      if (target.verification) load(`${target.verification}.json`);
      for (const digest of target.approved) load(`${digest}.json`);
    }
    for (const candidate of candidates) load(candidate.name, candidate.mtime);
    for (const { data } of [...records.values()]) if (data.kind === "judge" && typeof data.verificationDigest === "string") load(`${data.verificationDigest}.json`);
    const snapshots = new Map<string, string | null | undefined>();
    const result: RadarActivityEntry[] = [];
    for (const [digest, { data, mtime }] of records) {
      const target = targets.get(data.reviewKey)!;
      if (data.kind === "judge") {
        const verified = records.get(data.verificationDigest)?.data;
        if (!verified || verified.kind !== "verify" || verified.reviewKey !== data.reviewKey || verified.revision !== data.revision || verified.snapshot !== data.snapshot || verified.passed !== true || verified.exitCode !== 0 || verified.timedOut === true) continue;
      }
      if (!snapshots.has(target.cwd)) snapshots.set(target.cwd, deps.currentSnapshot === undefined ? snapshots.size < 3 ? gitSnapshot(target.cwd) : undefined : deps.currentSnapshot);
      const current = snapshots.get(target.cwd);
      const comparable = typeof current === "string" && /^[a-f0-9]{64}$/.test(current);
      const accepted = target.revision === data.revision && (data.kind === "verify" ? target.verification === digest : target.approved.has(digest) && target.verification === data.verificationDigest && data.verdict === "APPROVE" && data.reason == null);
      const passed = data.passed === true && data.exitCode === 0 && data.timedOut !== true;
      result.push({ id: `evidence:${digest}`, observedAt: mtime, kind: data.kind === "verify" ? "test" : "review",
        label: data.kind === "verify" ? "Verificação de testes" : "Review", state: !passed ? "failed" : accepted ? "confirmed" : "reported",
        runId: target.runId, snapshot: data.snapshot, evidence: "Metadados de evidência do AI Harness",
        ...(comparable ? { stale: current !== data.snapshot } : { details: ["Snapshot atual indisponível"] }) });
    }
    return result;
  } catch { return []; } finally { tasks?.close(); governance?.close(); }
}

type TurnOperation = { kind: "edições" | "testes" | "commits"; path?: string };

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let inPipeSkip = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        const next = command[++i]!;
        if (!inPipeSkip) current += ch + next;
        continue;
      }
      if (ch === quote) quote = null;
      if (!inPipeSkip) current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      if (!inPipeSkip) current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      const next = command[++i]!;
      if (!inPipeSkip) current += ch + next;
      continue;
    }
    if (ch === "\n" || ch === ";") {
      if (!inPipeSkip && current.trim()) segments.push(current.trim());
      current = "";
      inPipeSkip = false;
      continue;
    }
    if ((ch === "&" || ch === "|") && command[i + 1] === ch) {
      if (!inPipeSkip && current.trim()) segments.push(current.trim());
      current = "";
      inPipeSkip = false;
      i++;
      continue;
    }
    if (ch === "|") {
      // Keep the left-hand command of a pipe when checking what binary ran, then skip consumers until the next command separator.
      if (command[i + 1] === "&") i++;
      if (!inPipeSkip && current.trim()) segments.push(current.trim());
      current = "";
      inPipeSkip = true;
      continue;
    }
    if (!inPipeSkip) current += ch;
  }
  if (!inPipeSkip && current.trim()) segments.push(current.trim());
  return segments;
}

function stripCommandPrefixes(segment: string): string {
  let rest = segment.trim();
  for (;;) {
    const envAssign = rest.match(/^(?:env\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+(.*)$/);
    if (envAssign) { rest = envAssign[1]!.trim(); continue; }
    const wrapper = rest.match(/^(?:command|rtk|env|sudo|nohup|setsid)\s+(.*)$/);
    if (wrapper) { rest = wrapper[1]!.trim(); continue; }
    const timeout = rest.match(/^timeout\s+(?:-\S+\s+)*\d+[smhd]?\s+(.*)$/);
    if (timeout) { rest = timeout[1]!.trim(); continue; }
    break;
  }
  return rest;
}

function patchPaths(patch: unknown): string[] {
  if (typeof patch !== "string") return [];
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = line.match(/^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s+(.+?)\s*$/);
    if (match?.[1]) paths.push(match[1]);
  }
  return paths;
}

function operations(text: unknown): TurnOperation[] {
  if (typeof text !== "string") return [];
  try {
    const call = JSON.parse(text);
    const tool = typeof call.tool === "string" ? call.tool.toLowerCase() : "";
    const rawArgs = call.arguments;
    let args = rawArgs;
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = undefined; } }
    if (tool === "apply_patch") {
      const files = patchPaths(args?.input ?? args?.patch ?? rawArgs);
      return files.length ? files.map(path => ({ kind: "edições" as const, path })) : [{ kind: "edições" }];
    }
    if (!args && typeof rawArgs === "string") return [];
    if (["edit", "write", "multiedit", "notebookedit", "edit_file", "write_file"].includes(tool)) {
      const path = args?.file_path ?? args?.notebook_path ?? args?.path ?? args?.Path;
      return [{ kind: "edições", path: typeof path === "string" && path ? path : undefined }];
    }
    if (!["bash", "shell", "exec_command", "terminal"].includes(tool)) return [];
    const command = typeof args?.command === "string" ? args.command.trim() : typeof args?.cmd === "string" ? args.cmd.trim() : "";
    if (!command) return [];
    const ops: TurnOperation[] = [];
    for (const rawSegment of splitShellSegments(command)) {
      const segment = stripCommandPrefixes(rawSegment);
      if (!segment || /[<>`]|(?:\$\()/.test(segment.split(/\s+/)[0] || "")) continue;
      if (/^git(?:\s+-[Cc]\s+(?:"[^"]+"|'[^']+'|\S+))*\s+commit(?:\s|$)/.test(segment)) ops.push({ kind: "commits" });
      else if (/^(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test(?:\s|$)/.test(segment) || /^(?:pytest|vitest|jest|cargo\s+test|go\s+test)(?:\s|$)/.test(segment)) ops.push({ kind: "testes" });
    }
    return ops;
  } catch {}
  return [];
}

function canonicalPath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

function normalizeEditedPath(path: string, worktreeRoot?: string | null, cwd?: string | null): string | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (worktreeRoot) {
    const resolved = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd || worktreeRoot, trimmed);
    const rel = relative(canonicalPath(worktreeRoot), canonicalPath(resolved));
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return rel.split(sep).join("/");
  }
  return trimmed.replace(/^\.\//, "");
}

export function editedFilesFromHistory(history: History, worktreeRoot?: string | null, cwd?: string | null): string[] {
  const items: Array<{ callId: string | null; paths: string[] }> = [];
  const failed = new Set<string>();
  for (const message of history.messages ?? []) {
    if (message.kind === "tool_call") {
      const paths: string[] = [];
      for (const op of operations(message.text)) {
        if (op.kind !== "edições" || !op.path) continue;
        const normalized = normalizeEditedPath(op.path, worktreeRoot, cwd);
        if (normalized) paths.push(normalized);
      }
      if (!paths.length) continue;
      const callId = typeof message.meta?.callId === "string" && message.meta.callId ? message.meta.callId : null;
      items.push({ callId, paths });
    } else if (message.kind === "tool_result" && typeof message.meta?.callId === "string") {
      const { error, exitCode } = message.meta;
      if (error === true || (Number.isInteger(exitCode) && exitCode !== 0)) failed.add(message.meta.callId);
    }
  }
  const files = new Set<string>();
  for (const item of items) {
    if (item.callId && failed.has(item.callId)) continue;
    for (const path of item.paths) files.add(path);
  }
  return [...files];
}

export async function readWorktreeEditedFiles(
  agents: ReadonlyArray<{ pane: string; session?: string | null; worktreePath?: string | null; cwd?: string | null }>,
  deps: { historyPath?: string; history?: (args: string[]) => Promise<History> } = {},
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  const path = deps.historyPath ?? historyPath();
  await Promise.all(agents.map(async agent => {
    if (!agent.session || !identity.test(agent.session)) return;
    try {
      const history = deps.history
        ? await deps.history(["show", "--session", agent.session, "--no-index", "--limit", "120", "--budget", "32768"])
        : readHistory(agent.session, path);
      const files = editedFilesFromHistory(history, agent.worktreePath || agent.cwd, agent.cwd);
      if (files.length) result.set(agent.pane, files);
    } catch {}
  }));
  return result;
}

function turnEntries(history: History): RadarActivityEntry[] {
  const turns: Array<{ id: string; observedAt: number; calls: Map<string, Array<TurnOperation & { result: "ok" | "failed" | "reported" }>> }> = [];
  let current: typeof turns[number] | undefined;
  let lastUserGroup: string | undefined;
  for (const message of history.messages ?? []) {
    if (message.role === "user" && message.kind === "text" && message.text?.trim()) {
      const group = message.meta?.messageId ?? message.meta?.nativeUuid ?? message.event_id;
      if (!current || !group || group !== lastUserGroup) {
        current = { id: `turn:${turns.length}`, observedAt: time(message.timestamp, 0), calls: new Map() };
        turns.push(current);
      }
      lastUserGroup = group;
      continue;
    }
    if (!current) continue;
    if (message.kind === "tool_call" && typeof message.meta?.callId === "string") {
      const ops = operations(message.text);
      if (ops.length && !current.calls.has(message.meta.callId)) {
        current.calls.set(message.meta.callId, ops.map(op => ({ ...op, result: "reported" })));
      }
    } else if (message.kind === "tool_result" && typeof message.meta?.callId === "string") {
      const group = current.calls.get(message.meta.callId);
      if (group) {
        current.observedAt = Math.max(current.observedAt, time(message.timestamp, 0));
        const { error, exitCode } = message.meta;
        for (const call of group) {
          if (error === true || Number.isInteger(exitCode) && exitCode !== 0) call.result = "failed";
          else if (exitCode === 0 || call.kind === "edições" && error === false) call.result = "ok";
        }
      }
    }
  }
  return turns.filter(turn => turn.calls.size).map(turn => {
    const calls = [...turn.calls.values()].flat();
    const files = new Set(calls.filter(call => call.kind === "edições" && call.result !== "failed" && call.path).map(call => call.path));
    const details = files.size ? [`${files.size} ${files.size === 1 ? "arquivo" : "arquivos"}`] : [];
    for (const kind of ["edições", "testes", "commits"] as const) {
      const group = calls.filter(call => call.kind === kind);
      if (!group.length) continue;
      const ok = group.filter(call => call.result === "ok").length;
      const failed = group.filter(call => call.result === "failed").length;
      const reported = group.length - ok - failed;
      details.push(`${kind}: ${[ok && `${ok} ok`, failed && `${failed} falharam`, reported && `${reported} relatados`].filter(Boolean).join(", ")}`);
    }
    return { id: `${history.session?.key ?? "session"}:${turn.id}`, observedAt: turn.observedAt, kind: "turn", label: "Turno", state: "reported", session: history.session?.key, details };
  });
}

export async function readRadarActivity(subject: Subject, deps: Deps = {}): Promise<RadarActivityEntry[]> {
  const dir = deps.stateDir ?? stateDir();
  const run = deps.run ?? createProcessCommandAdapter({ timeoutMs: 3000, maxOutputBytes: 1024 * 1024 });
  let uniqueHandle = deps.uniqueHandle === true;
  if (deps.uniqueHandle === undefined && subject.handle && !clients.has(subject.handle.toLowerCase())) {
    try {
      const result = await run([process.env.HERDR_BIN_PATH || "herdr", "api", "snapshot"]);
      const agents = result.ok ? JSON.parse(result.stdout)?.result?.snapshot?.agents : null;
      uniqueHandle = Array.isArray(agents) && agents.filter((agent: any) => agent?.tokens?.jev_handle === subject.handle).length === 1
        && agents.some((agent: any) => agent?.tokens?.jev_handle === subject.handle && agent?.pane_id === subject.pane);
    } catch {}
  }
  const matchedSubject = { ...subject, handle: uniqueHandle ? subject.handle : null };
  let history: History | undefined;
  let ambiguous = false;
  if (subject.session && identity.test(subject.session)) {
    try { history = deps.history ? await deps.history(["show", "--session", subject.session, "--no-index", "--limit", "200", "--budget", "32768"]) : readHistory(subject.session, deps.historyPath ?? historyPath()); }
    catch (error) { ambiguous = error instanceof Error && (error.message === "history_ambiguous" || error.message.startsWith("session_reference_ambiguous:")); }
  }
  const keys = ambiguous ? [] : [history?.session?.key ?? subject.session].filter((key): key is string => typeof key === "string" && identity.test(key));
  let receipts: RadarReceipt[] = [];
  try { receipts = (deps.receipts ?? readRadarReceipts)(keys, dir); } catch {}
  if (history?.session?.key) receipts = receipts.filter(receipt => receipt.session === history?.session?.key);
  else if (new Set(receipts.map(receipt => receipt.session)).size > 1) receipts = [];
  const runs = deps.runs ?? listRunHistory(dir, 100);
  let currentHead = deps.currentHead;
  if (currentHead === undefined && subject.cwd && isAbsolute(subject.cwd) && runs.some(item => JSON.stringify(item.projection.tasks ?? []).includes('"head"'))) {
    try {
      const result = await run(["git", "-C", subject.cwd, "rev-parse", "--verify", "HEAD"]);
      if (result.ok && /^[a-f0-9]{40}$/i.test(result.stdout.trim())) currentHead = result.stdout.trim();
    } catch {}
  }
  let currentSnapshot = deps.currentSnapshot;
  if (currentSnapshot === undefined && subject.cwd && isAbsolute(subject.cwd) && runs.some(item => JSON.stringify(item.projection.tasks ?? []).includes('"snapshot"'))) {
    currentSnapshot = gitSnapshot(subject.cwd);
  }
  const entries: RadarActivityEntry[] = [...receipts, ...runEntries(runs, matchedSubject, { ...deps, currentHead, currentSnapshot }), ...reviewEvidence(runs, matchedSubject, { ...deps, currentSnapshot }), ...turnEntries(history ?? {}),
    ...(!history?.messages?.length ? runSummaries(runs, matchedSubject) : [])];
  if (subject.session && !history?.messages?.length) entries.push({ id: `history-unavailable:${subject.session}`, observedAt: 0, kind: "turn", label: "Histórico indexado indisponível; resumo de runs", state: "reported", session: subject.session });
  return entries.sort((a, b) => b.observedAt - a.observedAt || a.id.localeCompare(b.id));
}
