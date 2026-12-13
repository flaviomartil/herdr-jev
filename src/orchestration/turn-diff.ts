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
  const before = typeof params.before === "string" ? params.before.split("\n") : params.before;
  const after = typeof params.after === "string" ? params.after.split("\n") : params.after;
  const lines = diffLines(before, after);
  const added = lines.filter((l) => l.type === "added").length;
  const removed = lines.filter((l) => l.type === "removed").length;
  const unified = [
    `--- ${params.aTitle ?? "before"}`,
    `+++ ${params.bTitle ?? "after"}`,
    ...lines.map((l) => `${l.type === "added" ? "+" : l.type === "removed" ? "-" : " "} ${l.content}`),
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
  context?: number;
}

export interface Page {
  title: string;
  lines: DiffLine[];
  number: number;
  total: number;
}

/** Splits a diff into numbered pages; with context>0 unchanged lines are grouped into pages. */
export function paginate(diff: DiffResult, opts: PageOpts = {}): Page[] {
  const pageSize = opts.pageSize ?? 40;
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
  const raw = readFileSync(path, "utf8");
  const rawLines = raw.split("\n");

  let start = 0;
  let aTitle = opts.aTitle ?? "before";
  let bTitle = opts.bTitle ?? "after";

  // Skip `─── diff ─── (title → title)` box headers + any blank line after them.
  while (start < rawLines.length && rawLines[start].startsWith("───")) {
    start += 1;
    if (start < rawLines.length && rawLines[start].trim() === "") start += 1;
  }

  // Skip an optional `--- `/`+++ ` header pair (parse titles unless overridden).
  if (rawLines[start]?.startsWith("---") && rawLines[start + 1]?.startsWith("+++")) {
    aTitle = opts.aTitle ?? rawLines[start].slice(3).trim();
    bTitle = opts.bTitle ?? rawLines[start + 1].slice(3).trim();
    start += 2;
  }

  const lines: DiffLine[] = rawLines
    .slice(start)
    .filter((l: string) => l.length > 0)
    .map((l: string) => {
      const mark = l[0];
      const content = l.slice(1);
      if (mark === "+") return { type: "added", content, a: undefined, b: undefined };
      if (mark === "-") return { type: "removed", content, a: undefined, b: undefined };
      return { type: "unchanged", content, a: undefined, b: undefined };
    });

  const added = lines.filter((l) => l.type === "added").length;
  const removed = lines.filter((l) => l.type === "removed").length;
  const unified = [`--- ${aTitle}`, `+++ ${bTitle}`, ...lines.map((l) => `${MARK[l.type]} ${l.content}`)].join("\n");

  return { aTitle: aTitle, bTitle: bTitle, lines, added, removed, unified };
}
