import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setPin, unsetPin } from "../src/config/pins.js";
import { localBackend } from "../src/harness/backend/local/index.js";
import { modDispatchId, recordLocalMod } from "../src/harness/backend/local/mod.js";
import { canonicalJson, databasePath, localRoot } from "../src/harness/backend/local/store.js";
import type { PlannedStage } from "../src/harness/backend/types.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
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
let clients: FakeClients;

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
  clients = installFakeClients(["claude", "codex"]);
});

afterEach(() => {
  clients.restore();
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

  it("records the repository head when the run is created and keeps it after later commits", () => {
    const head = () => spawnSync("/usr/bin/git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const started = head();
    const run = newRun();
    expect(run.reviewBase).toBe(started);
    fixture.commit("a.txt", "one\ntwo\n");
    expect(head()).not.toBe(started);
    expect(localBackend.run("status", { id: run.id }).reviewBase).toBe(started);
  });

  it("creates a run for a directory that is not a repository without a review base", () => {
    const run = localBackend.create({ client: "claude", work: "substantive", cwd: fixture.dir, objectiveDigest: digest("objective") }, planned);
    expect(run.reviewBase).toBeUndefined();
    expect(localBackend.run("status", { id: run.id }).stages.map((stage: any) => stage.state)).toEqual(["queued", "queued"]);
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
  });

  it("lets exactly one of twelve simultaneous claims win, repeatedly, even with an orphan lock file left behind", async () => {
    for (let trial = 0; trial < 6; trial++) {
      const run = localBackend.create({ client: "claude", work: "substantive", cwd: fixture.repo, objectiveDigest: digest(`objective-${trial}`) }, planned);
      mkdirSync(join(localRoot(), "locks"), { recursive: true });
      writeFileSync(join(localRoot(), "locks", `run-${run.id}.lock`), `4194000:${Date.now()}`);
      const gate = join(fixture.dir, `go-${trial}`);
      const racers = Array.from({ length: 12 }, () => child("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 }, gate));
      await Bun.sleep(1_200);
      writeFileSync(gate, "go");
      const results = await Promise.all(racers.map(outcome));
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(new Set(results.filter((result) => !result.ok).map((result) => result.error))).toEqual(new Set(["external_stage_not_queued"]));
      const winner = results.find((result) => result.ok)!;
      expect(localBackend.run("status", { id: run.id }).stages[0].token).toBe(winner.value.token);
    }
  }, 120_000);

  it("makes a claim wait for a live writer instead of stealing from it", async () => {
    const run = newRun();
    const stamp = join(fixture.dir, "committed-at");
    const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const { writeFileSync } = require("node:fs");
const db = new Database(${JSON.stringify(databasePath("runs"))}); db.exec("BEGIN IMMEDIATE"); console.log("held");
setTimeout(() => { writeFileSync(${JSON.stringify(stamp)}, String(Date.now())); db.exec("COMMIT"); process.exit(0); }, 1500);`], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    const started = Date.now();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const finished = Date.now();
    expect(claim.state).toBe("working");
    expect(finished - started).toBeGreaterThanOrEqual(1_000);
    expect(finished).toBeGreaterThanOrEqual(Number(readFileSync(stamp, "utf8")));
    await holder.exited;
  });

  it("does not wait for a writer that died holding the transaction", async () => {
    const run = newRun();
    const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite");
const db = new Database(${JSON.stringify(databasePath("runs"))}); db.exec("BEGIN IMMEDIATE"); console.log("held"); setInterval(() => {}, 1000);`], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    holder.kill("SIGKILL");
    await holder.exited;
    const started = Date.now();
    expect(localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 }).state).toBe("working");
    expect(Date.now() - started).toBeLessThan(5_000);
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
  it("never reads a record edited behind the digest as valid", () => {
    const run = newRun();
    const db = new Database(databasePath("runs"));
    try { db.query("UPDATE runs SET body = replace(body, '\"queued\"', '\"verified\"') WHERE id=?").run(run.id); } finally { db.close(); }
    expect(() => localBackend.run("status", { id: run.id })).toThrow("local_state_invalid");
    const restore = new Database(databasePath("runs"));
    try { restore.query("UPDATE runs SET body = replace(body, '\"verified\"', '\"queued\"') WHERE id=?").run(run.id); } finally { restore.close(); }
    expect(localBackend.run("status", { id: run.id }).stages[0].state).toBe("queued");
  });

  it("refuses to read a truncated database file", () => {
    const run = newRun();
    const path = databasePath("runs");
    for (const suffix of ["-wal", "-shm"]) expect(existsSync(`${path}${suffix}`)).toBe(false);
    truncateSync(path, 100);
    expect(() => localBackend.run("status", { id: run.id })).toThrow("local_state_invalid");
  });

  it("leaves no temporary file or journal behind after writes", () => {
    const run = newRun();
    localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    expect(readdirSync(localRoot()).sort()).toEqual(["runs.db"]);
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

  it("refuses a handoff that carries a credential in a recognizable format and keeps ordinary handoffs", () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const settle = (name: string, text: string) => { try { localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile(name, text) }); return "no error"; } catch (error) { return (error as Error).message; } };
    const credentials: Record<string, string> = {
      url: `pushed to ${["https://deploy:", "hunter2value", "@example.test/repo"].join("")}\n`,
      localDatabase: `Local DB at ${["postgres://app:", "app", "@localhost:5432/app"].join("")}\n`,
      basic: `${["Author", "ization"].join("")}: Basic ${["dXNlcjpw", "YXNz"].join("")}\n`,
      cookie: `${["Set-", "Cookie"].join("")}: ${["sessionid=", "a1b2c3d4e5f6", "g7h8i9j0k1"].join("")}\n`,
      accessKey: `${["AKIA", "ABCDEFGHIJKLMNOP"].join("")}\n`,
      jwt: `${["eyJhbGciOi", "J9abcd", ".eyJzdWIiOi", "J1c2Vy", ".c2lnbmF0dXJl", "abcd"].join("")}\n`,
      query: `see https://example.test/export?${["tok", "en"].join("")}=${["abc", "def123"].join("")}\n`,
      bearer: `${["Bear", "er"].join("")} ${["abcdefghij", "klmnopqrstuv"].join("")}\n`,
      gitlab: `${["glp", "at-"].join("")}${["abcdefghij", "klmnopqrstuvwx"].join("")}\n`,
    };
    for (const [name, text] of Object.entries(credentials)) expect(`${name}: ${settle(`${name}.md`, text)}`).toBe(`${name}: handoff_sensitive_content`);
    expect(localBackend.run("status", { id: run.id }).stages[0].state).toBe("working");
    const ordinary = [
      `Changed ${fixture.repo}/src/a.ts and src/b.ts.`,
      "The token and authorization checks pass; password reset is untouched.",
      "See https://example.test/docs/page?id=7.",
      "Fixed authorization: the middleware now rejects expired sessions.",
      "Cookie: header parsing now ignores empty pairs.",
      "Changed Set-Cookie: SameSite=Lax for the session cookie.",
      "tokenizer: switched to bpe",
      "Requests use Bearer authentication; the header is Bearer <token>.",
    ].join("\n") + "\n";
    expect(settle("ordinary.md", ordinary)).toBe("no error");
    expect(localBackend.run("handoff", { path: join(fixture.dir, "ordinary.md") }).text).toBe(ordinary);
  });

  it("settles a reviewer handoff whose council section quotes a header or a credential, with the quote masked", async () => {
    const { councilHandoffSection } = await import("../src/orchestration/pipeline.js");
    const quoted = [
      `Reviewer notes that ${["Author", "ization"].join("")}: ${["Bear", "er"].join("")} ${["abcdefghij", "klmnopqrstuv"].join("")} must not be logged.`,
      `Cookie: ${["session=", "a1b2c3d4e5f6", "g7h8i9j0k1"].join("")}`,
      `Local DB at ${["postgres://app:", "app", "@localhost:5432/app"].join("")}`,
    ].join("\n");
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    const section = councilHandoffSection(quoted);
    expect(section).toContain("## Council (consultative only)");
    expect(section).not.toContain("abcdefghijklmnopqrstuv");
    expect(section).not.toContain("a1b2c3d4e5f6");
    expect(section).not.toContain("app:app@");
    const raw = handoffFile("council-raw.md", `Independent review recorded by AI Harness.\n\n## Council (consultative only)\n\n${quoted}\n`);
    expect(() => localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: raw })).toThrow("handoff_sensitive_content");
    const handoff = handoffFile("council.md", `Independent review recorded by AI Harness.\n${section}`);
    expect(localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff }).state).toBe("reported");
  });

  it("settles the reviewer after an approval when the council text is ordinary prose the legacy field check would refuse", async () => {
    const { councilHandoffSection } = await import("../src/orchestration/pipeline.js");
    const phrases = [
      "- The refresh token: rotation now happens on login.",
      "- The diff sets password = hash(input) before saving.",
      "- api_key: is read from the environment at startup.",
      "- Reject the secret=value query form in the router.",
    ];
    const run = newRun();
    await verified(run.id);
    const reviewer = localBackend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 });
    expect(await localBackend.reviewJudge({ ...identity(run.id), commandJson: fixture.command("reviewer-approve"), scope: "default" })).toMatchObject({ ok: true, value: { status: "ready" } });
    const settleWith = (name: string, handoff: string) => localBackend.run("settle", { id: run.id, stage: "reviewer", token: reviewer.token, state: "done", handoff: handoffFile(name, handoff) });
    expect(() => settleWith("council-prose-raw.md", `Independent review recorded by AI Harness.\n\n## Council (consultative only)\n\n${phrases.join("\n")}\n`)).toThrow("handoff_sensitive_content");
    const section = councilHandoffSection(phrases.join("\n"));
    expect(section).toContain("The refresh");
    expect(section).not.toContain("rotation now happens");
    expect(section).not.toContain("hash(input)");
    expect(settleWith("council-prose.md", `Independent review recorded by AI Harness.\n${section}`).state).toBe("reported");
    localBackend.run("verify", { id: run.id, stage: "reviewer" });
    expect(localBackend.run("status", { id: run.id }).stages.map((stage: any) => stage.state)).toEqual(["verified", "verified"]);
  });

  it("keeps refusing the legacy field patterns and every credential format in what an agent writes itself", () => {
    const run = newRun();
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    for (const [index, text] of ["Set password = hash(input).\n", "The refresh token: rotation.\n", `Key ${["sk", "-", "abcdef0123456789abcdef"].join("")}\n`].entries()) {
      expect(() => localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile(`agent-${index}.md`, text) })).toThrow("handoff_sensitive_content");
    }
  });

  describe("report directory", () => {
    function settleReport(): { run: any; claim: any; settle: () => any } {
      const run = newRun();
      const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
      return { run, claim, settle: () => localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff: handoffFile("report.md", "Changed a.txt.\n") }) };
    }

    it("stores the report when the state directory is reached through a symlinked ancestor", () => {
      const real = join(fixture.dir, "real-home");
      mkdirSync(join(real, "state"), { recursive: true });
      symlinkSync(real, join(fixture.dir, "linked-home"));
      const original = process.env.HERDR_JEV_STATE_DIR;
      process.env.HERDR_JEV_STATE_DIR = join(fixture.dir, "linked-home", "state");
      try {
        const settled = settleReport().settle();
        expect(settled.state).toBe("reported");
        expect(readFileSync(settled.handoffPath, "utf8")).toBe("Changed a.txt.\n");
      } finally {
        process.env.HERDR_JEV_STATE_DIR = original;
      }
    });

    it("refuses a report whose directory was replaced by a symlink and writes nothing through it", () => {
      const elsewhere = join(fixture.dir, "elsewhere");
      mkdirSync(elsewhere);
      const { run, settle } = settleReport();
      const reports = join(localRoot(), "reports");
      mkdirSync(reports, { recursive: true });
      symlinkSync(elsewhere, join(reports, run.id));
      expect(settle).toThrow("external_report_symlink");
      expect(readdirSync(elsewhere)).toEqual([]);
      rmSync(join(reports, run.id));
      renameSync(reports, join(fixture.dir, "moved-reports"));
      symlinkSync(elsewhere, reports);
      expect(settle).toThrow("external_report_symlink");
      expect(readdirSync(join(elsewhere, run.id))).toEqual([]);
    });

    it("refuses a report when the local state directory itself is a symlink", () => {
      const elsewhere = join(fixture.dir, "other-root");
      mkdirSync(elsewhere);
      const { settle } = settleReport();
      renameSync(localRoot(), join(fixture.dir, "moved-root"));
      symlinkSync(join(fixture.dir, "moved-root"), localRoot());
      expect(settle).toThrow("external_report_symlink");
      expect(readdirSync(elsewhere)).toEqual([]);
    });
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
    expect(judged).toMatchObject({ ok: false, error: "review_workspace_changed" });
    expect(await localBackend.reviewStatus(identity(run.id))).toMatchObject({ value: { status: "pending_verification" } });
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

  function bound(session: string, turn: string) {
    const id = modDispatchId(session, turn);
    const dispatch = { client: "claude", role: "advisor", work: "substantive", complexity: "moderate", cwd: fixture.repo, objectiveDigest: digest("objective"), dispatchId: id, session, turn };
    const recorded = recordLocalMod({ ...request(session, turn), availableClients: ["claude", "codex"], repositoryDigest: digest(realpathSync(fixture.repo)) });
    expect(recorded.decision.mode).toBe("delegate");
    const profile = (recorded.decision as any).profile;
    const stage = (role: "implementer" | "reviewer", target: any): PlannedStage => ({ role, client: target.client ?? profile.client, model: target.model,
      ...(target.cliModel ? { cliModel: target.cliModel } : {}), effort: target.effort });
    return { id, dispatch, matching: [stage("implementer", profile.executor), stage("reviewer", profile.reviewer)] };
  }

  it("binds a dispatched run to its recorded active decision", () => {
    const { id, dispatch, matching } = bound("s3", "t3");
    const run = localBackend.create(dispatch, matching);
    expect(run.id).toBe(id);
    expect(localBackend.create(dispatch, matching).id).toBe(id);
    expect(() => localBackend.create(dispatch, [{ ...matching[0]!, model: "other-model" }, matching[1]!])).toThrow("external_dispatch_conflict");
    expect(() => localBackend.create({ ...dispatch, objectiveDigest: digest("another") }, matching)).toThrow("external_dispatch_conflict");
    expect(() => localBackend.create({ ...dispatch, turn: "t4" }, matching)).toThrow("external_dispatch_unbound");
  });

  const configDir = () => process.env.HERDR_JEV_CONFIG_DIR!;
  const stagesWith = (matching: PlannedStage[], pinned: Partial<Record<"implementer" | "reviewer", PlannedStage>>): PlannedStage[] => [pinned.implementer ?? matching[0]!, pinned.reviewer ?? matching[1]!];
  const recordedWith = (session: string, stages?: unknown) => recordLocalMod({ ...request(session, "t"), availableClients: ["claude", "codex"], repositoryDigest: digest(realpathSync(fixture.repo)), stages });
  const dispatchOf = (session: string) => ({ client: "claude", role: "advisor", work: "substantive", complexity: "moderate", cwd: fixture.repo, objectiveDigest: digest("objective"), dispatchId: modDispatchId(session, "t"), session, turn: "t" });

  afterEach(() => {
    for (const key of ["claude.implementer", "claude.reviewer"]) unsetPin(key, configDir());
  });

  it("binds a dispatched run to the pinned targets the backend recomputed from the configured pins", () => {
    const { matching } = bound("s8", "t8");
    setPin("claude.implementer", { client: "codex", model: "gpt-6.2-sol", effort: "high" }, configDir());
    const pinned = stagesWith(matching, { implementer: { role: "implementer", client: "codex", model: "gpt-6.2-sol", cliModel: "gpt-6.2-sol", effort: "high" } });
    expect(matching[0]!.model).not.toBe("gpt-6.2-sol");
    const recorded = recordedWith("s9", pinned);
    expect(recorded.targets).toEqual([pinned[0]!, { ...matching[1]!, effort: matching[1]!.effort ?? "standard" }]);
    expect(() => localBackend.create(dispatchOf("s9"), matching)).toThrow("external_dispatch_conflict");
    expect(() => localBackend.create(dispatchOf("s9"), [pinned[0]!, { ...pinned[1]!, model: "other-model" }])).toThrow("external_dispatch_conflict");
    const run = localBackend.create(dispatchOf("s9"), recorded.targets!);
    expect(run.stages.map((stage: any) => [stage.model, stage.effort])).toEqual([["gpt-6.2-sol", "high"], [matching[1]!.model, matching[1]!.effort ?? "standard"]]);
    expect(localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 }).model).toBe("gpt-6.2-sol");
  });

  it("accepts a configured reviewer pin and records the unpinned targets when no pin is set", () => {
    const { matching } = bound("s13", "t13");
    const plain = recordedWith("s14", matching);
    expect(plain.targets!.map((stage) => [stage.role, stage.client, stage.model])).toEqual(matching.map((stage) => [stage.role, stage.client, stage.model]));
    setPin("claude.reviewer", { client: "codex", model: "gpt-6.2-sol", effort: "xhigh" }, configDir());
    const pinned = stagesWith(matching, { reviewer: { role: "reviewer", client: "codex", model: "gpt-6.2-sol", cliModel: "gpt-6.2-sol", effort: "xhigh" } });
    expect(recordedWith("s15", pinned).targets![1]).toEqual(pinned[1]!);
    expect(recordedWith("s16", undefined).targets![1]).toEqual(pinned[1]!);
  });

  it("refuses stage targets sent by the caller that the backend does not derive from the decision and the pins", () => {
    const { matching } = bound("s17", "t17");
    const arbitrary: PlannedStage[] = [{ ...matching[0]!, model: "gpt-6.2-sol", effort: "high" }, matching[1]!];
    expect(() => recordedWith("s18", arbitrary)).toThrow("mod_delegation_targets_mismatch");
    expect(localBackend.modDelegation({ session: "s18", turn: "t" }, "status")).toBeNull();
    expect(() => recordedWith("s19", [matching[0]!, { ...matching[1]!, client: "codex" }])).toThrow("mod_delegation_targets_mismatch");
    expect(() => recordedWith("s20", [matching[0]!, { ...matching[1]!, cliModel: "another-cli-model" }])).toThrow("mod_delegation_targets_mismatch");
    setPin("claude.implementer", { client: "codex", model: "gpt-6.2-sol", effort: "high" }, configDir());
    expect(() => recordedWith("s21", matching)).toThrow("mod_delegation_targets_mismatch");
    expect(() => recordedWith("s22", [{ ...matching[0]!, model: "gpt-6.2-sol", effort: "xhigh" }, matching[1]!])).toThrow("mod_delegation_targets_mismatch");
  });

  it("covers the recorded targets with the decision digest", () => {
    const recorded = recordedWith("s23");
    expect(recorded.targets).toHaveLength(2);
    expect(recorded.decisionDigest).toBe(digest(canonicalJson({ decision: recorded.decision, targets: recorded.targets })));
    expect(recorded.decisionDigest).not.toBe(digest(canonicalJson(recorded.decision)));
    expect(localBackend.modDelegation({ session: "s23", turn: "t" }, "status")?.decisionDigest).toBe(recorded.decisionDigest);
  });

  it("refuses pinned targets that cannot run the stage and malformed recorded targets", () => {
    clients.restore();
    clients = installFakeClients(["claude", "codex", "antigravity"]);
    const { matching } = bound("s10", "t10");
    setPin("claude.reviewer", { client: "antigravity", model: "gemini-3-pro" }, configDir());
    const noReviewer = recordedWith("s11", undefined).targets!;
    expect(noReviewer[1]).toMatchObject({ role: "reviewer", client: "antigravity" });
    expect(() => localBackend.create(dispatchOf("s11"), noReviewer)).toThrow("external_run_direct:no_reviewer");
    for (const [index, stages] of [[matching[0]], [matching[1], matching[0]], [{ ...matching[0], client: "Bad Client" }, matching[1]], [matching[0], { ...matching[1], effort: "max" }], "stages"].entries()) {
      expect(() => recordedWith(`bad-${index}`, stages)).toThrow("invalid_mod_delegation");
    }
  });

  it("refuses a dispatch whose request differs from the one recorded with the decision", () => {
    const { dispatch, matching } = bound("s5", "t5");
    expect(() => localBackend.create({ ...dispatch, complexity: "architectural" }, matching)).toThrow("external_dispatch_unbound");
    expect(() => localBackend.create({ ...dispatch, effort: "xhigh" }, matching)).toThrow("external_dispatch_unbound");
    expect(() => localBackend.create({ ...dispatch, work: "simple" }, matching)).toThrow("external_run_direct:simple_work");
    expect(localBackend.create(dispatch, matching).id).toBe(dispatch.dispatchId);
  });

  it("rechecks the delegation policy and the clients at claim and prompt-claim and refuses once they changed", () => {
    const { dispatch, matching } = bound("s6", "t6");
    const run = localBackend.create(dispatch, matching);
    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    localBackend.run("ack", { id: run.id, stage: "implementer", token: claim.token, pane: "pane-1", promptPending: true, promptAcknowledged: false });
    const previous = process.env.HERDR_JEV_DELEGATION_PRESET;
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    try {
      expect(() => localBackend.run("prompt-claim", { id: run.id, stage: "implementer", token: claim.token })).toThrow("external_run_direct:policy_changed");
    } finally {
      if (previous === undefined) delete process.env.HERDR_JEV_DELEGATION_PRESET; else process.env.HERDR_JEV_DELEGATION_PRESET = previous;
    }
    expect(localBackend.run("prompt-claim", { id: run.id, stage: "implementer", token: claim.token }).promptPending).toBe(false);

    const second = localBackend.create(bound("s7", "t7").dispatch, bound("s7", "t7").matching);
    clients.restore();
    clients = installFakeClients(["claude"]);
    expect(() => localBackend.run("claim", { id: second.id, stage: "implementer", timeoutMs: 60_000 })).toThrow("external_run_direct:models_unavailable");
  });

  it("applies the same refusals to a run created without a dispatch", () => {
    const create = (stages: PlannedStage[], extra: Record<string, unknown> = {}) => localBackend.create({ client: "claude", work: "substantive", cwd: fixture.repo,
      objectiveDigest: digest("objective"), ...extra }, stages);
    clients.restore();
    clients = installFakeClients(["claude", "antigravity"]);
    expect(() => create([{ role: "implementer", client: "claude", model: "claude-sonnet-5-5" }, { role: "reviewer", client: "antigravity", model: "gemini-3-pro" }])).toThrow("external_run_direct:no_reviewer");
    expect(() => create([{ role: "implementer", client: "kimi", model: "kimi-k3" }, { role: "reviewer", client: "claude", model: "claude-opus-5-5" }])).toThrow("external_run_direct:models_unavailable");
    expect(() => create(planned, { work: "simple" })).toThrow("external_run_direct:simple_work");
    expect(create([{ role: "implementer", client: "antigravity", model: "gemini-3-pro" }, { role: "reviewer", client: "claude", model: "claude-opus-5-5" }]).stages[0].client).toBe("antigravity");
  });
});
