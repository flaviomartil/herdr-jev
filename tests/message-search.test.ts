import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findExactMessage, formatSearchHits, searchHistory, type MessageScope } from "../src/orchestration/message-search.js";

function writeMsgs(dir: string, lines: Record<string, unknown>[]): void {
  const target = join(dir, "messages", "turns.jsonl");
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

describe("exact-message search", () => {
  test("findExactMessage finds a message by exact substring", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      writeMsgs(dir, [
        { id: "1", scope: "turn", message: "Deploy succeeded on prod", ms: 10 },
        { id: "2", scope: "tool", message: "Deploy started on prod", ms: 5 },
        { id: "3", scope: "turn", message: "Rolling back", ms: 15 },
      ]);
      const hits = findExactMessage("Deploy started", { scope: "all" }, dir);
      expect(hits.length).toBe(1);
      expect(hits[0].messageId).toBe("2");
      expect(hits[0].scope).toBe("tool");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("matches decoded message text containing quotes and ignores metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      writeMsgs(dir, [
        { id: "quoted", message: 'disse "olá"' },
        { id: "metadata", note: 'disse "olá"', message: "outro texto" },
        { id: "object", message: { text: 'disse "olá"' } },
      ]);
      expect(findExactMessage('disse "olá"', {}, dir).map(hit => hit.messageId)).toEqual(["quoted", "object"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("findExactMessage honours scope and limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      writeMsgs(dir, [
        { id: "1", scope: "turn", message: "Deploy succeeded on prod", ms: 10 },
        { id: "2", scope: "tool", message: "Deploy started on prod", ms: 5 },
      ]);
      const turns = findExactMessage("Deploy", { scope: "turn" }, dir);
      expect(turns.length).toBe(1);
      expect(turns.every((h) => h.scope === "turn")).toBe(true);
      const limited = findExactMessage("Deploy", { limit: 1 }, dir);
      expect(limited.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("case-insensitive by default; wholeWord respects boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      writeMsgs(dir, [{ id: "1", message: "Category 42 is ready" }]);
      const loose = findExactMessage("category", {}, dir);
      expect(loose.length).toBe(1);
      const whole = findExactMessage("4", { wholeWord: true }, dir);
      expect(whole.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formatSearchHits renders header and hits", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      writeMsgs(dir, [{ id: "1", message: "ping" }]);
      const hits = findExactMessage("ping", {}, dir);
      const text = formatSearchHits(hits);
      expect(text).toContain("Exact message:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty query returns no hits", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      writeMsgs(dir, [{ id: "1", message: "hello" }]);
      expect(findExactMessage("", {}, dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("searchHistory returns an empty list when the index file does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      expect(searchHistory("hello", { path: join(dir, "index.db") })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("searchHistory still throws for an invalid limit when the index file does not exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      expect(() => searchHistory("hello", { path: join(dir, "index.db"), limit: 0 })).toThrow("Limit must be 1–200");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("jsonl under subdirectories is found recursively", () => {
    const dir = mkdtempSync(join(tmpdir(), "search-"));
    try {
      const nested = join(dir, "messages", "nested");
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, "turns.jsonl"), JSON.stringify({ id: "1", message: "nested hit" }));
      const hits = findExactMessage("nested hit", {}, dir);
      expect(hits.length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("explicit turn scope includes messages with the default scope", () => {
  const dir = mkdtempSync(join(tmpdir(), "search-"));
  try {
    writeMsgs(dir, [{ id: "legacy", message: "matched" }]);
    expect(findExactMessage("matched", { scope: "turn" }, dir)).toMatchObject([{ messageId: "legacy", scope: "turn" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a limit returns the chronological prefix across files", () => {
  const dir = mkdtempSync(join(tmpdir(), "search-"));
  try {
    writeMsgs(dir, [{ id: "new", message: "matched", ms: 20 }]);
    writeFileSync(join(dir, "messages", "z.jsonl"), JSON.stringify({ id: "old", message: "matched", ms: 10 }));
    expect(findExactMessage("matched", { limit: 1 }, dir).map(hit => hit.messageId)).toEqual(["old"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps a long match in the snippet and marks only omitted text", () => {
  const dir = mkdtempSync(join(tmpdir(), "search-"));
  try {
    const query = "word".repeat(20);
    writeMsgs(dir, [{ message: query }, { message: "match and its context" }]);
    expect(findExactMessage(query, {}, dir)[0]?.snippet).toBe(query);
    expect(findExactMessage("match", { wholeWord: true }, dir)[0]?.snippet).toBe("match and its context");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
