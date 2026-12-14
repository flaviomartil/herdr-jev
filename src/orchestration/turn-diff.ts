import { readFileSync } from "node:fs";
/**
 * Per-turn diff = terminal translation of cc-haha's per-file review with
 * whole-round undoable diff. Pure stdlib LCS diff + pager-style paging.
 */

export type ChangeType = "added" | "removed" | "unchanged";

export interface DiffLine {
  type: ChangeType;
  content: string;
  a?: number;
  b?: number;
}

export interface DiffResult {
  aTitle: string;
  bTitle: string;
  lines: DiffLine[];
  added: number;
  removed: number;
  /** Flattened text for piping to a pager. */
  unified: string;
}

/** Longest-common-subsequence diff between two line arrays (stable, O(n*m) memory-friendly). */
export function diffLines(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  if ((n + 1) * (m + 1) > 4_000_000) throw new RangeError("Diff too large for in-memory comparison");
  // Row-major LCS lengths.
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: "unchanged", content: a[i], a: i + 1, b: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: "removed", content: a[i], a: i + 1 });
      i += 1;
    } else {
      out.push({ type: "added", content: b[j], b: j + 1 });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ type: "removed", content: a[i], a: i + 1 });
    i += 1;
  }
  while (j < m) {
    out.push({ type: "added", content: b[j], b: j + 1 });
    j += 1;
  }
  return out;
}

export interface DiffParams {
  before: string | string[];
  after: string | string[];
  aTitle?: string;
  bTitle?: string;
}

export function makeDiff(params: DiffParams): DiffResult {
  const toLines = (value: string | string[]): string[] => {
    if (typeof value !== "string") return value;
    if (!value) return [];
    const lines = value.split("\n");
    if (value.endsWith("\n")) lines.pop();
    return lines;
  };
  const before = toLines(params.before);
  const after = toLines(params.after);
  const lines = diffLines(before, after);
  const added = lines.filter((l) => l.type === "added").length;
  const removed = lines.filter((l) => l.type === "removed").length;
  const unified = [
    `--- ${params.aTitle ?? "before"}`,
    `+++ ${params.bTitle ?? "after"}`,
    ...lines.map((l) => `${MARK[l.type]}${l.content}`),
  ].join("\n");
  return {
    aTitle: params.aTitle ?? "before",
    bTitle: params.bTitle ?? "after",
    lines,
    added,
    removed,
    unified,
  };
}

export interface PageOpts {
  pageSize?: number;
}

export interface Page {
  title: string;
  lines: DiffLine[];
  number: number;
  total: number;
}

export function paginate(diff: DiffResult, opts: PageOpts = {}): Page[] {
  const pageSize = opts.pageSize ?? 40;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new RangeError("Invalid page size");
  const pages: Page[] = [];
  let cursor = 0;
  let number = 1;
  while (cursor < diff.lines.length) {
    const slice = diff.lines.slice(cursor, cursor + pageSize);
    pages.push({
      title: `${diff.aTitle} → ${diff.bTitle}`,
      lines: slice,
      number,
      total: 0,
    });
    cursor += pageSize;
    number += 1;
  }
  pages.forEach((p) => (p.total = number - 1));
  return pages.length ? pages : [{ title: `${diff.aTitle} → ${diff.bTitle}`, lines: [], number: 1, total: 1 }];
}

const MARK: Record<ChangeType, string> = { added: "+", removed: "-", unchanged: " " };

export function formatPage(page: Page): string {
  const header = `─── diff · page ${page.number}/${page.total} (${page.title}) ───`;
  const rows = page.lines.map((l) => `${MARK[l.type]} ${l.content}`);
  return [header, "", ...rows].join("\n");
}

export function formatDiff(diff: DiffResult): string {
  return [
    `─── diff · +${diff.added} -${diff.removed} (${diff.aTitle} → ${diff.bTitle}) ───`,
    "",
    diff.unified,
  ].join("\n");
}

/**
 * Reads a unified diff file back into a DiffResult. Accepts both the plain
 * `--- `/`+++ ` form (the `unified` field of makeDiff) and the `─── diff ───`
 * wrapped form (formatDiff output), parsing the titles off the header pair.
 */
export function readDiffFile(path: string, opts: { aTitle?: string; bTitle?: string } = {}): DiffResult {
  const raw = readFileSync(path, "utf8").replace(/^───.*\n\n/, "");
  const rows = raw.split("\n");
  const lines: DiffLine[] = [];
  let aTitle = opts.aTitle ?? "before";
  let bTitle = opts.bTitle ?? "after";
  let inHunk = false;
  let files = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.startsWith("diff --git ")) { inHunk = false; continue; }
    if (!inHunk && row.startsWith("--- ") && rows[i + 1]?.startsWith("+++ ")) {
      if (++files === 1) {
        aTitle = opts.aTitle ?? row.slice(4);
        bTitle = opts.bTitle ?? rows[i + 1]!.slice(4);
      }
      i++;
      inHunk = true;
      continue;
    }
    if (row.startsWith("@@ ")) { inHunk = true; continue; }
    if (!inHunk || !/^[+ -]/.test(row)) continue;
    lines.push({ type: row[0] === "+" ? "added" : row[0] === "-" ? "removed" : "unchanged", content: row.slice(1) });
  }
  return { aTitle, bTitle, lines, added: lines.filter(l => l.type === "added").length,
    removed: lines.filter(l => l.type === "removed").length, unified: raw };
}
