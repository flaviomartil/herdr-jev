import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvalPath,
  clearApproval,
  createApproval,
  formatApprovals,
  listApprovals,
  loadApproval,
  makeApprovalId,
  recoverApproval,
  recordApprovalDecision,
  upsertApproval,
} from "../src/gate/approvals.js";

const stateDir = mkdtempSync(join(tmpdir(), "herdr-jev-test-approvals-"));
const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
process.env.HERDR_JEV_STATE_DIR = stateDir;

describe("recoverable approvals", () => {
  test("createApproval then loadApproval round-trips", () => {
    const plan = { id: makeApprovalId({ tool: "bash", n: 1 }), tool: "bash", summary: "run build", danger: "high" };
    createApproval(plan);
    const loaded = loadApproval(plan.id);
    expect(loaded?.plan.tool).toBe("bash");
    expect(loaded?.decision).toBeUndefined();
  });

  test("recoverApproval returns null until a decision is recorded", () => {
    const plan = { id: makeApprovalId({ tool: "read", n: 2 }), tool: "read", summary: "read file" };
    createApproval(plan);
    expect(recoverApproval(plan.id)).toBeNull();
    recordApprovalDecision(plan.id, "approve", "user");
    const recovered = recoverApproval(plan.id)!;
    expect(recovered.decision).toBe("approve");
    expect(recovered.decisionBy).toBe("user");
  });

  test("recordApprovalDecision increments attempts and persists decision", () => {
    const id = makeApprovalId({ tool: "bash", n: 3 });
    createApproval({ id, tool: "bash", summary: "rm -rf dist" });
    recordApprovalDecision(id, "reject", "human");
    const loaded = loadApproval(id)!;
    expect(loaded.decision).toBe("reject");
    expect(loaded.attempts).toBe(1);
    expect(loaded.recoverable).toBe(true);
  });

  test("listApprovals and formatApprovals reflect all records", () => {
    createApproval({ id: makeApprovalId({ tool: "a", n: 4 }), tool: "a", summary: "alpha" });
    createApproval({ id: makeApprovalId({ tool: "b", n: 5 }), tool: "b", summary: "beta" });
    const list = listApprovals();
    expect(list.length).toBeGreaterThanOrEqual(2);
    const text = formatApprovals(list);
    expect(text).toContain("Approvals:");
  });

  test("upsertApproval writes and clearApproval removes", () => {
    const id = makeApprovalId({ tool: "c", n: 6 });
    const record = createApproval({ id, tool: "c", summary: "gamma" });
    const path = upsertApproval(record);
    expect(path.endsWith(".json")).toBe(true);
    expect(clearApproval(id)).toBe(true);
    expect(loadApproval(id)).toBeNull();
  });

  test("approvalPath sanitises ids", () => {
    const path = approvalPath("weird/id:with:colons");
    expect(path).not.toContain("weird/id");
    expect(path).toContain("weird_id_with_colons.json");
  });
});
