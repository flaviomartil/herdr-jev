import { describe, expect, test } from "bun:test";
import { summarizeChildStop, summarizeStall, summarySignature } from "../src/herdr/child-summary.js";

const APPROVAL_BOX = [
  "● I'll run the migration now.",
  "",
  "╭──────────────────────────────────────────────────╮",
  "│ Bash command                                     │",
  "│   rm -rf node_modules                            │",
  "│   Remove node modules                            │",
  "│ Do you want to proceed?                          │",
  "│ ❯ 1. Yes                                         │",
  "│   2. Yes, and don't ask again for rm commands    │",
  "│   3. No, and tell Claude what to do differently  │",
  "╰──────────────────────────────────────────────────╯",
  "",
].join("\n");

describe("summarizeChildStop", () => {
  test("reads an approval prompt with its command and numbered options", () => {
    const summary = summarizeChildStop({ text: APPROVAL_BOX, nativeState: "blocked", detectionRule: "bash_permission_prompt" });
    expect(summary?.state).toBe("approval");
    expect(summary?.reason).toBe("Waiting for approval: Do you want to proceed?");
    expect(summary?.text).toBe("Bash command\nrm -rf node_modules\nRemove node modules\nDo you want to proceed?");
    expect(summary?.options).toEqual(["Yes", "Yes, and don't ask again for rm commands", "No, and tell Claude what to do differently"]);
  });

  test("reads a question dialog with options and the literal question", () => {
    const text = [
      "● I found two migration paths.",
      "Which database should the new service use?",
      "  1. PostgreSQL",
      "  2. SQLite",
      "Enter to select · Esc to cancel",
    ].join("\n");
    const summary = summarizeChildStop({ text, nativeState: "blocked" });
    expect(summary?.state).toBe("question");
    expect(summary?.text).toContain("Which database should the new service use?");
    expect(summary?.reason).toBe("Asks: Which database should the new service use?");
    expect(summary?.options).toEqual(["PostgreSQL", "SQLite"]);
  });

  test("reads a yes or no prompt as an approval with yes and no options", () => {
    const summary = summarizeChildStop({ text: "Overwrite config.yml? (y/n)", nativeState: "blocked" });
    expect(summary?.state).toBe("approval");
    expect(summary?.options).toEqual(["yes", "no"]);
    expect(summary?.text).toContain("Overwrite config.yml?");
  });

  test("uses the detection rule to tell approvals from questions", () => {
    const summary = summarizeChildStop({ text: "Proceed with the change\n❯ 1. Go\n  2. Stop", nativeState: "blocked", detectionRule: "generic_permission_prompt" });
    expect(summary?.state).toBe("approval");
    expect(summary?.options).toEqual(["Go", "Stop"]);
  });

  test("a blocked child with no readable prompt is a question with no invented text", () => {
    const summary = summarizeChildStop({ text: "", nativeState: "blocked" });
    expect(summary).toEqual({ state: "question", reason: "Blocked on an input prompt Herdr could not read", text: null, options: [] });
  });

  test("reads an API error from a child that went idle", () => {
    const text = [
      "● Running the test suite",
      '⎿ API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      "❯ ",
    ].join("\n");
    const summary = summarizeChildStop({ text, nativeState: "idle" });
    expect(summary?.state).toBe("error");
    expect(summary?.reason).toContain("Stopped on an error: ⎿ API Error: 529");
    expect(summary?.text).toContain("overloaded_error");
  });

  test("a blocked child with only an error on screen is an error", () => {
    const summary = summarizeChildStop({ text: "Traceback (most recent call last):\n  File \"x.py\", line 1\nValueError: bad", nativeState: "blocked" });
    expect(summary?.state).toBe("error");
  });

  test("reads a finished turn and keeps the final message", () => {
    const text = ["● Implemented the retry logic and all 12 tests pass.", "", "❯ "].join("\n");
    const summary = summarizeChildStop({ text, nativeState: "done" });
    expect(summary?.state).toBe("done");
    expect(summary?.text).toBe("Implemented the retry logic and all 12 tests pass.");
    expect(summary?.reason).toBe("Finished its turn: Implemented the retry logic and all 12 tests pass.");
    expect(summary?.options).toEqual([]);
  });

  test("a child that ends its turn with a question is asking it", () => {
    const text = ["● I could not find the config file.", "Should I create a new one with defaults?", "❯ "].join("\n");
    const summary = summarizeChildStop({ text, nativeState: "done" });
    expect(summary?.state).toBe("question");
    expect(summary?.text).toBe("I could not find the config file.\nShould I create a new one with defaults?");
    expect(summary?.reason).toBe("Asks: Should I create a new one with defaults?");
  });

  test("prose about rate limits is not an error", () => {
    const text = ["● Added the rate limit middleware and its tests.", "❯ "].join("\n");
    expect(summarizeChildStop({ text, nativeState: "done" })?.state).toBe("done");
    const real = ["● Working", "Usage limit reached, try again at 5pm", "❯ "].join("\n");
    expect(summarizeChildStop({ text: real, nativeState: "idle" })?.state).toBe("error");
  });

  test("a finished turn that lists fixed permissions is done, not an approval", () => {
    const text = ["● Summary:", "1. Fixed file permissions on deploy.sh", "2. Added tests"].join("\n");
    for (const nativeState of ["done", "idle"]) {
      for (const withPrompt of [text, `${text}\n❯ `]) {
        const summary = summarizeChildStop({ text: withPrompt, nativeState });
        expect(summary?.state).toBe("done");
        expect(summary?.options).toEqual([]);
      }
    }
  });

  test("an old error quoted earlier in a finished turn is not an error", () => {
    const text = ["● The first run printed:", "Error: ENOENT foo.json", "I created the file and all 12 tests pass.", "❯ "].join("\n");
    for (const nativeState of ["done", "idle"]) {
      expect(summarizeChildStop({ text, nativeState })?.state).toBe("done");
    }
    const stopped = ["● Running", "Error: ENOENT foo.json", "❯ "].join("\n");
    expect(summarizeChildStop({ text: stopped, nativeState: "idle" })?.state).toBe("error");
  });

  test("a stopped child is an approval only when a question sits directly above the option list that ends the output", () => {
    const real = ["● Cleaning up.", "Do you want to proceed?", "❯ 1. Yes", "  2. No, and tell Claude what to do differently", "Enter to select · Esc to cancel"].join("\n");
    const summary = summarizeChildStop({ text: real, nativeState: "idle" });
    expect(summary?.state).toBe("approval");
    expect(summary?.options).toEqual(["Yes", "No, and tell Claude what to do differently"]);
    expect(summarizeChildStop({ text: "● Overwrite config.yml? (y/n)\n❯ ", nativeState: "idle" })?.state).toBe("approval");

    const buried = ["Do you want to proceed?", "  1. Yes", "  2. No", "● I stopped there and wrote this note about the options."].join("\n");
    expect(summarizeChildStop({ text: buried, nativeState: "done" })?.state).not.toBe("approval");

    const separated = ["Do you want to proceed?", "(details are in the log above)", "  1. Yes", "  2. No"].join("\n");
    expect(summarizeChildStop({ text: separated, nativeState: "done" })?.state).toBe("question");
  });

  test("bare approval words count only while the child is blocked", () => {
    const text = ["● Plan ready.", "Approve the plan to continue?", "  1. Go", "  2. Stop"].join("\n");
    expect(summarizeChildStop({ text, nativeState: "blocked" })?.state).toBe("approval");
    expect(summarizeChildStop({ text, nativeState: "idle" })?.state).toBe("question");
  });

  test("an unknown state with no strong signal reports nothing", () => {
    expect(summarizeChildStop({ text: "booting agent", nativeState: "unknown" })).toBeNull();
    expect(summarizeChildStop({ text: "booting agent", nativeState: "working" })).toBeNull();
  });

  test("secrets in the pane never reach the summary", () => {
    const fakeKey = ["sk", "abcdef0123456789abcdef0123456789"].join("-");
    const text = ["● Which key should I use?", `api_key=${fakeKey}`, "Which environment is this for?"].join("\n");
    const summary = summarizeChildStop({ text, nativeState: "blocked" });
    expect(JSON.stringify(summary)).not.toContain("sk-abcdef");
  });

  test("bounds long text and option lists", () => {
    const options = Array.from({ length: 14 }, (_, index) => `${index + 1}. Option number ${index + 1} ${"x".repeat(200)}`);
    const text = ["Pick one?", ...options].join("\n");
    const summary = summarizeChildStop({ text, nativeState: "blocked" });
    expect(summary?.options.length).toBeLessThanOrEqual(8);
    for (const option of summary?.options ?? []) expect(option.length).toBeLessThanOrEqual(120);
    expect((summary?.text ?? "").length).toBeLessThanOrEqual(700);
  });
});

