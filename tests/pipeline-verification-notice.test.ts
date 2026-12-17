import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { localBackend } from "../src/harness/backend/local/index.js";
import type { PlannedStage } from "../src/harness/backend/types.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";
import { createTempHome, createTestStateDir, homeEnv } from "./helpers.js";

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
    env: { ...process.env, ...homeEnv(home), HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_TEST_GUARD: "1", HERDR_ENV: "1" },
  });
}

const HINT = (id: string) => `herdr-jev run-resume ${id} --verify-command-json <path>`;
const noticeOf = (result: { stdout: string }) => JSON.parse(result.stdout).awaitingVerification;

describe("a run that stopped for lack of a verification command", () => {
  it("is not reported while no resume has stopped for that reason", () => {
    const run = reportedRun();
    for (const args of [["run-status", run.id], ["runs", "get", run.id]]) {
      const result = cli(args);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).run.stages.map((stage: any) => stage.state)).toEqual(["reported", "queued"]);
      expect(noticeOf(result)).toBeUndefined();
      expect(result.stderr).not.toContain("run-resume");
    }
  });

  it("is reported by run-resume on stderr and in the JSON with exit code 0, and again by run-status and runs get", () => {
    const run = reportedRun();
    const resumed = cli(["run-resume", run.id, "--cwd", fixture.repo]);
    expect(resumed.status).toBe(0);
    expect(JSON.parse(resumed.stdout).run.stages.map((stage: any) => stage.state)).toEqual(["reported", "queued"]);
    expect(noticeOf(resumed)).toEqual({ reason: "verification_command_missing", stage: "reviewer", resume: HINT(run.id) });
    expect(resumed.stderr).toContain(HINT(run.id));
    for (const args of [["run-status", run.id], ["runs", "get", run.id]]) {
      const result = cli(args);
      expect(result.status).toBe(0);
      expect(noticeOf(result)).toEqual({ reason: "verification_command_missing", stage: "reviewer", resume: HINT(run.id) });
      expect(result.stderr).toContain(HINT(run.id));
    }
  });

  it("is not reported after the verification command ran and failed", () => {
    const run = reportedRun();
    expect(noticeOf(cli(["run-resume", run.id, "--cwd", fixture.repo]))).toBeDefined();
    const failed = cli(["run-resume", run.id, "--cwd", fixture.repo, "--verify-command-json", fixture.command("verify-fail")]);
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ error: "verification_failed" });
    expect(noticeOf(failed)).toBeUndefined();
    expect(failed.stderr).not.toContain("run-resume");
    for (const args of [["run-status", run.id], ["runs", "get", run.id]]) {
      const result = cli(args);
      expect(JSON.parse(result.stdout).run.stages.map((stage: any) => stage.state)).toEqual(["reported", "queued"]);
      expect(noticeOf(result)).toBeUndefined();
      expect(result.stderr).not.toContain("run-resume");
    }
  });

  it("is not reported while the verification command runs", () => {
    const run = reportedRun();
    expect(noticeOf(cli(["run-resume", run.id, "--cwd", fixture.repo]))).toBeDefined();
    const seen = join(fixture.dir, "status-during-verification.json");
    fixture.script("verify-observing", `const { spawnSync } = require("node:child_process");
const status = spawnSync(process.execPath, [${JSON.stringify(CLI)}, "run-status", ${JSON.stringify(run.id)}], { encoding: "utf8",
  env: { ...process.env, ...${JSON.stringify(homeEnv(home))}, HERDR_JEV_STATE_DIR: ${JSON.stringify(state.stateDir)}, HERDR_JEV_TEST_GUARD: "1" } });
require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ status: status.status, stdout: status.stdout, stderr: status.stderr }));
process.exit(1);`);
    const failed = cli(["run-resume", run.id, "--cwd", fixture.repo, "--verify-command-json", fixture.command("verify-observing")]);
    expect(JSON.parse(failed.stdout)).toMatchObject({ error: "verification_failed" });
    const during = JSON.parse(readFileSync(seen, "utf8"));
    expect(during.status).toBe(0);
    expect(JSON.parse(during.stdout).run.stages.map((stage: any) => stage.state)).toEqual(["reported", "queued"]);
    expect(JSON.parse(during.stdout).awaitingVerification).toBeUndefined();
    expect(during.stderr).not.toContain("run-resume");
  });

  it("is not reported after a resume without a command ran while the verification command was failing", () => {
    const run = reportedRun();
    const seen = join(fixture.dir, "resume-during-verification.json");
    fixture.script("verify-resuming", `const { spawnSync } = require("node:child_process");
const resumed = spawnSync(process.execPath, [${JSON.stringify(CLI)}, "run-resume", ${JSON.stringify(run.id)}, "--cwd", ${JSON.stringify(fixture.repo)}], { encoding: "utf8",
  env: { ...process.env, ...${JSON.stringify(homeEnv(home))}, HERDR_JEV_STATE_DIR: ${JSON.stringify(state.stateDir)}, HERDR_JEV_TEST_GUARD: "1", HERDR_ENV: "1" } });
require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ status: resumed.status, stdout: resumed.stdout }));
process.exit(1);`);
    const failed = cli(["run-resume", run.id, "--cwd", fixture.repo, "--verify-command-json", fixture.command("verify-resuming")]);
    expect(JSON.parse(failed.stdout)).toMatchObject({ error: "verification_failed" });
    const concurrent = JSON.parse(readFileSync(seen, "utf8"));
    expect(concurrent.status).toBe(0);
    expect(JSON.parse(concurrent.stdout).awaitingVerification).toBeDefined();
    for (const args of [["run-status", run.id], ["runs", "get", run.id]]) {
      const result = cli(args);
      expect(noticeOf(result)).toBeUndefined();
      expect(result.stderr).not.toContain("run-resume");
    }
  });
});
