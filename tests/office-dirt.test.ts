import { expect, test } from "bun:test";
import {
  countDirt,
  dirtArgs,
  dirtBadge,
  dirtWords,
  pile,
  readDirt,
} from "../herdr-plugin/office/src/dirt.mjs";

test("countDirt returns zero counts for empty output", () => {
  expect(countDirt("")).toEqual({ files: 0, conflicts: 0 });
});

test("countDirt counts one record per porcelain line", () => {
  expect(countDirt(" M modified.ts\n?? new.ts\nA  added.ts\nD  removed.ts")).toEqual({
    files: 4,
    conflicts: 0,
  });
});

test("countDirt counts every porcelain conflict state", () => {
  const states = ["UU", "AA", "DD", "AU", "UA", "DU", "UD"];
  const output = states.map((state, index) => `${state} conflicted-${index}.ts`).join("\n");
  expect(countDirt(output)).toEqual({ files: states.length, conflicts: states.length });
});

test("countDirt ignores short and malformed lines", () => {
  expect(countDirt("M\n??\nXX invalid.ts\n M\n  ")).toEqual({ files: 0, conflicts: 0 });
});

test("pile maps file count boundaries to steps zero through five", () => {
  expect(pile(0)).toBe(0);
  expect(pile(1)).toBe(1);
  expect(pile(2)).toBe(1);
  expect(pile(3)).toBe(2);
  expect(pile(5)).toBe(2);
  expect(pile(6)).toBe(3);
  expect(pile(10)).toBe(3);
  expect(pile(11)).toBe(4);
  expect(pile(20)).toBe(4);
  expect(pile(21)).toBe(5);
  expect(pile(100)).toBe(5);
});

test("dirtBadge is blank at zero and caps the displayed count", () => {
  expect(dirtBadge(0)).toBe("");
  expect(dirtBadge(12)).toBe("+12");
  expect(dirtBadge(1000)).toBe("+999");
});

test("dirtWords describes missing, clean, changed, and conflicted data", () => {
  expect(dirtWords(null)).toBeNull();
  expect(dirtWords({})).toBeNull();
  expect(dirtWords({ files: 0, conflicts: 0 })).toBe("nothing uncommitted");
  expect(dirtWords({ files: 3, conflicts: 0 })).toBe("3 uncommitted");
  expect(dirtWords({ files: 3, conflicts: 1 })).toBe("3 uncommitted · 1 conflicted");
});

test("dirtArgs pins the safe git status flags", () => {
  const args = dirtArgs("/checkout");
  expect(args).toContain("--no-optional-locks");
  expect(args).toContain("core.fsmonitor=false");
  expect(args).toContain("--porcelain=v1");
});

test("readDirt resolves null on an exec error with no output", async () => {
  const result = await readDirt("/checkout", {
    exec: (_git, _args, _options, callback) => callback(new Error("git failed"), ""),
  });
  expect(result).toBeNull();
});

test("readDirt counts output from the fake exec callback", async () => {
  let receivedArgs: string[] = [];
  const result = await readDirt("/checkout", {
    exec: (_git, args, _options, callback) => {
      receivedArgs = args;
      callback(null, " M changed.ts\nUU conflict.ts");
    },
  });
  expect(receivedArgs).toContain("--porcelain=v1");
  expect(result).toEqual({ files: 2, conflicts: 1 });
});
