import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localBackend } from "../src/harness/backend/local/index.js";
import { backendForRun, createExecutionRun } from "../src/harness/backend/select.js";
import { createWorkerRun, listHarnessRuns, listHarnessRunsAsync, resetHarnessCaches, settleWorkerRun } from "../src/harness/bridge.js";
import { buildAgentsView } from "../src/herdr/agents.js";
import { readGridWorkerRecords, registerWorkerRun, writeGridWorkers } from "../src/herdr/launcher.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { createTestStateDir } from "./helpers.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";

const ENV_KEYS = ["HERDR_ENV", "HERDR_JEV_DELEGATION_PRESET", "HERDR_JEV_CROSS_HARNESS", "HERDR_JEV_EXCLUDE_CLIENTS", "FAKE_INACTIVE"];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const planned = [
  { role: "implementer" as const, client: "claude", model: "claude-sonnet-5-5", effort: "xhigh" as const },
  { role: "reviewer" as const, client: "claude", model: "claude-opus-5-5", effort: "high" as const },
];
const noGit = async () => ({ ok: false, stdout: "", stderr: "" });

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let harness: FakeHarness | undefined;
let clients: FakeClients | undefined;
let saved: Record<string, string | undefined>;

function workerRequest(cwd: string, pane = "pane-1", handle = "jev-research-abc") {
  return { client: "claude", model: "claude-sonnet-5-5", role: "researcher", cwd, branch: "main", forkSha: null, pane, handle, objectiveDigest: digest(`${pane}${handle}`) };
}

function pipelineRequest(cwd: string) {
  return { client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd, objectiveDigest: digest("objective") };
}

