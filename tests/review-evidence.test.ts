import { describe, expect, test } from "bun:test";
import { buildJudgePrompt, extractJudgeEvidence, validateJudgeEvidence } from "../src/harness/review.js";

describe("judge EVIDENCE contract", () => {
  test("buildJudgePrompt instructs reviewer to emit EVIDENCE line", () => {
    const prompt = buildJudgePrompt({ name: "core", files: ["src/a.ts"] }, "HEAD");
    expect(prompt).toContain("EVIDENCE:");
    expect(prompt).toContain("REVIEW_GATE_VERDICT: APPROVE");
  });

  test("extractJudgeEvidence and validateJudgeEvidence enforce EVIDENCE on APPROVE", () => {
    const validApprove = [
      "Checked null guard.",
      "EVIDENCE: src/a.ts:14-28; bun test tests/a.test.ts -> 4 pass",
      "REVIEW_GATE_REPORT: {\"verdict\":\"APPROVE\"}",
      "REVIEW_GATE_VERDICT: APPROVE",
    ].join("\n");
    expect(extractJudgeEvidence(validApprove)).toBe("src/a.ts:14-28; bun test tests/a.test.ts -> 4 pass");
    expect(validateJudgeEvidence(validApprove, "APPROVE")).toEqual({
      ok: true,
      evidence: "src/a.ts:14-28; bun test tests/a.test.ts -> 4 pass",
    });

    const missingApprove = "Looks good.\nREVIEW_GATE_VERDICT: APPROVE";
    expect(extractJudgeEvidence(missingApprove)).toBeNull();
    expect(validateJudgeEvidence(missingApprove, "APPROVE")).toEqual({
      ok: false,
      evidence: null,
      reason: "missing_judge_evidence",
    });

    const changesReq = "Defect on line 9: missing return.\nREVIEW_GATE_VERDICT: CHANGES_REQUIRED";
    expect(validateJudgeEvidence(changesReq, "CHANGES_REQUIRED")).toEqual({
      ok: true,
      evidence: null,
    });
  });
});
