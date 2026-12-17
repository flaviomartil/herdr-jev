import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { localBackend } from "../src/harness/backend/local/index.js";
import { modBinding, modDispatchId, recordLocalMod } from "../src/harness/backend/local/mod.js";
import { canonicalJson, localRoot, modPath, runPath, sha256, writeRecord } from "../src/harness/backend/local/store.js";
import type { PlannedStage } from "../src/harness/backend/types.js";
import type { HarnessDecision } from "../src/harness/decision.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";
import { createTestStateDir } from "./helpers.js";

const planned: PlannedStage[] = [
  { role: "implementer", client: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
  { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const CHILD = resolve(import.meta.dir, "fixtures/local-backend-child.ts");

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;

const identity = (id: string) => ({ client: "claude", session: id, cwd: fixture.repo });

function newRun(): any {
  return localBackend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd: fixture.repo, objectiveDigest: digest("objective") }, planned);
}

function handoffFile(name: string, text = "Changed a.txt. Checks pass.\n"): string {
  const path = join(fixture.dir, name);
  writeFileSync(path, text);
  return path;
}

function implementerReported(id: string): { token: string } {
  const claim = localBackend.run("claim", { id, stage: "implementer", timeoutMs: 60_000 });
  localBackend.run("settle", { id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile("implementer.md") });
  return claim;
}

async function verified(id: string): Promise<void> {
  implementerReported(id);
  await localBackend.reviewVerify({ ...identity(id), commandJson: fixture.command("verify-pass"), scopes: ["default"] });
  localBackend.run("verify", { id, stage: "implementer" });
}

function child(action: string, request: Record<string, unknown>, gate?: string) {
  return Bun.spawn([process.execPath, "run", CHILD, action, JSON.stringify(request), ...(gate ? [gate] : [])], {
    env: { ...process.env, HERDR_JEV_STATE_DIR: process.env.HERDR_JEV_STATE_DIR!, HERDR_JEV_TEST_GUARD: "1" }, stdout: "pipe", stderr: "pipe",
  });
}

async function outcome(process: ReturnType<typeof child>): Promise<{ ok: boolean; value?: any; error?: string }> {
  const text = await new Response(process.stdout).text();
  await process.exited;
  return JSON.parse(text.trim().split("\n").at(-1)!);
}

beforeEach(() => {
  state = createTestStateDir();
  fixture = createLocalFixture();
});

afterEach(() => {
  fixture.cleanup();
  state.cleanup();
});

describe("local backend state machine", () => {
  it("walks queued, working, reported and verified for both stages", async () => {
    const run = newRun();
    expect(run.backend).toBe("local");
    expect(run.stages.map((stage: any) => stage.state)).toEqual(["queued", "queued"]);
    await verified(run.id);
    expect(localBackend.run("status", { id: run.id }).stages[0].state).toBe("verified");
    localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 });
    expect(localBackend.run("status", { id: run.id }).stages[1].state).toBe("working");
  });

  it("refuses transitions that skip a state", async () => {
    const run = newRun();
    const fail = (action: any, request: Record<string, unknown>) => { try { localBackend.run(action, { id: run.id, ...request }); return "no error"; } catch (error) { return (error as Error).message; } };
    expect(fail("claim", { stage: "reviewer", timeoutMs: 60_000 })).toBe("external_dependency_unverified");
    expect(fail("verify", { stage: "implementer" })).toBe("external_stage_not_reported");
    expect(fail("settle", { stage: "implementer", token: "missing", state: "done", handoff: handoffFile("h.md") })).toBe("external_receipt_fenced");
    expect(fail("claim", { stage: "implementer", timeoutMs: 10 })).toBe("invalid_external_timeout");
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    expect(fail("claim", { stage: "implementer", timeoutMs: 60_000 })).toBe("external_stage_not_queued");
    expect(fail("settle", { stage: "implementer", token: claim.token, state: "done" })).toBe("external_handoff_required");
    expect(fail("settle", { stage: "implementer", token: claim.token, state: "finished" })).toBe("invalid_external_observation");
    expect(fail("observe", { stage: "implementer", token: claim.token, pane: "p", timeoutMs: 60_000 })).toBe("external_observation_fenced");
    localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile("h.md") });
    expect(fail("verify", { stage: "implementer" })).toBe("external_review_evidence_required");
    expect(fail("claim", { stage: "implementer", timeoutMs: 60_000 })).toBe("external_stage_not_queued");
  });

  it("only the holder of the stage token can acknowledge or settle", () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const attempt = (request: Record<string, unknown>, action: any = "settle") => { try { localBackend.run(action, { id: run.id, stage: "implementer", ...request }); return "no error"; } catch (error) { return (error as Error).message; } };
    expect(attempt({ token: "other", pane: "p" }, "ack")).toBe("external_receipt_fenced");
    expect(attempt({ token: "other", state: "failed" })).toBe("external_receipt_fenced");
    localBackend.run("ack", { id: run.id, stage: "implementer", token: claim.token, pane: "pane-1" });
    expect(attempt({ token: claim.token, pane: "pane-2" }, "ack")).toBe("external_ack_conflict");
    localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "blocked", blockedReason: "repository_trust" });
    expect(localBackend.run("status", { id: run.id }).stages[0]).toMatchObject({ state: "blocked", blockedReason: "repository_trust" });
    const resumed = localBackend.run("observe", { id: run.id, stage: "implementer", token: claim.token, pane: "pane-1", timeoutMs: 60_000 });
    expect(resumed.state).toBe("working");
    expect(resumed.token).not.toBe(claim.token);
    expect(attempt({ token: claim.token, state: "failed" })).toBe("external_receipt_fenced");
  });

  it("expires a stage whose deadline passed and fences its late receipt", async () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 1_000 });
    await Bun.sleep(1_100);
    expect(localBackend.run("status", { id: run.id }).stages[0].state).toBe("unknown");
    expect(() => localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile("late.md") })).toThrow("external_receipt_fenced");
  });

  it("lets exactly one of two concurrent claims win", async () => {
    const run = newRun();
    const gate = join(fixture.dir, "go");
    const first = child("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 }, gate);
    const second = child("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 }, gate);
    await Bun.sleep(300);
    writeFileSync(gate, "go");
    const results = await Promise.all([outcome(first), outcome(second)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok).map((result) => result.error)).toEqual(["external_stage_not_queued"]);
    expect(readdirSync(join(localRoot(), "locks"))).toEqual([]);
  });

  it("projects the run in the common shape and survives a restart", async () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const resumed = await outcome(child("status", { id: run.id }));
    expect(resumed.ok).toBe(true);
    expect(resumed.value.stages[0]).toMatchObject({ state: "working", token: claim.token });
    const settled = await outcome(child("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile("restart.md") }));
    expect(settled).toMatchObject({ ok: true, value: { state: "reported" } });
    const projection = localBackend.run("project", { id: run.id });
    expect(projection).toMatchObject({ dagr: 1, run: { id: run.id }, tasks: [{ id: "implementer", state: "settled_unverified" }, { id: "reviewer", state: "queued", deps: ["implementer"] }] });
  });
});

describe("local backend integrity", () => {
  it("never reads a partial, truncated or edited record as valid", () => {
    const run = newRun();
    const path = runPath(run.id);
    const original = readFileSync(path, "utf8");
    truncateSync(path, Math.floor(original.length / 2));
    expect(() => localBackend.run("status", { id: run.id })).toThrow("local_state_invalid");
    writeFileSync(path, original.replace('"queued"', '"verified"'));
    expect(() => localBackend.run("status", { id: run.id })).toThrow("local_state_invalid");
    writeFileSync(path, original);
    expect(localBackend.run("status", { id: run.id }).stages[0].state).toBe("queued");
  });

  it("leaves no temporary file or lock behind after writes", () => {
    const run = newRun();
    localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const files = (directory: string) => existsSync(directory) ? readdirSync(directory) : [];
    expect(files(join(localRoot(), "runs")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(files(join(localRoot(), "locks"))).toEqual([]);
  });

  it("refuses a handoff that is too large, empty, linked or carries a secret", () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const settle = (handoff: string) => { try { localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff }); return "no error"; } catch (error) { return (error as Error).message; } };
    expect(settle(handoffFile("big.md", "x".repeat(16_385)))).toBe("invalid_handoff_file");
    expect(settle(handoffFile("empty.md", "  \n"))).toBe("invalid_handoff_size");
    expect(settle(handoffFile("secret.md", `${["api", "key"].join("_")} = ${"z".repeat(16)}\n`))).toBe("handoff_sensitive_content");
    const target = handoffFile("target.md");
    symlinkSync(target, join(fixture.dir, "link.md"));
    expect(settle(join(fixture.dir, "link.md"))).toBe("invalid_handoff_file");
    expect(settle(join(fixture.dir, "missing.md"))).toBe("invalid_handoff_file");
    expect(localBackend.run("status", { id: run.id }).stages[0].state).toBe("working");
  });

  it("records the handoff digest and detects a handoff that changed afterwards", () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const settled = localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile("h.md", "first\n") });
    expect(settled.handoffDigest).toBe(digest("first\n"));
    expect(localBackend.run("handoff", { path: settled.handoffPath }).digest).toBe(settled.handoffDigest);
    writeFileSync(settled.handoffPath, "tampered\n");
    expect(localBackend.run("handoff", { path: settled.handoffPath }).digest).not.toBe(localBackend.run("status", { id: run.id }).stages[0].handoffDigest);
  });

  it("replays an identical receipt and refuses a different one for the same token", () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const handoff = handoffFile("h.md", "same\n");
    const first = localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff });
    expect(localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff })).toEqual(first);
    expect(() => localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile("other.md", "different\n") })).toThrow("external_receipt_fenced");
  });
});

