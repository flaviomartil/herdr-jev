import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalPath, createApproval, formatApproval, listApprovals, loadApproval, makeApprovalId, recoverApproval, recordApprovalDecision } from "../src/gate/approvals.js";

const dir = () => mkdtempSync(join(tmpdir(), "approvals-"));
const plan = { id: "request/1", sessionId: "session-1", operationId: "operation-1", tool: "bash", summary: "run build", prompt: "bun run build" };
const binding = { sessionId: plan.sessionId, operationId: plan.operationId };

describe("approvals", () => {
  test("bounds optional strings and removes terminal controls in formatted records", () => {
    const state = dir();
    for (const field of ["model", "cwd", "prompt"]) {
      expect(() => createApproval({ ...plan, [field]: "x".repeat(65537) }, state)).toThrow("approval_invalid");
      expect(createApproval({ ...plan, id: field, [field]: "x".repeat(65536) }, state).id).toBe(field);
    }
    const unsafe = { ...plan, id: "id\x1b[31m\nnext", tool: "tool\x9balert", summary: "hello\x07world" };
    createApproval(unsafe, state);
    const record = recordApprovalDecision(unsafe.id, "approve", binding, "user\x1b[2J\rnext", state);
    const text = formatApproval(record);
    expect(text).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(text).toContain("id [31m next");
    expect(text).toContain("tool alert");
    expect(text).toContain("user [2J next");
  });
  test("requires an existing request and binds recovery to the complete plan", () => {
    const state = dir();
    expect(() => recordApprovalDecision(plan.id, "approve", binding, "user", state)).toThrow("approval_not_found");
    expect(createApproval(plan, state).decision).toBeUndefined();
    expect(recoverApproval(plan, state)).toBeNull();
    expect(() => recordApprovalDecision(plan.id, "approve", { ...binding, sessionId: "other" }, "user", state)).toThrow("approval_conflict");
    expect(() => recordApprovalDecision(plan.id, "approve", { ...binding, operationId: "other" }, "user", state)).toThrow("approval_conflict");
    const decided = recordApprovalDecision(plan.id, "approve", binding, "user", state);
    expect(recoverApproval(plan, state)).toEqual(decided);
    expect(() => recoverApproval({ ...plan, prompt: "rm -rf /" }, state)).toThrow("approval_conflict");
    expect(() => createApproval({ ...plan, sessionId: "other" }, state)).toThrow("approval_conflict");
    expect(createApproval(plan, state)).toEqual(decided);
  });
  test("retries are idempotent and conflicting decisions fail", () => {
    const state = dir();
    createApproval(plan, state);
    const first = recordApprovalDecision(plan.id, "reject", binding, "first", state);
    expect(recordApprovalDecision(plan.id, "reject", binding, "second", state)).toEqual(first);
    expect(first.attempts).toBe(1);
    expect(() => recordApprovalDecision(plan.id, "approve", binding, "user", state)).toThrow("approval_conflict");
    expect(() => recordApprovalDecision(plan.id, "unknown" as never, binding, "user", state)).toThrow("approval_invalid");
  });
  test("separates roots and collision-prone identifiers", () => {
    const a = dir(), b = dir();
    createApproval(plan, a);
    createApproval({ ...plan, id: "request_1" }, a);
    expect(approvalPath(plan.id, a)).not.toBe(approvalPath("request_1", a));
    expect(loadApproval(plan.id, b)).toBeNull();
    expect(listApprovals(a)).toHaveLength(2);
    expect(makeApprovalId({ a: "x|b=y" })).not.toBe(makeApprovalId({ a: "x", b: "y" }));
  });
  test("rejects tampered records instead of replaying them", () => {
    const state = dir();
    createApproval(plan, state);
    recordApprovalDecision(plan.id, "approve", binding, "user", state);
    const path = approvalPath(plan.id, state);
    const pending = JSON.parse(readFileSync(path, "utf8"));
    pending.plan.prompt = "different command";
    writeFileSync(path, JSON.stringify(pending));
    expect(() => recoverApproval(plan, state)).toThrow("approval_conflict");
  });
  test("competing processes cannot overwrite a decision", async () => {
    const state = dir();
    createApproval(plan, state);
    const module = new URL("../src/gate/approvals.ts", import.meta.url).href;
    const source = `import {recordApprovalDecision} from ${JSON.stringify(module)}; try { recordApprovalDecision(${JSON.stringify(plan.id)}, process.argv[1], ${JSON.stringify(binding)}, 'process', ${JSON.stringify(state)}); } catch { process.exit(2); }`;
    const children = ["approve", "reject"].map((decision) => Bun.spawn([process.execPath, "-e", source, decision], { stdout: "ignore", stderr: "ignore" }));
    const codes = await Promise.all(children.map((child) => child.exited));
    expect(codes.sort()).toEqual([0, 2]);
    expect(["approve", "reject"]).toContain(loadApproval(plan.id, state)?.decision);
  });
});
