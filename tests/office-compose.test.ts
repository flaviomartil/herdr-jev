import { describe, expect, it } from "bun:test";
import {
  broadcastTargets,
  cleanPrompt,
  describeTargets,
  MAX_PROMPT,
  typePromptChunk,
  wrapField,
} from "../herdr-plugin/office/src/compose.mjs";

describe("typePromptChunk", () => {
  it("ignores an empty chunk", () => {
    expect(typePromptChunk("fix it", "")).toEqual({ text: "fix it", done: false });
  });

  it("ignores the entire escape sequence for an arrow key", () => {
    for (const chunk of ["\x1b[A", "\x1b[D", "\x1b"]) {
      expect(typePromptChunk("fix it", chunk)).toEqual({ text: "fix it", done: false });
    }
  });

  it("removes one character for either backspace code", () => {
    expect(typePromptChunk("fix it", "\x7f")).toEqual({ text: "fix i", done: false });
    expect(typePromptChunk("fix it", "\b")).toEqual({ text: "fix i", done: false });
  });

  it("clears the field on ctrl-u", () => {
    expect(typePromptChunk("fix the tests", "\x15")).toEqual({ text: "", done: false });
  });

  it("deletes the last word on ctrl-w", () => {
    expect(typePromptChunk("fix the tests", "\x17")).toEqual({ text: "fix the", done: false });
    expect(typePromptChunk("fix the ", "\x17")).toEqual({ text: "fix", done: false });
  });

  it("stops at the first carriage return or newline", () => {
    for (const chunk of [" it\rmore\ntext", " it\nmore\rtext"]) {
      expect(typePromptChunk("fix", chunk)).toEqual({ text: "fix it", done: true });
    }
  });

  it("reports done for a bare return", () => {
    expect(typePromptChunk("fix it", "\r")).toEqual({ text: "fix it", done: true });
  });

  it("collapses runs of whitespace, including tabs, to one space", () => {
    expect(typePromptChunk("", "fix  \t the\t\ttests")).toEqual({
      text: "fix the tests",
      done: false,
    });
  });

  it("keeps a trailing space while typing", () => {
    expect(typePromptChunk("fix", " ")).toEqual({ text: "fix ", done: false });
    expect(typePromptChunk("", "fix the ")).toEqual({ text: "fix the ", done: false });
  });

  it("never grows the field past max", () => {
    expect(typePromptChunk("fi", "xyz", 3)).toEqual({ text: "fix", done: false });
    expect(typePromptChunk("fix", "y", 3)).toEqual({ text: "fix", done: false });
  });

  it("caps a paste at MAX_PROMPT by default", () => {
    expect(MAX_PROMPT).toBe(400);
    const { text } = typePromptChunk("", "a".repeat(MAX_PROMPT + 50));
    expect(text.length).toBe(MAX_PROMPT);
  });
});

describe("cleanPrompt", () => {
  it("trims and collapses whitespace", () => {
    expect(cleanPrompt("  fix \t the\n\ntests  ")).toBe("fix the tests");
  });

  it("caps the result at max", () => {
    expect(cleanPrompt("fix the tests", 7)).toBe("fix the");
    expect(cleanPrompt("a".repeat(MAX_PROMPT + 50)).length).toBe(MAX_PROMPT);
  });

  it("gives an empty string for blank input", () => {
    expect(cleanPrompt("")).toBe("");
    expect(cleanPrompt(" \t\n ")).toBe("");
    expect(cleanPrompt(undefined)).toBe("");
  });
});

describe("wrapField", () => {
  it("wraps on spaces", () => {
    expect(wrapField("fix the tests", 7)).toEqual(["fix the", "tests"]);
  });

  it("hard-breaks a word wider than cols", () => {
    expect(wrapField("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });

  it("returns at most lines rows and keeps the last ones", () => {
    expect(wrapField("one two three four", 5, 2)).toEqual(["three", "four"]);
    expect(wrapField("abcdefghij", 4, 1)).toEqual(["ij"]);
  });

  it("treats cols below 1 as 1", () => {
    expect(wrapField("ab", 0)).toEqual(["a", "b"]);
    expect(wrapField("ab", -3)).toEqual(["a", "b"]);
  });
});

describe("broadcastTargets", () => {
  it("sends to idle, done and unknown, and counts blocked and working as skipped", () => {
    const people = [
      { id: "a", status: "idle" },
      { id: "b", status: "done" },
      { id: "c", status: "unknown" },
      { id: "d", status: "blocked" },
      { id: "e", status: "working" },
      { id: "f", status: "working" },
    ];
    const { to, skipped } = broadcastTargets(people);
    expect(to.map((p) => p.id)).toEqual(["a", "b", "c"]);
    expect(skipped).toEqual({ blocked: 1, working: 2 });
  });

  it("gives empty results for input that is not an array", () => {
    for (const input of [undefined, null, "idle", { status: "idle" }]) {
      expect(broadcastTargets(input)).toEqual({ to: [], skipped: { blocked: 0, working: 0 } });
    }
  });
});

describe("describeTargets", () => {
  it("says nobody is free when there are no targets", () => {
    expect(describeTargets([], 80)).toBe("nobody is free to take this right now");
  });

  it("names one person, falling back to the id", () => {
    expect(describeTargets([{ name: "ana" }], 80)).toBe("ana");
    expect(describeTargets([{ id: "w1" }], 80)).toBe("w1");
  });

  it("joins two names with and", () => {
    expect(describeTargets([{ name: "a" }, { name: "b" }], 80)).toBe("a and b");
  });

  it("names as many as fit and counts the rest", () => {
    const to = [{ name: "ana" }, { name: "bo" }, { name: "cy" }, { name: "dee" }];
    expect(describeTargets(to, 80)).toBe("ana, bo, cy and dee");
    expect(describeTargets(to, 18)).toBe("ana, bo and 2 more");
  });

  it("falls back to N people when no shortened list fits cols", () => {
    const to = [{ name: "alexandra" }, { name: "bartholomew" }];
    expect(describeTargets(to, 10)).toBe("2 people");
  });
});
