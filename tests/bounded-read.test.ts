import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoundedHead, readBoundedTail } from "../src/herdr/bounded-read.js";

let sandbox = "";

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "herdr-bounded-read-"));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe("readBoundedHead", () => {
  it("returns full content under the byte cap", () => {
    const path = join(sandbox, "head.txt");
    writeFileSync(path, "hello\nworld");
    expect(readBoundedHead(path, 11)).toBe("hello\nworld");
  });

  it("returns null when the file exceeds maxBytes", () => {
    const path = join(sandbox, "too-large.txt");
    writeFileSync(path, "12345");
    expect(readBoundedHead(path, 4)).toBeNull();
  });

  it("returns an empty string for an empty file", () => {
    const path = join(sandbox, "empty.txt");
    writeFileSync(path, "");
    expect(readBoundedHead(path, 10)).toBe("");
  });

  it("returns null for a symlink", () => {
    const target = join(sandbox, "target.txt");
    const link = join(sandbox, "link.txt");
    writeFileSync(target, "content");
    symlinkSync(target, link);
    expect(readBoundedHead(link, 20)).toBeNull();
  });

  it("returns null for a directory", () => {
    const path = join(sandbox, "directory");
    mkdirSync(path);
    expect(readBoundedHead(path, 20)).toBeNull();
  });

  it("returns null for a missing file", () => {
    expect(readBoundedHead(join(sandbox, "missing.txt"), 20)).toBeNull();
  });
});

describe("readBoundedTail", () => {
  it("returns the whole file when it is smaller than the cap", () => {
    const path = join(sandbox, "small.txt");
    writeFileSync(path, "one\ntwo\n");
    expect(readBoundedTail(path, 20)).toBe("one\ntwo\n");
  });

  it("returns only the last bytes and drops the partial first line", () => {
    const path = join(sandbox, "large.txt");
    writeFileSync(path, "first\nsecond\nthird\n");
    // The final 12 bytes are "cond\nthird\n"; tail drops that partial line.
    expect(readBoundedTail(path, 12)).toBe("third\n");
  });

  it("returns an empty string when the cap lands inside one long line", () => {
    const path = join(sandbox, "long-line.txt");
    writeFileSync(path, "abcdefghij");
    expect(readBoundedTail(path, 4)).toBe("");
  });

  it("returns an empty string for an empty file", () => {
    const path = join(sandbox, "empty.txt");
    writeFileSync(path, "");
    expect(readBoundedTail(path, 10)).toBe("");
  });

  it("returns null for a symlink", () => {
    const target = join(sandbox, "target.txt");
    const link = join(sandbox, "link.txt");
    writeFileSync(target, "content");
    symlinkSync(target, link);
    expect(readBoundedTail(link, 20)).toBeNull();
  });

  it("returns null for a missing file", () => {
    expect(readBoundedTail(join(sandbox, "missing.txt"), 20)).toBeNull();
  });
});
