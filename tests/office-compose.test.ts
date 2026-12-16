import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { renderFrame } from "../herdr-plugin/office/src/render.mjs";
import {
  broadcastTargets,
  cleanPrompt,
  describeTargets,
  MAX_PROMPT,
  typePromptChunk,
  wrapField,
} from "../herdr-plugin/office/src/compose.mjs";

it("keeps the draft and retries only peers known not to have received it", () => {
  const probe = spawnSync("node", ["--input-type=module", "-e", `
    import { EventEmitter } from "node:events";
    import { writeSync } from "node:fs";
    import { _testHooks } from "./office.mjs";
    const attempts = [];
    function launch(bin, args) {
      const handle = args.at(-2);
      const retry = attempts.some(attempt => attempt.at(-2) === handle);
      attempts.push(args);
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        if (handle === "missing" && !retry) {
          child.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" }));
          child.emit("close", -2);
          return;
        }
        child.pid = 123;
        if (handle === "busy" && !retry) {
          child.stderr.emit("data", JSON.stringify({ error: "Peer is working; read or wait before sending another turn" }));
          child.emit("close", 1);
        } else if (handle === "reserved" && !retry) {
          child.stderr.emit("data", JSON.stringify({ error: "Peer turn already reserved; inspect the existing peer before retrying" }));
          child.emit("close", 1);
        } else if (handle === "changed" && !retry) {
          child.stderr.emit("data", JSON.stringify({ error: "Peer pane identity changed" }));
          child.emit("close", 1);
        } else if (handle === "uncertain") {
          child.stderr.emit("data", JSON.stringify({ error: "Message acknowledgement uncertain (timeout)" }));
          child.emit("close", 1);
        } else child.emit("close", handle === "crashed" ? null : 0);
      });
      return child;
    }
    const to = ["ok", "missing", "busy", "uncertain", "crashed"].map(id => ({ id }));
    to.push({ id: "w1:p1", handle: "reserved" }, { id: "w1:p2", handle: "changed" });
    to.push({ id: "alias", handle: "ok" }, { id: "ok", handle: "renamed" });
    const draft = { scope: "all", to, text: "  check this  ", sending: true, confirm: true };
    const first = await _testHooks.deliverCompose(draft, "check this", launch);
    const second = await _testHooks.deliverCompose(first, "check this", launch);
    const success = await _testHooks.deliverCompose({ ...draft, to: [{ id: "single" }] }, "check this", launch);
    writeSync(1, JSON.stringify({ first, second, attempts, success }));
  `], {
    cwd: new URL("../herdr-plugin/office/", import.meta.url),
    env: { ...process.env, HERDR_OFFICE_TEST_UNIT: "1", HERDR_OFFICE_TEST_POLL: "0" },
    encoding: "utf8",
    timeout: 5000,
  });
  expect(probe.status, probe.stderr).toBe(0);
  const { first, second, attempts, success } = JSON.parse(probe.stdout);
  expect(first).toMatchObject({ text: "  check this  ", sending: false, confirm: false });
  expect(first.to).toEqual([{ id: "missing" }, { id: "busy" }, { id: "w1:p1", handle: "reserved" }, { id: "w1:p2", handle: "changed" }]);
  expect(first.error).toContain("uncertain");
  expect(second.to).toEqual([]);
  expect(second.error).toContain("crashed");
  expect(success).toBeNull();
  const panes: Record<string, string> = { reserved: "w1:p1", changed: "w1:p2" };
  expect(attempts).toEqual(["ok", "missing", "busy", "uncertain", "crashed", "reserved", "changed", "alias", "missing", "busy", "reserved", "changed", "single"]
    .map(id => ["peer-message", "--expected-pane-id", panes[id] ?? id, "--", id === "alias" ? "ok" : id, "check this"]));
  const { lines } = renderFrame({ size: { cols: 100, rows: 32 }, counts: {}, people: [], now: 1, compose: second });
  const frame = Bun.stripANSI(lines.join("\n"));
  expect(frame).toContain("check this");
  expect(frame).toContain("check delivery: uncertain, crashed");
  expect(frame).not.toContain("enter to send");
  expect(frame).not.toContain("enter to review");
});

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