describe("summarySignature", () => {
  test("is stable for the same stop and ignores elapsed timers", () => {
    const first = summarizeChildStop({ text: "● Waited 12s\nWhich branch should I use?", nativeState: "blocked" })!;
    const second = summarizeChildStop({ text: "● Waited 45s\nWhich branch should I use?", nativeState: "blocked" })!;
    expect(summarySignature(first)).toBe(summarySignature(second));
  });

  test("differs for a different question or state", () => {
    const question = summarizeChildStop({ text: "Which branch should I use?", nativeState: "blocked" })!;
    const other = summarizeChildStop({ text: "Which remote should I use?", nativeState: "blocked" })!;
    expect(summarySignature(question)).not.toBe(summarySignature(other));
    const done = summarizeChildStop({ text: "● All done", nativeState: "done" })!;
    expect(summarySignature(done)).not.toBe(summarySignature(question));
  });
});

describe("summarizeStall", () => {
  test("states the unchanged minutes and the last visible line", () => {
    const summary = summarizeStall("● Running the long migration\n✻ Working… (3m 12s · esc to interrupt)", 20);
    expect(summary.state).toBe("stalled");
    expect(summary.reason).toBe("Still working but the pane has not changed for 20 min");
    expect(summary.text).toBe("Running the long migration");
    expect(summary.options).toEqual([]);
  });
});