function install(env: Record<string, string> = {}) {
  harness = createFakeHarness("contract", { FAKE_PROFILE: "1", ...env });
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  state = createTestStateDir();
  fixture = createLocalFixture();
  clients = installFakeClients(["claude", "codex"]);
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

describe("worker runs follow the selected backend", () => {
  it("records a worker in the local backend when a preset was chosen and closes it there", () => {
    install();
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    const run = createWorkerRun(workerRequest(fixture.repo));
    expect(run).toMatchObject({ kind: "worker", backend: "local" });
    expect(harness!.callsFor("external-run")).toEqual([]);
    expect(backendForRun(run!.id).id).toBe("local");
    expect(settleWorkerRun({ id: run!.id, state: "closed", head: null })).toMatchObject({ stages: [{ state: "closed" }] });
    expect(harness!.callsFor("external-run")).toEqual([]);
  });

  it("records a worker in ai-harness without a preset and settles it there even after the preset appears", () => {
    install();
    const run = createWorkerRun(workerRequest(fixture.repo));
    expect(run!.stages![0]!.pane).toBe("pane-1");
    expect(harness!.callsFor("external-run")).toHaveLength(1);
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    expect(settleWorkerRun({ id: run!.id, state: "done", head: null })).toMatchObject({ stages: [{ state: "done" }] });
    expect(harness!.callsFor("external-run")).toHaveLength(2);
  });

  it("reuses the live worker run for the same request and starts a new one after it closed", () => {
    const first = createWorkerRun(workerRequest(fixture.repo))!;
    expect(createWorkerRun(workerRequest(fixture.repo))!.id).toBe(first.id);
    settleWorkerRun({ id: first.id, state: "closed", head: null });
    expect(createWorkerRun(workerRequest(fixture.repo))!.id).not.toBe(first.id);
  });

  it("settles idempotently and reports a conflicting second settlement", () => {
    const run = createWorkerRun(workerRequest(fixture.repo))!;
    const closed = settleWorkerRun({ id: run.id, state: "closed", head: null })!;
    expect(closed.settled).toBeUndefined();
    expect(settleWorkerRun({ id: run.id, state: "closed", head: null })!.settled).toBeUndefined();
    expect(settleWorkerRun({ id: run.id, state: "failed", head: null })).toMatchObject({ settled: "already", stages: [{ state: "closed" }] });
  });

  it("refuses malformed worker requests and unknown runs", () => {
    expect(localBackend.createWorker({ ...workerRequest(fixture.repo), objectiveDigest: "short" })).toBeNull();
    expect(localBackend.createWorker({ ...workerRequest(fixture.repo), cwd: join(fixture.dir, "missing") })).toBeNull();
    expect(localBackend.createWorker({ ...workerRequest(fixture.repo), forkSha: "not a commit" })).toBeNull();
    expect(localBackend.createWorker({ ...workerRequest(fixture.repo), role: "bad role" })).toBeNull();
    expect(localBackend.settleWorker({ id: "00000000-0000-4000-8000-0000000000cc", state: "closed", head: null })).toBeNull();
    const run = createWorkerRun(workerRequest(fixture.repo))!;
    expect(localBackend.settleWorker({ id: run.id, state: "paused" as never, head: null })).toBeNull();
    expect(localBackend.settleWorker({ id: run.id, state: "closed", head: "zz" })).toBeNull();
  });
});

describe("run listing for the panes", () => {
  it("lists a local pipeline run with role, client, model, effort and state and no stage token", () => {
    const { run } = createExecutionRun(pipelineRequest(fixture.repo), planned);
    const [listed] = listHarnessRuns({ limit: 10, kind: "pipeline" })!;
    expect(listed).toMatchObject({ id: run.id, kind: "pipeline", client: "claude", cwd: fixture.repo,
      stages: [{ role: "implementer", client: "claude", model: "claude-sonnet-5-5", effort: "xhigh", state: "queued" },
        { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high", state: "queued" }] });
    expect(JSON.stringify(listed)).not.toContain("token");

    const claim = localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    localBackend.run("ack", { id: run.id, stage: "implementer", token: claim.token, pane: "pane-7" });
    const working = listHarnessRuns({ limit: 10, kind: "pipeline" })![0]!;
    expect(working.stages![0]).toMatchObject({ state: "working", pane: "pane-7", agent: claim.agent });
    expect(JSON.stringify(working)).not.toContain(claim.token);

    localBackend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "failed" });
    expect(listHarnessRuns({ limit: 10, kind: "pipeline" })![0]!.stages![0]!.state).toBe("failed");
  });

  it("filters by kind, working directory and limit and validates the request", () => {
    const other = join(fixture.dir, "other");
    mkdirSync(other);
    const worker = createWorkerRun(workerRequest(fixture.repo))!;
    const otherWorker = createWorkerRun(workerRequest(other, "pane-2", "jev-other"))!;
    const { run: pipeline } = createExecutionRun(pipelineRequest(fixture.repo), planned);

    const ids = (request: Parameters<typeof listHarnessRuns>[0]) => listHarnessRuns(request)!.map((entry) => entry.id);
    expect(ids({ limit: 10, kind: "worker" }).sort()).toEqual([worker.id, otherWorker.id].sort());
    expect(ids({ limit: 10, kind: "pipeline" })).toEqual([pipeline.id]);
    expect(ids({ limit: 10, kind: "all" })).toHaveLength(3);
    expect(ids({ limit: 10, kind: "all", cwd: fixture.repo }).sort()).toEqual([worker.id, pipeline.id].sort());
    expect(ids({ limit: 10, kind: "all", cwd: other })).toEqual([otherWorker.id]);
    expect(ids({ limit: 10, kind: "all", cwd: join(fixture.dir, "elsewhere") })).toEqual([]);
    expect(ids({ limit: 2, kind: "all" })).toHaveLength(2);
    expect(ids({ limit: 1, kind: "all" })).toEqual([pipeline.id]);
    expect(localBackend.list({ limit: 0, kind: "all" })).toBeNull();
    expect(localBackend.list({ limit: 501, kind: "all" })).toBeNull();
    expect(localBackend.list({ limit: 10, kind: "bogus" as never })).toBeNull();
  });

  it("merges the runs of both backends without duplicates, newest first", async () => {
    const local = localBackend.createWorker(workerRequest(fixture.repo, "pane-1", "jev-local"))!;
    install();
    const remote = createWorkerRun(workerRequest(fixture.repo, "pane-2", "jev-remote"))!;
    expect(remote.id).not.toBe(local.id);

    const sync = listHarnessRuns({ limit: 10, kind: "worker" })!;
    expect(sync.map((run) => run.id).sort()).toEqual([local.id, remote.id].sort());
    const async = (await listHarnessRunsAsync({ limit: 10, kind: "worker" }))!;
    expect(async.map((run) => run.id)).toEqual(sync.map((run) => run.id));
    expect(sync.map((run) => run.createdAt)).toEqual([...sync.map((run) => run.createdAt as string)].sort().reverse());

    const file = join(harness!.dir, "state.json");
    const fakeState = JSON.parse(readFileSync(file, "utf8"));
    fakeState.runs.push({ ...local });
    writeFileSync(file, JSON.stringify(fakeState));
    const withDuplicate = listHarnessRuns({ limit: 10, kind: "worker" })!;
    expect(withDuplicate.map((run) => run.id).sort()).toEqual([local.id, remote.id].sort());
  });

  it("returns only the remote list unchanged when no local run exists and nothing when neither backend answers", () => {
    expect(listHarnessRuns({ limit: 10, kind: "all" })).toEqual([]);
    install();
    expect(listHarnessRuns({ limit: 10, kind: "worker" })).toEqual([]);
    const run = createWorkerRun(workerRequest(fixture.repo))!;
    expect(listHarnessRuns({ limit: 10, kind: "worker" })!.map((entry) => entry.id)).toEqual([run.id]);
  });
});

describe("agents pane rows", () => {
  function register(callerPaneId: string, pane: string, cwd: string) {
    writeGridWorkers(callerPaneId, [{ paneId: pane, handle: `jev-${pane}`, cwd, branch: "main", forkSha: digest("fork").slice(0, 40) }]);
    return registerWorkerRun({ client: "claude", model: "claude-sonnet-5-5", role: "researcher", cwd, pane, handle: `jev-${pane}`, prompt: `prompt ${pane}`, callerPaneId });
  }

  it("shows the state of a local worker run and keeps only the runs the session owns", async () => {
    const own = register("caller-1", "pane-1", fixture.repo)!;
    const stranger = register("caller-2", "pane-2", fixture.repo)!;
    expect(backendForRun(own).id).toBe("local");
    expect(backendForRun(stranger).id).toBe("local");

    const groups = await buildAgentsView("caller-1", { workers: readGridWorkerRecords("caller-1"), overviewData: [], runs: [], git: noGit });
    const rows = groups.flatMap((group) => group.rows);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ paneId: "pane-1", runId: own, runState: "working", run: "worker: working" });
    expect(rows.some((row) => row.runId === stranger)).toBe(false);

    settleWorkerRun({ id: own, state: "closed", head: null });
    const closed = await buildAgentsView("caller-1", { workers: readGridWorkerRecords("caller-1"), overviewData: [], runs: [], git: noGit });
    expect(closed.flatMap((group) => group.rows)[0]).toMatchObject({ runId: own, runState: "closed" });
  });

  it("shows workers recorded by either backend in the same view", async () => {
    const local = register("caller-1", "pane-1", fixture.repo)!;
    install();
    writeGridWorkers("caller-1", [
      ...readGridWorkerRecords("caller-1"),
      { paneId: "pane-2", handle: "jev-pane-2", cwd: fixture.repo, branch: "main", forkSha: digest("fork").slice(0, 40) },
    ]);
    const remote = registerWorkerRun({ client: "claude", model: "claude-sonnet-5-5", role: "researcher", cwd: fixture.repo, pane: "pane-2", handle: "jev-pane-2", prompt: "prompt two", callerPaneId: "caller-1" })!;
    expect(backendForRun(remote).id).toBe("ai-harness");

    const groups = await buildAgentsView("caller-1", { workers: readGridWorkerRecords("caller-1"), overviewData: [], runs: [], git: noGit });
    const rows = groups.flatMap((group) => group.rows);
    expect(rows.map((row) => [row.paneId, row.runId, row.runState]).sort()).toEqual([["pane-1", local, "working"], ["pane-2", remote, "working"]].sort());
  });
});

describe("worker runs when delegation is switched off", () => {
  it("records the worker run locally when the binary is inactive", () => {
    install({ FAKE_INACTIVE: "1" });
    const run = createWorkerRun(workerRequest(fixture.repo));
    expect(run).toMatchObject({ kind: "worker", backend: "local" });
    expect(backendForRun(run!.id).id).toBe("local");
  });
});
