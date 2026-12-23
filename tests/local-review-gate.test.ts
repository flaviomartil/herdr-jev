import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localBackend } from "../src/harness/backend/local/index.js";
import { evidenceDirectory } from "../src/harness/backend/local/store.js";
import type { PlannedStage } from "../src/harness/backend/types.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createTestStateDir } from "./helpers.js";
import { createLocalFixture, reviewReportSource, type LocalFixture } from "./local-fixture.js";

const planned: PlannedStage[] = [
  { role: "implementer", client: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
  { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
];
const PASSWORD = ["hunter2", "secret"].join("");
const TOKEN = ["abcdefghijklm", "nopqrstuvwxyz0123456789"].join("");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let clients: FakeClients;

const identity = (id: string) => ({ client: "claude", session: id, cwd: fixture.repo });

function newRun(): any {
  return localBackend.create({ client: "claude", work: "substantive", cwd: fixture.repo, objectiveDigest: digest("objective") }, planned);
}

function implementerReported(id: string): void {
  const claim = localBackend.run("claim", { id, stage: "implementer", timeoutMs: 60_000 });
  const handoff = join(fixture.dir, "implementer.md");
  writeFileSync(handoff, "Changed a.txt. Checks pass.\n");
  localBackend.run("settle", { id, stage: "implementer", token: claim.token, state: "done", handoff });
}

async function verified(id: string, extra: Record<string, unknown> = {}): Promise<void> {
  implementerReported(id);
  const verification = await localBackend.reviewVerify({ ...identity(id), commandJson: fixture.command("verify-pass"), scopes: ["default"], ...extra });
  expect(verification).toMatchObject({ ok: true, value: { status: "pending_review" } });
  localBackend.run("verify", { id, stage: "implementer" });
}

function reviewerCannotClose(id: string): void {
  const claim = localBackend.run("claim", { id, stage: "reviewer", timeoutMs: 60_000 });
  const handoff = join(fixture.dir, "reviewer.md");
  writeFileSync(handoff, "ok\n");
  localBackend.run("settle", { id, stage: "reviewer", token: claim.token, state: "done", handoff });
  expect(() => localBackend.run("verify", { id, stage: "reviewer" })).toThrow("external_review_evidence_required");
  expect(localBackend.run("status", { id }).stages.map((stage: any) => stage.state)).toEqual(["verified", "reported"]);
}

function storedText(): string {
  return readdirSync(evidenceDirectory()).map((name) => readFileSync(join(evidenceDirectory(), name), "utf8")).join("\n");
}

beforeEach(() => {
  state = createTestStateDir();
  fixture = createLocalFixture();
  clients = installFakeClients(["claude", "codex"]);
});

afterEach(() => {
  clients.restore();
  fixture.cleanup();
  state.cleanup();
});

describe("local review gate", () => {
  it("refuses to verify against a review base that does not resolve and never reaches ready", async () => {
    const run = newRun();
    implementerReported(run.id);
    expect(await localBackend.reviewVerify({ ...identity(run.id), commandJson: fixture.command("verify-pass"), scopes: ["default"], reviewBase: "deadbeef-not-a-ref" }))
      .toMatchObject({ ok: false, error: "review_context_git_failed" });
    expect(() => localBackend.run("verify", { id: run.id, stage: "implementer" })).toThrow("external_review_evidence_required");
    expect(() => localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 })).toThrow("external_dependency_unverified");
  });

  it("does not approve a bare verdict line without a report", async () => {
    const run = newRun();
    await verified(run.id);
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-no-report"), scope: "default" });
    expect(judged).toMatchObject({ ok: true, value: { status: "pending_review", reason: "invalid_findings" } });
    reviewerCannotClose(run.id);
  });

  it("keeps a changes-required review whose report is invalid as blocking, with its findings, and needs a fresh verification before an approval", async () => {
    fixture.script("reviewer-reject-bare", `console.log("a.txt is wrong, line 1");\nconsole.log("REVIEW_GATE_VERDICT: CHANGES_REQUIRED");`);
    const run = newRun();
    await verified(run.id);
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-reject-bare"), scope: "default" });
    expect(judged).toMatchObject({ ok: true, value: { status: "changes_required", reason: "invalid_findings" } });
    const stored: any = await localBackend.reviewFindings(identity(run.id));
    expect(stored.value.status).toBe("changes_required");
    expect(stored.value.scopes[0]).toMatchObject({ verdict: "CHANGES_REQUIRED", reason: "invalid_findings" });
    expect(stored.value.scopes[0].findings).toContain("a.txt is wrong, line 1");
    expect(await localBackend.reviewStatus(identity(run.id))).toMatchObject({ ok: true, value: { status: "changes_required" } });
    expect(() => localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 })).toThrow("external_verification_stale");
    expect(await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default" }))
      .toMatchObject({ ok: false, error: "review_verification_required" });
    expect(await localBackend.reviewVerify({ ...identity(run.id), commandJson: fixture.command("verify-pass"), scopes: ["default"] }))
      .toMatchObject({ ok: true, value: { status: "pending_review" } });
    expect(await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default" }))
      .toMatchObject({ ok: true, value: { status: "ready" } });
  }, 60_000);

  it("keeps a verdict without a recognised verdict line pending", async () => {
    const run = newRun();
    await verified(run.id);
    expect(await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-silent"), scope: "default" }))
      .toMatchObject({ ok: true, value: { status: "pending_review", reason: "no_verdict" } });
    const stored: any = await localBackend.reviewFindings(identity(run.id));
    expect(stored.value.scopes[0]).toMatchObject({ verdict: "pending", reason: "no_verdict" });
  });

  it("hands the reviewer the exact context on stdin and in the environment", async () => {
    const run = newRun();
    await verified(run.id);
    const contextFile = join(fixture.dir, "context.json");
    const previous = process.env.CONTEXT_FILE;
    process.env.CONTEXT_FILE = contextFile;
    try {
      const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-context"), scope: "default" });
      expect(judged).toMatchObject({ ok: true, value: { status: "ready" } });
    } finally {
      if (previous === undefined) delete process.env.CONTEXT_FILE; else process.env.CONTEXT_FILE = previous;
    }
    const received = JSON.parse(readFileSync(contextFile, "utf8"));
    const pins = JSON.parse(received.env);
    expect(Object.keys(pins).sort()).toEqual(["base", "changedFilesDigest", "head", "mergeBase", "workingTree"]);
    expect(received.digest).toBe(pins.changedFilesDigest);
    expect(received.stdin).toContain("Exact review context");
    expect(received.stdin).toContain(pins.head);
    expect(received.stdin).toContain("REVIEW_GATE_REPORT");
  });

  it("refuses a report bound to another head, evidence missing from the source, a hidden search and an approval with findings", async () => {
    for (const name of ["reviewer-wrong-head", "reviewer-bad-evidence", "reviewer-hidden-search", "reviewer-approve-with-findings"]) {
      const run = newRun();
      await verified(run.id);
      const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command(name), scope: "default" });
      expect(judged).toMatchObject({ ok: true, value: { status: "pending_review", reason: "invalid_findings" } });
      reviewerCannotClose(run.id);
      fixture.commit("a.txt", `one\n${name}\n`);
    }
  }, 60_000);

  it("verifies a zero match search against the whole repository whatever search limit the reviewer declares", async () => {
    fixture.commit("b.txt", "needle-in-the-second-file\n");
    const declare = (name: string, query: string) => fixture.script(name, `console.log("looks good");\n${reviewReportSource("[]")
      .replace("searchFileLimit: 2000", "searchFileLimit: 1").replace('query: "no-such-dependent-anywhere"', `query: ${JSON.stringify(query)}`)}\nconsole.log("REVIEW_GATE_VERDICT: APPROVE");`);
    declare("reviewer-limit-hides-hit", "needle-in-the-second-file");
    declare("reviewer-limit-honest", "no-such-dependent-anywhere");
    const hidden = newRun();
    await verified(hidden.id);
    expect(await localBackend.reviewJudge({ ...identity(hidden.id), commandJson: fixture.command("reviewer-limit-hides-hit"), scope: "default" }))
      .toMatchObject({ ok: true, value: { status: "pending_review", reason: "invalid_findings" } });
    const honest = newRun();
    await verified(honest.id);
    expect(await localBackend.reviewJudge({ ...identity(honest.id), commandJson: fixture.command("reviewer-limit-honest"), scope: "default" }))
      .toMatchObject({ ok: true, value: { status: "ready" } });
  }, 60_000);

  it("treats a verification whose snapshot no longer matches as a refusal, not an exception", async () => {
    const run = newRun();
    await verified(run.id);
    writeFileSync(join(fixture.repo, "a.txt"), "changed after the verification\n");
    expect(await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default" }))
      .toMatchObject({ ok: false, error: "review_verification_stale" });
    expect(await localBackend.reviewStatus(identity(run.id))).toMatchObject({ ok: true, value: { status: "pending_verification" } });
  });

  it("refuses a judge started against a different review base than the one verified", async () => {
    fixture.commit("a.txt", "one\ntwo\n");
    const run = newRun();
    await verified(run.id, { reviewBase: "HEAD~1" });
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default", reviewBase: "HEAD" });
    expect(judged).toMatchObject({ ok: false, error: "review_context_mismatch" });
    const matching = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default", reviewBase: "HEAD~1" });
    expect(matching).toMatchObject({ ok: true, value: { status: "ready" } });
  });

  it("never approves from truncated output even when an approve line sits at the cut", async () => {
    const run = newRun();
    await verified(run.id);
    const judged = await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-flood"), scope: "default", timeoutMs: 60_000 });
    expect(judged).toMatchObject({ ok: true, value: { status: "pending_review", reason: "output_truncated" } });
    reviewerCannotClose(run.id);
  }, 60_000);

  it("keeps nothing from a passing verification and masks credentials in a failing one", async () => {
    const run = newRun();
    implementerReported(run.id);
    await localBackend.reviewVerify({ ...identity(run.id), commandJson: fixture.command("verify-noisy"), scopes: ["default"] });
    expect(storedText()).not.toContain("quiet-success-output-should-not-persist");

    const leaky = newRun();
    implementerReported(leaky.id);
    process.env.LEAK_PASSWORD = PASSWORD;
    process.env.LEAK_TOKEN = TOKEN;
    try {
      await localBackend.reviewVerify({ ...identity(leaky.id), commandJson: fixture.command("verify-leaky"), scopes: ["default"] });
    } finally {
      delete process.env.LEAK_PASSWORD;
      delete process.env.LEAK_TOKEN;
    }
    const findings = await localBackend.reviewFindings(identity(leaky.id));
    const stored = JSON.stringify(findings);
    expect(stored).toContain("fetching");
    expect(stored).not.toContain(PASSWORD);
    expect(stored).not.toContain(TOKEN);
    expect(storedText()).not.toContain(PASSWORD);
  });
});