describe("local backend review", () => {
  it("approves with a verdict of the current snapshot and keeps the review scoped", async () => {
    const run = newRun();
    await verified(run.id);
    const reviewer = localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 });
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default" });
    expect(judged).toMatchObject({ ok: true, value: { status: "ready" } });
    localBackend.run("settle", { id: run.id, stage: "reviewer", token: reviewer.token, state: "done", handoff: handoffFile("review.md", "ok\n") });
    localBackend.run("verify", { id: run.id, stage: "reviewer" });
    expect(localBackend.run("status", { id: run.id }).stages.map((stage: any) => stage.state)).toEqual(["verified", "verified"]);
  });

  it("reports changes required with the reviewer output and never approves", async () => {
    const run = newRun();
    await verified(run.id);
    localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 });
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-reject"), scope: "default" });
    expect(judged).toMatchObject({ ok: true, value: { status: "changes_required" } });
    expect(await localBackend.reviewFindings(identity(run.id))).toMatchObject({ value: { status: "changes_required", scopes: [{ verdict: "CHANGES_REQUIRED", findings: expect.stringContaining("a.txt is wrong") }] } });
  });

  it("keeps the scope pending when the reviewer prints no verdict", async () => {
    const run = newRun();
    await verified(run.id);
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-silent") });
    expect(judged).toMatchObject({ ok: true, value: { status: "pending_review", reason: "no_verdict" } });
    expect(await localBackend.reviewStatus(identity(run.id))).toMatchObject({ value: { scopes: [{ name: "default", verdict: "pending", reason: "no_verdict" }] } });
  });

  it("reports a failed verification with its output", async () => {
    const run = newRun();
    implementerReported(run.id);
    const verification = await localBackend.reviewVerify({ ...identity(run.id), commandJson: fixture.command("verify-fail"), scopes: ["default"] });
    expect(verification).toMatchObject({ ok: true, value: { status: "changes_required" } });
    expect(await localBackend.reviewFindings(identity(run.id))).toMatchObject({ value: { status: "changes_required", verification: { status: "failed", output: expect.stringContaining("check failed") } } });
    expect(() => localBackend.run("verify", { id: run.id, stage: "implementer" })).toThrow("external_review_evidence_required");
  });

  it("does not let a verdict of an old snapshot approve a new head", async () => {
    const run = newRun();
    await verified(run.id);
    const reviewer = localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 });
    await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve") });
    localBackend.run("settle", { id: run.id, stage: "reviewer", token: reviewer.token, state: "done", handoff: handoffFile("review.md", "ok\n") });
    localBackend.run("verify", { id: run.id, stage: "reviewer" });
    expect(await localBackend.reviewStatus(identity(run.id))).toMatchObject({ value: { status: "ready" } });

    fixture.commit("a.txt", "two\n");
    expect(await localBackend.reviewStatus(identity(run.id))).toMatchObject({ value: { status: "pending_verification", scopes: [] } });
    expect(localBackend.run("status", { id: run.id }).stages.map((stage: any) => stage.state)).toEqual(["reported", "reported"]);
    const replay = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve") });
    expect(replay).toMatchObject({ ok: false, error: "review_verification_required" });
    expect(() => localBackend.run("verify", { id: run.id, stage: "reviewer" })).toThrow("external_review_evidence_required");
  });

  it("refuses to claim the reviewer once the repository moved after verification", async () => {
    const run = newRun();
    await verified(run.id);
    writeFileSync(join(fixture.repo, "new.txt"), "late change\n");
    expect(() => localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 })).toThrow("external_verification_stale");
  });

  it("does not approve when the repository changes while the reviewer runs", async () => {
    const run = newRun();
    await verified(run.id);
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-mutating") });
    expect(judged).toMatchObject({ ok: true, value: { status: "pending_review", reason: "evidence_invalid" } });
  });

  it("kills the reviewer process group when it times out", async () => {
    const run = newRun();
    await verified(run.id);
    const pidFile = join(fixture.dir, "pids.json");
    const previous = process.env.PID_FILE;
    process.env.PID_FILE = pidFile;
    try {
      const started = Date.now();
      const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-hang"), timeoutMs: 500 });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(judged).toMatchObject({ ok: true, value: { status: "pending_review", reason: "timeout" } });
    } finally {
      if (previous === undefined) delete process.env.PID_FILE; else process.env.PID_FILE = previous;
    }
    const pids = JSON.parse(readFileSync(pidFile, "utf8")) as number[];
    await Bun.sleep(200);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });

  it("keeps the review state across a restart", async () => {
    const run = newRun();
    await verified(run.id);
    await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve") });
    const text = Bun.spawnSync([process.execPath, "-e", `import { localBackend } from ${JSON.stringify(resolve(import.meta.dir, "../src/harness/backend/local/index.ts"))};
console.log(JSON.stringify(await localBackend.reviewStatus(${JSON.stringify(identity(run.id))})));`], { env: { ...process.env, HERDR_JEV_STATE_DIR: process.env.HERDR_JEV_STATE_DIR!, HERDR_JEV_TEST_GUARD: "1" } }).stdout.toString();
    expect(JSON.parse(text)).toMatchObject({ ok: true, value: { status: "ready" } });
  });

  it("validates scopes, timeouts and commands", async () => {
    const run = newRun();
    implementerReported(run.id);
    const verify = (extra: Record<string, unknown>) => localBackend.reviewVerify({ ...identity(run.id), commandJson: fixture.command("verify-pass"), ...extra });
    expect(await verify({ scopes: ["a", "a"] })).toMatchObject({ ok: false, error: "invalid_review_scopes" });
    expect(await verify({ scopes: ["bad scope"] })).toMatchObject({ ok: false, error: "invalid_review_scopes" });
    expect(await verify({ timeoutMs: 0 })).toMatchObject({ ok: false, error: "invalid_review_timeout" });
    const empty = join(fixture.dir, "empty.json");
    writeFileSync(empty, "[]");
    expect(await localBackend.reviewVerify({ ...identity(run.id), commandJson: empty })).toMatchObject({ ok: false, error: "invalid_review_command" });
    expect(await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default" })).toMatchObject({ ok: false, error: "review_verification_required" });
  });
});

