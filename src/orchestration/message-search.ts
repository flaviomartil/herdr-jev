import { readdirSync, readFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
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
  return out.sort();
}

export function findExactMessage(query: string, opts: SearchOptions = {}, stateDir?: string): SearchHit[] {
  if (!query || !query.trim()) return [];
  const dir = messagesDir(stateDir);
  const flags = opts.caseSensitive ? "" : "i";
  const word = opts.wholeWord ? "\\b" : "";
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${word}${escaped}${word}`, flags);

  const hits: SearchHit[] = [];
  for (const file of collectJsonl(dir)) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || !re.test(trimmed)) continue;
      const rec = JSON.parse(trimmed) as {
        id?: string;
        scope?: string;
        message?: string | { text?: string };
        ms?: number;
      };
      if (!rec) continue;
      const message = rec.message ?? "";
      const raw = typeof message === "string" ? message : message.text ?? "";
      if (opts.scope && opts.scope !== "all" && rec.scope !== opts.scope) continue;
      const idx = raw.search(re);
      const start = Math.max(0, idx - 40);
      const snippet =
        (start > 0 ? "…" : "") + raw.slice(start, Math.min(raw.length, idx + (opts.wholeWord ? idx - start + query.length : 60))) +
        (Math.min(raw.length, idx + 60) < raw.length ? "…" : "");
      hits.push({
        path: file,
        file: file.split("/").pop() ?? file,
        messageId: rec.id ?? "",
        scope: (rec.scope as SearchHit["scope"]) ?? "turn",
        text: raw.trim().slice(0, 240),
        snippet,
        ms: rec.ms,
      });
      if (opts.limit && hits.length >= opts.limit) return hits;
    }
  }
  return hits.sort((a, b) => (a.ms ?? 0) - (b.ms ?? 0));
}

export function formatSearchHit(hit: SearchHit): string {
  const scope = `[${hit.scope}]`;
  const where = `${hit.file}${hit.messageId ? `#${hit.messageId}` : ""}`;
  const snippet = hit.snippet.replace(/\s+/g, " ").trim();
  return `${scope}  ${where}  ·  ${snippet.slice(0, 100)}`;
}

export function formatSearchHits(hits: SearchHit[]): string {
  if (!hits.length) return "No exact message found.";
  const header = `Exact message: ${hits.length} hit(s)`;
  return [header, "", ...hits.map(formatSearchHit)].join("\n");
}
