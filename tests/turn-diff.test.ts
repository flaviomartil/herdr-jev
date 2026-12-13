import { describe, expect, test } from "bun:test";
import { diffLines, formatDiff, formatPage, makeDiff, paginate } from "../src/orchestration/turn-diff.js";

describe("per-turn diff", () => {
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
});
