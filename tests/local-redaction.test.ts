import { describe, expect, it } from "bun:test";
import { containsSecret, maskSecrets } from "../src/harness/backend/local/redaction.js";
import { trimTrailingReplacement } from "../src/harness/backend/local/review-report.js";

const BUDGET_MS = 1_500;
const CREDENTIAL = ["abcdefghijklmnop", "1234"].join("");

function elapsed(action: () => unknown): number {
  const started = performance.now();
  action();
  return performance.now() - started;
}

describe("redaction patterns", () => {
  it("masks a header or assignment after blank lines and indentation", () => {
    const text = "\n\n  Authorization: Basic dXNlcjpwYXNz\n\t\nCookie: session=abc\n   API_TOKEN = value-1234\nnote";
    const masked = maskSecrets(text);
    expect(masked).not.toContain("dXNlcjpwYXNz");
    expect(masked).not.toContain("session=abc");
    expect(masked).not.toContain("value-1234");
    expect(masked).toContain("note");
    expect(containsSecret(text)).toBe(true);
  });

  it("masks a header whose value starts on the next line", () => {
    expect(maskSecrets(`Authorization:\nBearer ${CREDENTIAL}`)).not.toContain(CREDENTIAL);
  });

  it("keeps a placeholder assignment untouched", () => {
    expect(maskSecrets("API_TOKEN=required")).toBe("API_TOKEN=required");
    expect(containsSecret("API_TOKEN=required")).toBe(false);
  });

  it.each([
    ["blank lines", "\n".repeat(100_000) + "x"],
    ["whitespace lines", "  \n".repeat(60_000) + "x"],
    ["repeated keyword", "TOKEN".repeat(40_000)],
    ["repeated keyword lines", "TOKEN\n".repeat(30_000)],
    ["long name without separator", `${"A".repeat(150_000)}_SECRET`],
    ["header keywords without value", "authorization\n".repeat(30_000)],
  ])("masks adversarial input in linear time (%s)", (_name, input) => {
    expect(elapsed(() => maskSecrets(input))).toBeLessThan(BUDGET_MS);
    expect(elapsed(() => containsSecret(input))).toBeLessThan(BUDGET_MS);
  });
});

describe("trailing replacement trim", () => {
  it("drops only the replacement characters at the end", () => {
    expect(trimTrailingReplacement("ab��c��")).toBe("ab��c");
    expect(trimTrailingReplacement("��")).toBe("");
    expect(trimTrailingReplacement("plain")).toBe("plain");
  });

  it("handles a long run in linear time", () => {
    const input = `${"�".repeat(2_000_000)}a`;
    expect(elapsed(() => trimTrailingReplacement(input))).toBeLessThan(BUDGET_MS);
    expect(trimTrailingReplacement(input)).toBe(input);
  });
});
