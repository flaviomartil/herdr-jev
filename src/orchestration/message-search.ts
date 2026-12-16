import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { historyPath } from "../herdr/radar-activity.js";
import { resolveStateDir } from "../herdr/state-dir.js";

/**
 * Exact-message search = terminal translation of cc-haha's Cmd+K global search
 * across all sessions. Pure stdlib (no ripgrep dependency) so it works inside
 * captured mode; reads the turn/message JSONL written to state dir.
 */

export type MessageScope = "turn" | "subagent" | "tool" | "all";

export interface SearchHit {
  path: string;
  file: string;
  messageId: string;
  scope: "turn" | "subagent" | "tool";
  text: string;
  snippet: string;
  ms?: number;
}

export interface SearchOptions {
  scope?: MessageScope;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  limit?: number;
}

function messagesDir(stateDir?: string): string {
  const base = stateDir || resolveStateDir();
  return join(base, "messages");
}

/** Collects all *.jsonl turn/message files (recursive). */
function collectJsonl(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(root);
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function findExactMessage(query: string, opts: SearchOptions = {}, stateDir?: string): SearchHit[] {
  if (!query || !query.trim()) return [];
  const dir = messagesDir(stateDir);
  const flags = opts.caseSensitive ? "" : "i";
  const word = opts.wholeWord ? "\\b" : "";
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${word}${escaped}${word}`, flags);

  const hits: SearchHit[] = [];
  const limit = opts.limit ? Math.max(1, Math.ceil(opts.limit)) : Infinity;
  const keepEarliest = () => {
    hits.sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
    if (hits.length > limit) hits.length = limit;
  };
  for (const file of collectJsonl(dir)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch { continue; }
      const rec = parsed as {
        id?: string;
        scope?: string;
        message?: string | { text?: string };
        ms?: number;
      };
      if (!rec) continue;
      const message = rec.message ?? "";
      const raw = typeof message === "string" ? message : message.text ?? "";
      const scope = (rec.scope as SearchHit["scope"]) ?? "turn";
      if (opts.scope && opts.scope !== "all" && scope !== opts.scope) continue;
      if (typeof raw !== "string") continue;
      const idx = raw.search(re);
      if (idx < 0) continue;
      const start = Math.max(0, idx - 40);
      const end = Math.min(raw.length, idx + query.length + 40);
      const snippet = (start > 0 ? "…" : "") + raw.slice(start, end) + (end < raw.length ? "…" : "");
      hits.push({
        path: file,
        file: file.split("/").pop() ?? file,
        messageId: rec.id ?? "",
        scope,
        text: raw.trim().slice(0, 240),
        snippet,
        ms: rec.ms,
      });
      if (hits.length >= 2 * limit) keepEarliest();
    }
  }
  keepEarliest();
  return hits;
}

export function searchHistory(query: string, options: { session?: string; project?: string; limit?: number; path?: string } = {}): SearchHit[] {
  if (!query.trim()) return [];
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Limit must be 1–200");
  const path = options.path ?? historyPath();
  if (!existsSync(path)) return [];
  const db = new Database(path, { readonly: true });
  try {
    const filters = ["m.kind IN ('message','text')"];
    const args: string[] = [];
    if (options.session) { filters.push("m.session_key=?"); args.push(options.session); }
    if (options.project) { filters.push("(s.cwd=? OR s.project_key=?)"); args.push(options.project, options.project); }
    if (/[^\x00-\x7f]/.test(query)) {
      const rows = db.query(`SELECT m.session_key, m.event_id, m.timestamp, m.text
        FROM messages m JOIN sessions s ON s.key=m.session_key
        WHERE ${filters.join(" AND ")}
        ORDER BY m.timestamp DESC,m.seq DESC`).iterate(...args) as IterableIterator<
        { session_key: string; event_id: string; timestamp: string; text: string | null }>;
      const hits: SearchHit[] = [];
      const needle = query.toLowerCase();
      for (const row of rows) {
        if (typeof row.text !== "string") continue;
        const index = row.text.toLowerCase().indexOf(needle);
        if (index < 0) continue;
        const start = Math.max(0, index - 48);
        const snippet = row.text.slice(start, start + query.length + 120);
        hits.push({ path, file: row.session_key, messageId: row.event_id, scope: "turn",
          text: snippet, snippet, ms: Date.parse(row.timestamp) });
        if (hits.length >= limit) break;
      }
      return hits;
    }
    const rows = db.query(`SELECT m.session_key, m.event_id, m.timestamp,
      substr(m.text,max(1,instr(lower(m.text),lower(?))-48),length(?)+120) AS snippet
      FROM messages m JOIN sessions s ON s.key=m.session_key
      WHERE ${filters.join(" AND ")} AND instr(lower(m.text),lower(?))>0
      ORDER BY m.timestamp DESC,m.seq DESC LIMIT ?`).all(query, query, ...args, query, limit) as
      { session_key: string; event_id: string; timestamp: string; snippet: string }[];
    return rows.map(row => ({ path, file: row.session_key, messageId: row.event_id, scope: "turn",
      text: row.snippet, snippet: row.snippet, ms: Date.parse(row.timestamp) }));
  } finally { db.close(); }
}

export function formatSearchHit(hit: SearchHit): string {
  const scope = `[${hit.scope}]`;
  const where = `${hit.file}${hit.messageId ? `#${hit.messageId}` : ""}`;
  const snippet = hit.snippet.replace(/\s+/g, " ").trim();
  return `${scope}  ${where}  ·  ${snippet}`.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

export function formatSearchHits(hits: SearchHit[]): string {
  if (!hits.length) return "No exact message found.";
  const header = `Exact message: ${hits.length} hit(s)`;
  return [header, "", ...hits.map(formatSearchHit)].join("\n");
}
