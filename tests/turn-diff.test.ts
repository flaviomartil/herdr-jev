import { describe, expect, test } from "bun:test";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diffLines, formatDiff, formatPage, makeDiff, paginate, readDiffFile } from "../src/orchestration/turn-diff.js";

describe("per-turn diff", () => {
  test("normalizes empty files and final newlines while preserving blank lines", () => {
    expect(makeDiff({ before: "", after: "" }).lines).toEqual([]);
    expect(makeDiff({ before: "", after: "hello\n" })).toMatchObject({ added: 1, removed: 0, lines: [{ type: "added", content: "hello", b: 1 }] });
    expect(makeDiff({ before: "hello\n", after: "" })).toMatchObject({ added: 0, removed: 1 });
    expect(makeDiff({ before: "hello", after: "hello\n" })).toMatchObject({ added: 0, removed: 0 });
    expect(makeDiff({ before: "", after: "\n\n" }).lines.map(line => line.content)).toEqual(["", ""]);
    expect(makeDiff({ before: "a\n\nb\n", after: ["a", "", "b"] })).toMatchObject({ added: 0, removed: 0 });
  });
  test("diffLines computes added/removed/unchanged", () => {
    const lines = diffLines(["a", "b", "c"], ["a", "x", "c", "d"]);
    const added = lines.filter((l) => l.type === "added").length;
    const removed = lines.filter((l) => l.type === "removed").length;
    expect(added).toBeGreaterThanOrEqual(2); // x, d
    expect(removed).toBeGreaterThanOrEqual(1); // b
  });

  test("makeDiff strings and titles", () => {
    const diff = makeDiff({ before: "foo\nbar", after: "foo\nbaz", aTitle: "a", bTitle: "b" });
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    const text = formatDiff(diff);
    expect(text).toContain("foo");
    expect(text).toContain("→");
  });

  test("paginate splits into numbered pages", () => {
    const diff = makeDiff({ before: Array.from({ length: 100 }, (_, i) => `a${i}`), after: "" });
    const pages = paginate(diff, { pageSize: 40 });
    expect(pages.length).toBeGreaterThan(1);
    expect(pages[0].number).toBe(1);
    const text = formatPage(pages[0]);
    expect(text).toContain("page 1");
  });

  test("empty diff has no added/removed", () => {
    const diff = makeDiff({ before: "same", after: "same" });
    expect(diff.added).toBe(0);
    expect(diff.removed).toBe(0);
  });

  test("readDiffFile parses a plain unified file", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const p = path.join(os.tmpdir(), `read-diff-${Date.now()}.diff`);
    const content = "--- foo\n+++ bar\n a\n+b\n-c\n";
    fs.writeFileSync(p, content);
    const diff = readDiffFile(p, { aTitle: "foo", bTitle: "bar" });
    expect(diff.added).toBe(1);
    expect(diff.removed).toBe(1);
    fs.unlinkSync(p);
  });

  test("readDiffFile round-trips formatDiff output", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const p = path.join(os.tmpdir(), `read-diff-rt-${Date.now()}.diff`);
    const diff = makeDiff({ before: "a\nb\nc", after: "a\nx\nc", aTitle: "before", bTitle: "after" });
    fs.writeFileSync(p, formatDiff(diff));
    const parsed = readDiffFile(p);
    expect(parsed.aTitle).toBe("before");
    expect(parsed.bTitle).toBe("after");
    expect(parsed.added).toBe(1);
    expect(parsed.removed).toBe(1);
    fs.unlinkSync(p);
  });
});
