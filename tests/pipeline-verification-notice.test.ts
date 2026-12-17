import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { localBackend } from "../src/harness/backend/local/index.js";
import type { PlannedStage } from "../src/harness/backend/types.js";
import { awaitingVerification } from "../src/orchestration/pipeline.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";
import { createTempHome, createTestStateDir } from "./helpers.js";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const planned: PlannedStage[] = [
  { role: "implementer", client: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
  { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let clients: FakeClients;
let home: string;

beforeEach(() => {
  home = createTempHome();
  state = createTestStateDir();
  fixture = createLocalFixture();
  clients = installFakeClients(["claude", "codex"]);
});

afterEach(() => {
  clients.restore();
  fixture.cleanup();
  state.cleanup();
});

function reportedRun(): any {
  const run = localBackend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd: fixture.repo,
    objectiveDigest: digest("objective") }, planned);
  const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
  const handoff = join(fixture.dir, "implementer.md");
  writeFileSync(handoff, "Changed a.txt. Checks pass.\n");
  localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff });
  mkdirSync(join(state.stateDir, run.id), { recursive: true });
  writeFileSync(join(state.stateDir, run.id, "objective.md"), "objective");
  return run;
}

function cli(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8", cwd: fixture.repo, timeout: 60_000,
    env: { ...process.env, HOME: home, HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_TEST_GUARD: "1", HERDR_ENV: "1", PATH: `/usr/bin:/bin` },
  });
}

describe("awaitingVerification", () => {
  const stages = (...states: string[]) => ({ run: { id: "r1", stages: states.map((state) => ({ state })) } });

  it("reports a run whose implementer reported and whose reviewer never started", () => {
    expect(awaitingVerification(stages("reported", "queued"))).toEqual({
      reason: "verification_command_missing", stage: "reviewer",
      resume: "herdr-jev run-resume r1 --verify-command-json <path>",
    });
  });

  it.each([["working", "queued"], ["verified", "queued"], ["verified", "verified"], ["reported", "failed"], ["failed", "queued"], ["blocked", "queued"], ["unknown", "queued"]])(
    "stays silent for %s then %s", (...states) => {
      expect(awaitingVerification(stages(...states))).toBeUndefined();
    });

  it("stays silent when the run stopped for another reason", () => {
    expect(awaitingVerification({ ...stages("reported", "queued"), error: "verification_failed" })).toBeUndefined();
    expect(awaitingVerification({ mode: "direct" } as any)).toBeUndefined();
  });
});

describe("a run that stopped before verification", () => {
  it("run-status names the missing verification and the command that resumes", () => {
    const run = reportedRun();
    const result = cli(["run-status", run.id]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.run.stages.map((stage: any) => stage.state)).toEqual(["reported", "queued"]);
    expect(parsed.awaitingVerification).toEqual({ reason: "verification_command_missing", stage: "reviewer",
      resume: `herdr-jev run-resume ${run.id} --verify-command-json <path>` });
    expect(result.stderr).toContain(`herdr-jev run-resume ${run.id} --verify-command-json <path>`);
    expect(result.stderr).toMatch(/verification/i);
  });

  it("run-resume without a verification command stops, says so on stderr and in the JSON, and keeps exit code 0", () => {
    const run = reportedRun();
    const result = cli(["run-resume", run.id, "--cwd", fixture.repo]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.run.stages.map((stage: any) => stage.state)).toEqual(["reported", "queued"]);
    expect(parsed.awaitingVerification).toMatchObject({ reason: "verification_command_missing", resume: `herdr-jev run-resume ${run.id} --verify-command-json <path>` });
    expect(result.stderr).toContain(`herdr-jev run-resume ${run.id} --verify-command-json <path>`);
  });

  it("never prints the notice for a run that is not waiting for verification", () => {
    const run = localBackend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd: fixture.repo,
      objectiveDigest: digest("fresh") }, planned);
    const result = cli(["run-status", run.id]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).awaitingVerification).toBeUndefined();
    expect(result.stderr).not.toContain("run-resume");
  });
});
