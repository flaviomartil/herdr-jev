import { describe, expect, test } from "bun:test";
import {
  stripAnsi,
  width,
  sanitize,
  truncate,
  padEnd,
  center,
  formatDuration,
} from "../herdr-plugin/office/src/text.mjs";

describe("stripAnsi", () => {
  test("removes SGR sequences", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m")).toBe("red");
  });
});

describe("width", () => {
  test("counts ASCII cells", () => {
    expect(width("ab")).toBe(2);
  });

  test("ignores ANSI sequences", () => {
    expect(width("\x1b[31mab\x1b[0m")).toBe(2);
  });

  test("counts CJK and emoji as two cells each", () => {
    expect(width("\u754c")).toBe(2);
    expect(width("\u{1f600}")).toBe(2);
  });

  test("ignores combining marks", () => {
    expect(width("e\u0301")).toBe(1);
  });
});

describe("sanitize", () => {
  test("replaces control characters with spaces", () => {
    expect(sanitize("a\x00b\x7fc")).toBe("a b c");
  });

  test("drops arrows, symbols and emoji", () => {
    expect(sanitize("a\u2190\u2605\u2bff\u{1f600}b")).toBe("ab");
  });

  test("collapses and trims whitespace", () => {
    expect(sanitize(" alpha\t\n beta ")).toBe("alpha beta");
  });

  test("removes ANSI sequences", () => {
    expect(sanitize("\x1b[31mred\x1b[0m")).toBe("red");
  });
});

describe("truncate", () => {
  test("preserves strings that fit", () => {
    expect(truncate("abc", 3)).toBe("abc");
    expect(truncate("abc", 5)).toBe("abc");
  });

  test("adds an ellipsis within the requested width", () => {
    const result = truncate("abcdef", 4);
    expect(result).toBe("abc\u2026");
    expect(width(result)).toBeLessThanOrEqual(4);
  });

  test("returns an empty string for nonpositive widths", () => {
    expect(truncate("abc", 0)).toBe("");
    expect(truncate("abc", -1)).toBe("");
  });

  test("does not split wide glyphs or exceed the cell budget", () => {
    const input = "\u754c\u754c\u754c";
    expect(truncate(input, 2)).toBe("\u2026");
    expect(truncate(input, 3)).toBe("\u754c\u2026");
    for (const max of [1, 2, 3, 4, 5]) {
      expect(width(truncate(input, max))).toBeLessThanOrEqual(max);
    }
  });
});

describe("padEnd", () => {
  test("pads wide text on the right to the requested width", () => {
    const result = padEnd("\u754c", 5);
    expect(result).toBe("\u754c" + " ".repeat(3));
    expect(width(result)).toBe(5);
  });

  test("pads clipped wide text to the requested width", () => {
    expect(width(padEnd("\u754c\u754c\u754c", 4))).toBe(4);
  });
});

describe("center", () => {
  test("centers wide text with extra slack on the right", () => {
    const result = center("\u754c", 5);
    expect(result).toBe(" \u754c" + " ".repeat(2));
    expect(width(result)).toBe(5);
  });

  test("centers clipped text within the requested width", () => {
    expect(width(center("\u754c\u754c\u754c", 4))).toBe(4);
  });
});

describe("formatDuration", () => {
  test("returns an empty string for null", () => {
    expect(formatDuration(null)).toBe("");
  });

  test("returns an empty string for non-finite values", () => {
    expect(formatDuration(NaN)).toBe("");
    expect(formatDuration(Infinity, true)).toBe("");
    expect(formatDuration(NaN)).not.toContain("NaN");
  });

  test("formats seconds and minutes with padded seconds", () => {
    expect(formatDuration(5000)).toBe("5s");
    expect(formatDuration(65000)).toBe("1m05s");
  });

  test("omits seconds in reduced motion mode", () => {
    expect(formatDuration(65000, true)).toBe("1m");
  });

  test("formats hours with padded minutes", () => {
    expect(formatDuration(3700000)).toBe("1h01m");
    expect(formatDuration(3700000, true)).toBe("1h01m");
  });
});