describe("local backend delegation records", () => {
  const request = (session: string, turn: string) => ({ session, turn, client: "claude", role: "advisor", work: "substantive", complexity: "moderate", availableModels: [], availableClients: [],
    objectiveDigest: digest("objective"), repositoryDigest: digest(fixture.repo), shadow: false });

  it("records a decision once per turn and rejects a conflicting replay", () => {
    const first = localBackend.modDelegation(request("s1", "t1"));
    expect(first).toMatchObject({ activation: "active", decision: { mode: expect.any(String) } });
    expect(localBackend.modDelegation(request("s1", "t1")).id).toBe(first.id);
    expect(localBackend.modDelegation({ session: "s1", turn: "t1" }, "status")?.id).toBe(first.id);
    expect(localBackend.modDelegation({ session: "s1", turn: "other" }, "status")).toBeNull();
    expect(() => localBackend.modDelegation({ ...request("s1", "t1"), complexity: "architectural" })).toThrow("mod_delegation_conflict");
  });

  it("refuses to bind a dispatched run to a decision that did not delegate", () => {
    const observation = recordLocalMod({ ...request("s2", "t2"), shadow: true });
    const dispatch = { client: "claude", role: "advisor", work: "substantive", cwd: fixture.repo, objectiveDigest: digest("objective"), dispatchId: observation.id, session: "s2", turn: "t2" };
    expect(() => localBackend.create(dispatch, planned)).toThrow("external_dispatch_unbound");
  });

  it("binds a dispatched run to its recorded active decision", () => {
    const id = modDispatchId("s3", "t3");
    const decision: HarnessDecision = { mode: "delegate", profile: { id: "preset:solo", client: "claude", advisor: "claude-opus-5-5",
      executor: { model: "claude-sonnet-5-5", client: "claude", effort: "xhigh" }, reviewer: { model: "claude-opus-5-5", client: "claude", effort: "high" } } };
    writeRecord(modPath(id), { schemaVersion: 1, id, binding: modBinding(undefined, digest("objective"), sha256(fixture.repo)), requestDigest: digest("request"),
      objectiveDigest: digest("objective"), repositoryDigest: sha256(fixture.repo), createdAt: new Date().toISOString(), complexity: "moderate", activation: "active",
      advisorModel: null, decision, decisionDigest: sha256(canonicalJson(decision)) });
    const matching: PlannedStage[] = [
      { role: "implementer", client: "claude", model: "claude-sonnet-5-5", effort: "xhigh" },
      { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
    ];
    const dispatch = { client: "claude", role: "advisor", work: "substantive", cwd: fixture.repo, objectiveDigest: digest("objective"), dispatchId: id, session: "s3", turn: "t3" };
    const run = localBackend.create(dispatch, matching);
    expect(run.id).toBe(id);
    expect(localBackend.create(dispatch, matching).id).toBe(id);
    expect(() => localBackend.create(dispatch, planned)).toThrow("external_dispatch_conflict");
    expect(() => localBackend.create({ ...dispatch, objectiveDigest: digest("another") }, matching)).toThrow("external_dispatch_conflict");
    expect(() => localBackend.create({ ...dispatch, turn: "t4" }, matching)).toThrow("external_dispatch_unbound");
  });
});
