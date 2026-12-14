import { describe, expect, it } from "bun:test";
import {
  defaultBranch,
  nextIndex,
  sanitizeBranch,
  typeBranch,
  typeChunk,
} from "../herdr-plugin/office/src/hire.mjs";

describe("typeBranch", () => {
  it("accepts letters, digits and branch separators", () => {
    for (const key of "Az09._/-") {
      expect(typeBranch("fix", key)).toBe(`fix${key}`);
    }
  });

  it("turns a space into a hyphen", () => {
    expect(typeBranch("fix", " ")).toBe("fix-");
  });

  it("drops characters outside the allowlist", () => {
    for (const key of ":~^?*[\\@\t") {
      expect(typeBranch("fix", key)).toBe("fix");
    }
  });

  it("removes one character for either backspace code", () => {
    expect(typeBranch("fix", "\x7f")).toBe("fi");
    expect(typeBranch("fix", "\b")).toBe("fi");
  });

  it("allows the last character up to max and rejects the next", () => {
    expect(typeBranch("fi", "x", 3)).toBe("fix");
    expect(typeBranch("fix", "y", 3)).toBe("fix");
  });
});

describe("typeChunk", () => {
  it("ignores the entire escape sequence for an arrow key", () => {
    expect(typeChunk("fix", "\x1b[A")).toEqual({ branch: "fix", done: false });
  });

  it("stops at the first carriage return or newline", () => {
    for (const chunk of ["ui\rmore\ntext", "ui\nmore\rtext"]) {
      expect(typeChunk("fix/", chunk)).toEqual({ branch: "fix/ui", done: true });
    }
  });

  it("applies each pasted character to the current branch", () => {
    expect(typeChunk("fix/", "ui? bux\bg")).toEqual({ branch: "fix/ui-bug", done: false });
  });

  it("applies the length limit during a paste", () => {
    expect(typeChunk("fi", "xyz", 3)).toEqual({ branch: "fix", done: false });
  });
});

describe("sanitizeBranch", () => {
  it("collapses repeated dots and slashes", () => {
    expect(sanitizeBranch("fix//v1..2///a...b")).toBe("fix/v1.2/a.b");
  });

  it("strips leading dots, slashes and hyphens", () => {
    expect(sanitizeBranch("./-fix/ui")).toBe("fix/ui");
  });

  it("strips trailing dots and slashes", () => {
    expect(sanitizeBranch("fix/ui./")).toBe("fix/ui");
  });

  it("removes a .lock suffix only at the end", () => {
    expect(sanitizeBranch("fix/ui.lock")).toBe("fix/ui");
    expect(sanitizeBranch("fix/ui.locked")).toBe("fix/ui.locked");
  });

  it("truncates the cleaned name to max", () => {
    expect(sanitizeBranch("-fix//ui-next", 6)).toBe("fix/ui");
  });

  it("does not end in a separator or .lock after truncating", () => {
    expect(sanitizeBranch("a".repeat(79) + "/bb")).toBe("a".repeat(79));
    expect(sanitizeBranch("foo/.lock")).toBe("foo");
  });
});

describe("defaultBranch", () => {
  it("formats the agent kind and zero-padded local month, day, hour and minute", () => {
    const now = new Date(2026, 1, 3, 4, 5);
    expect(defaultBranch("codex", now)).toBe("office/codex-0203-0405");
  });
});

describe("nextIndex", () => {
  it("moves by one cell horizontally and one row vertically", () => {
    expect(nextIndex(1, 1, 0, 3, 5)).toBe(2);
    expect(nextIndex(1, 0, 1, 3, 5)).toBe(4);
  });

  it("stays at the first cell when moving left or up", () => {
    expect(nextIndex(0, -1, 0, 3, 5)).toBe(0);
    expect(nextIndex(0, 0, -1, 3, 5)).toBe(0);
  });

  it("stays put when a move would pass the last visible cell", () => {
    expect(nextIndex(4, 1, 0, 3, 5)).toBe(4);
    expect(nextIndex(2, 0, 1, 3, 5)).toBe(2);
  });

  it("returns zero when there are no visible cells", () => {
    expect(nextIndex(2, 1, 0, 3, 0)).toBe(0);
    expect(nextIndex(2, 1, 0, 3, -1)).toBe(0);
  });
});
