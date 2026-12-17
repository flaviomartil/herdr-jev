import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { backendForRun, recordRunBackend } from "../src/harness/backend/select.js";
import { localBackend } from "../src/harness/backend/local/index.js";
import { workspaceReviewContext, type ReviewContextPins } from "../src/harness/backend/local/review-context.js";
import { readEvidence } from "../src/harness/backend/local/review-report.js";
import { DELEGATION_INACTIVE, resetHarnessCaches } from "../src/harness/bridge.js";
import { buildAgentsView } from "../src/herdr/agents.js";
import * as clientModule from "../src/herdr/client.js";
import { eventsFile } from "../src/panes/events.js";
import { stageEventId } from "../src/orchestration/stage-events.js";
import { listHarnessRuns } from "../src/harness/bridge.js";
import * as launcher from "../src/herdr/launcher.js";
import type { PipelinePlan, TriageDecision } from "../src/types/index.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { createTestStateDir } from "./helpers.js";
import { REVIEW_FINDING, createLocalFixture, reviewReportSource, type LocalFixture } from "./local-fixture.js";

const originalLauncher = { ...launcher };
const originalClient = { ...clientModule };
const launches: Array<{ client: string; role: string; model: string; pane: string; runId?: string }> = [];
let afterLaunch: () => void = () => {};
let runPipeline: typeof import("../src/orchestration/pipeline.js").runPipeline;
let resumePipeline: typeof import("../src/orchestration/pipeline.js").resumePipeline;
const { planExecution } = await import("../src/pipelines/planner.js");

const FAKE_CLIENT = `
const { writeFileSync } = require("node:fs");
const text = process.argv.slice(2).join("\\n");
const handoff = /to (\\S+implementer\\.md):/.exec(text)?.[1];
if (handoff) {
  writeFileSync(handoff, "Changed a.txt. Checks pass.\\n");
  process.exit(0);
}
if (process.env.FAKE_REVIEW === "reject") {
  console.log("a.txt is wrong");
  ${reviewReportSource(REVIEW_FINDING)}
  console.log("REVIEW_GATE_VERDICT: CHANGES_REQUIRED");
} else {
  console.log("looks good");
  ${reviewReportSource("[]")}
  console.log("REVIEW_GATE_VERDICT: APPROVE");
}
`;

beforeAll(async () => {
  mock.module("../src/herdr/launcher.js", () => ({
    ...originalLauncher,
    launchStageInHerdr: async (input: { client: string; stage: { role: string; model: string }; handoffPrompt: string; runId?: string }) => {
      const pane = `pane-${launches.length + 1}`;
      launches.push({ client: input.client, role: input.stage.role, model: input.stage.model, pane, runId: input.runId });
      const binary = Bun.which(input.client === "antigravity" ? "agy" : input.client)!;
      const result = Bun.spawnSync([binary, input.handoffPrompt], { env: process.env });
      if (result.exitCode !== 0) return { ok: false, ackStatus: "rejected", error: "fake client failed", commandText: "" };
      afterLaunch();
      return { ok: true, paneId: pane, ackStatus: "accepted", commandText: "" };
    },
  }));
  mock.module("../src/herdr/client.js", () => ({
    ...originalClient,
    createHerdrClient: () => ({
      waitFor: async () => ({ ok: true, stdout: '{"state":"done"}', stderr: "", code: 0 }),
      readAgent: async () => ({ ok: true, stdout: "screen", stderr: "", code: 0 }),
      getAgent: async () => ({ ok: false, stdout: "", stderr: "", code: 1 }),
      notify: async () => ({ ok: true, stdout: "", stderr: "", code: 0 }),
    }),
  }));
  ({ runPipeline, resumePipeline } = await import("../src/orchestration/pipeline.js"));
});

afterAll(() => {
  mock.module("../src/herdr/launcher.js", () => originalLauncher);
  mock.module("../src/herdr/client.js", () => originalClient);
});

const triage: TriageDecision = { complexity: "moderate", confidence: 1, needsResearch: false, effort: "high", recommendedPipeline: "triad", latencyMs: 0, rawAnswers: {} };
const ENV_KEYS = ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_JEV_DELEGATION_PRESET", "HERDR_JEV_CROSS_HARNESS", "HERDR_JEV_EXCLUDE_CLIENTS", "FAKE_REVIEW", "FAKE_INACTIVE"];

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let clients: FakeClients | undefined;
let harness: FakeHarness | undefined;
let saved: Record<string, string | undefined>;

function plan(): PipelinePlan {
  return planExecution("update a.txt and keep the change small", "claude", triage, { forceTriad: true, requestDelegation: true });
}

