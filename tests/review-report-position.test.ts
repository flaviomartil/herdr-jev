import { describe, expect, it } from "bun:test";
import { parseReviewJudgeReport } from "../src/harness/backend/local/review-report.js";

const report = (marker: string) => JSON.stringify({
  schemaVersion: 1,
  context: null,
  marker,
  findings: [],
  coverage: {
    changedFiles: "complete",
    graph: "absent",
    impact: {
      source: "source-fallback",
      limitPerCategory: 5,
      truncated: false,
      searchFileLimit: 100,
      searchByteLimit: 100000,
      searches: ["callers", "dependents", "tests"].map((category) => ({ category, query: `${category}-query`, matches: 0 })),
      callers: [],
      dependents: [],
      tests: [],
    },
  },
});

const line = (marker: string) => `REVIEW_GATE_REPORT: ${report(marker)}`;
const verdict = "REVIEW_GATE_VERDICT: APPROVE";

describe("review report position", () => {
  it("parses a single report line directly above the verdict", () => {
    expect((parseReviewJudgeReport(`notes\n${line("only")}\n${verdict}`, "APPROVE") as any).marker).toBe("only");
  });

  it("rejects repeated report lines when the last one is not directly above the verdict", () => {
    expect(() => parseReviewJudgeReport(`${line("first")}\n${line("second")}\ntrailing notes\n${verdict}`, "APPROVE")).toThrow("review_findings_schema:report_position");
  });

  it("rejects output without a report line", () => {
    expect(() => parseReviewJudgeReport(`notes\n${verdict}`, "APPROVE")).toThrow("review_findings_schema:report_position");
  });

  it("accepts identical repeated report lines before an approval", () => {
    const parsed = parseReviewJudgeReport(`${line("same")}\nnotes\n${line("same")}\n${verdict}`, "APPROVE");
    expect((parsed as any).marker).toBe("same");
  });

  it("rejects an approval whose earlier report line differs from the last one", () => {
    expect(() => parseReviewJudgeReport(`${line("findings")}\nnotes\n${line("empty")}\n${verdict}`, "APPROVE")).toThrow("review_findings_schema:report_position");
  });

  it("parses the last of differing report lines before a changes-required verdict", () => {
    const changes = (marker: string) => line(marker).replace('"findings":[]', '"findings":[{"file":"a.ts","line":1,"evidence":"x","severity":"high","confidence":"high"}]');
    const parsed = parseReviewJudgeReport(`${changes("first")}\n${changes("last")}\nREVIEW_GATE_VERDICT: CHANGES_REQUIRED`, "CHANGES_REQUIRED");
    expect((parsed as any).marker).toBe("last");
  });
});