function options(extra: Record<string, unknown> = {}) {
  return { delegation: {}, timeoutMs: 60_000, cwd: fixture.repo, wait: true, verifyCommandJson: fixture.command("verify-pass"), verifyTimeoutMs: 20_000, ...extra };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HERDR_ENV = "1";
  process.env.HERDR_PANE_ID = "w1:p1";
  state = createTestStateDir();
  fixture = createLocalFixture();
  launches.length = 0;
  afterLaunch = () => {};
  clients = installFakeClients(["claude", "codex"], FAKE_CLIENT);
  resetHarnessCaches();
});

afterEach(() => {
  harness?.restore();
  harness = undefined;
  clients?.restore();
  clients = undefined;
  fixture.cleanup();
  state.cleanup();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  resetHarnessCaches();
});

describe("delegated run without ai-harness", () => {
  it("plans from the preset, launches both stages, verifies, judges and closes the run", async () => {
    const pipelinePlan = plan();
    expect(pipelinePlan.delegation).toMatchObject({ mode: "delegate", profile: { id: "preset:mixed" } });
    const result = await runPipeline(pipelinePlan, options()) as any;
    expect(result.error).toBeUndefined();
    expect(result.run.backend).toBe("local");
    expect(result.run.stages.map((stage: any) => [stage.role, stage.state])).toEqual([["implementer", "verified"], ["reviewer", "verified"]]);
    expect(launches.map((launch) => [launch.role, launch.client])).toEqual([["implementer", "codex"]]);
    expect(result.run.stages[0].client).toBe("codex");
    expect(result.run.stages[1].client).toBe("claude");

    const identity = { client: result.run.client, session: result.run.id, cwd: fixture.repo };
    expect(await localBackend.reviewStatus(identity)).toMatchObject({ ok: true, value: { status: "ready" } });
    expect(await localBackend.reviewFindings(identity)).toMatchObject({ value: { scopes: [{ verdict: "APPROVE" }] } });
    expect(backendForRun(result.run.id).id).toBe("local");
    expect(result.projection).toMatch(/run\.json$/);
  });

  it("reviews the work the implementer committed from the head the run started at", async () => {
    const started = spawnSync("/usr/bin/git", ["-C", fixture.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    afterLaunch = () => fixture.commit("a.txt", "one\nimplemented\n");
    const result = await runPipeline(plan(), options()) as any;
    expect(result.error).toBeUndefined();
    expect(result.run.stages.map((stage: any) => stage.state)).toEqual(["verified", "verified"]);
    const identity = { client: result.run.client, session: result.run.id, cwd: fixture.repo };
    const status = await localBackend.reviewStatus(identity) as any;
    const pins = readEvidence(status.value.verification_digest).reviewContext as ReviewContextPins;
    expect(pins.base).toBe(started);
    expect(pins.head).not.toBe(started);
    expect(workspaceReviewContext(fixture.repo, pins.base, pins.head).files.map((file) => file.path)).toEqual(["a.txt"]);
  });

  it("shows both stages as agents with role, client, model, effort and state, and ends them when they close", async () => {
    const result = await runPipeline(plan(), options()) as any;
    const events = (role: string) => readFileSync(eventsFile(stageEventId(result.run.id, role)), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const [implementer, reviewer] = result.run.stages;
    expect(launches[0]!.runId).toBe(result.run.id);
    expect(events("implementer")[0]).toMatchObject({ type: "start", cli: implementer.client, model: implementer.model, effort: implementer.effort, role: "implementer", parent: "w1:p1", cwd: fixture.repo });
    expect(events("reviewer")[0]).toMatchObject({ type: "start", cli: reviewer.client, model: reviewer.model, effort: reviewer.effort, role: "reviewer", parent: "w1:p1" });
    expect(events("implementer").at(-1)).toMatchObject({ type: "exit", outcome: "done" });
    expect(events("reviewer").at(-1)).toMatchObject({ type: "exit", outcome: "done" });

    const groups = await buildAgentsView("w1:p1", { overviewData: [], runs: [], harnessRuns: listHarnessRuns({ limit: 100, kind: "all" }),
      git: async () => ({ ok: false, stdout: "", stderr: "" }),
      workers: [{ paneId: launches[0]!.pane, handle: "jev-impl", cwd: fixture.repo, runId: launches[0]!.runId, role: "implementer", client: implementer.client, model: implementer.model }] });
    expect(groups[0]!.rows[0]).toMatchObject({ role: "implementer", client: implementer.client, model: implementer.model, effort: "xhigh", runState: "verified", runId: result.run.id,
      run: "implementer/xhigh: verified" });
  });

  it("marks the reviewer stage failed in the event stream when changes are requested", async () => {
    process.env.FAKE_REVIEW = "reject";
    const result = await runPipeline(plan(), options()) as any;
    const last = (role: string) => readFileSync(eventsFile(stageEventId(result.run.id, role)), "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1);
    expect(last("implementer")).toMatchObject({ type: "exit", outcome: "done", role: "implementer" });
    expect(last("reviewer")).toMatchObject({ type: "exit", outcome: "failed", code: 1, role: "reviewer" });
  });

  it("keeps every stage on the session client when cross-harness is disabled", async () => {
    process.env.HERDR_JEV_CROSS_HARNESS = "0";
    const pipelinePlan = plan();
    expect(pipelinePlan.delegation).toMatchObject({ mode: "delegate", profile: { id: "preset:solo" } });
    const result = await runPipeline(pipelinePlan, options()) as any;
    expect(result.run.stages.map((stage: any) => [stage.client, stage.state])).toEqual([["claude", "verified"], ["claude", "verified"]]);
    expect(launches.map((launch) => launch.client)).toEqual(["claude"]);
  });

  it("stops at changes requested, fails the reviewer stage and keeps the findings", async () => {
    process.env.FAKE_REVIEW = "reject";
    const result = await runPipeline(plan(), options()) as any;
    expect(result.run.stages.map((stage: any) => [stage.role, stage.state])).toEqual([["implementer", "reported"], ["reviewer", "failed"]]);
    const identity = { client: result.run.client, session: result.run.id, cwd: fixture.repo };
    expect(await localBackend.reviewStatus(identity)).toMatchObject({ value: { status: "changes_required" } });
    expect(await localBackend.reviewFindings(identity)).toMatchObject({ value: { status: "changes_required", scopes: [{ verdict: "CHANGES_REQUIRED", findings: expect.stringContaining("a.txt is wrong") }] } });
  });

  it("stops before the review when the verification command fails", async () => {
    const result = await runPipeline(plan(), options({ verifyCommandJson: fixture.command("verify-fail") })) as any;
    expect(result.error).toBe("verification_failed");
    expect(result.run.stages.map((stage: any) => stage.state)).toEqual(["reported", "queued"]);
  });

  it("resumes a stopped run on the backend that created it", async () => {
    const first = await runPipeline(plan(), options({ verifyCommandJson: fixture.command("verify-fail") })) as any;
    expect(first.error).toBe("verification_failed");
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    expect(backendForRun(first.run.id).id).toBe("local");
    const resumed = await resumePipeline(first.run.id, options()) as any;
    expect(resumed.run.stages.map((stage: any) => stage.state)).toEqual(["verified", "verified"]);
    expect(harness.callsFor("external-run")).toEqual([]);
  });

  it("honors an explicit preset in the execution even when ai-harness is installed", async () => {
    harness = createFakeHarness("contract", { FAKE_PROFILE: "1" });
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    const result = await runPipeline(plan(), options()) as any;
    expect(result.run.backend).toBe("local");
    expect(result.run.stages.map((stage: any) => [stage.client, stage.state])).toEqual([["claude", "verified"], ["claude", "verified"]]);
    expect(harness.callsFor("external-run")).toEqual([]);
    expect(harness.callsFor("delegation-plan")).toEqual([]);
  });
});

describe("delegation switched off while a run is in progress", () => {
  it("ends the run with an explicit blocked state and reason instead of throwing", async () => {
    const stages = [{ id: "implementer", role: "implementer", client: "claude", model: "claude-sonnet-5-5" }, { id: "reviewer", role: "reviewer", client: "claude", model: "claude-opus-5-5" }];
    harness = createFakeHarness("contract", { FAKE_PROFILE: "routed", FAKE_PIPELINE_STAGES: JSON.stringify(stages) });
    afterLaunch = () => { process.env.FAKE_INACTIVE = "1"; };
    const result = await runPipeline(plan(), options()) as any;
    expect(result.error).toBe(DELEGATION_INACTIVE);
    expect(result.run).toMatchObject({ backend: "ai-harness", state: "blocked", reason: DELEGATION_INACTIVE });
    expect(Array.isArray(result.run.stages)).toBe(true);
    expect(launches).toHaveLength(1);
    expect(backendForRun(result.run.id).id).toBe("ai-harness");
  });

  it("falls back to the local backend for a new run once the binary is inactive", async () => {
    harness = createFakeHarness("contract", { FAKE_INACTIVE: "1" });
    const result = await runPipeline(plan(), options()) as any;
    expect(result.run.backend).toBe("local");
    expect(result.run.stages.map((stage: any) => stage.state)).toEqual(["verified", "verified"]);
    recordRunBackend(result.run.id, "local");
  });
});
