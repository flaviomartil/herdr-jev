import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localBackend } from "../src/harness/backend/local/index.js";
import { modDispatchId } from "../src/harness/backend/local/mod.js";
import { backendForObservation, backendForReview, backendForRun, createExecutionRun, recordModDelegation, recordRunBackend, selectExecutionBackend } from "../src/harness/backend/select.js";
import { DELEGATION_INACTIVE, createWorkerRun, resetHarnessCaches, resolveHarnessDelegation } from "../src/harness/bridge.js";
import { describeRun, resumePipeline } from "../src/orchestration/pipeline.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createTestStateDir } from "./helpers.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";

const ENV_KEYS = ["HERDR_ENV", "HERDR_JEV_DELEGATION_PRESET", "HERDR_JEV_CROSS_HARNESS", "HERDR_JEV_EXCLUDE_CLIENTS", "FAKE_INACTIVE"];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const planned = [
  { role: "implementer" as const, client: "claude", model: "claude-sonnet-5-5", effort: "xhigh" as const },
  { role: "reviewer" as const, client: "claude", model: "claude-opus-5-5", effort: "high" as const },
];

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let clients: FakeClients | undefined;
let harness: FakeHarness | undefined;
let saved: Record<string, string | undefined>;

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


describe("execution backend selection", () => {
  it("uses the local backend when no ai-harness binary is available", () => {
    expect(selectExecutionBackend().id).toBe("local");
  });

  it("uses the ai-harness backend when it is available and no preset was chosen", () => {
    install();
    expect(selectExecutionBackend().id).toBe("ai-harness");
  });

  it("uses the local backend for an explicit preset even when ai-harness is available", () => {
    install();
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    expect(selectExecutionBackend().id).toBe("local");
    const { backend, run } = createExecutionRun(pipelineRequest(fixture.repo), planned);
    expect(backend.id).toBe("local");
    expect(run.backend).toBe("local");
    expect(harness!.callsFor("external-run")).toEqual([]);
  });

  it("keeps a run on the backend that created it after the availability changes", () => {
    const local = createExecutionRun(pipelineRequest(fixture.repo), planned);
    recordRunBackend(local.run.id, local.backend.id);
    install();
    expect(selectExecutionBackend().id).toBe("ai-harness");
    expect(backendForRun(local.run.id).id).toBe("local");
    expect(backendForRun(local.run.id).run("status", { id: local.run.id }).stages[0].state).toBe("queued");
    expect(harness!.callsFor("external-run")).toEqual([]);

    const remoteId = "00000000-0000-4000-8000-0000000000aa";
    recordRunBackend(remoteId, "ai-harness");
    harness!.restore();
    harness = undefined;
    expect(selectExecutionBackend().id).toBe("local");
    expect(backendForRun(remoteId).id).toBe("ai-harness");
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    expect(backendForRun(remoteId).id).toBe("ai-harness");
  });

  it("falls back to the ai-harness backend for an unrecorded run it does not own", () => {
    expect(backendForRun("00000000-0000-4000-8000-0000000000bb").id).toBe("ai-harness");
  });

  it("prunes review markers older than 30 days when recording a new one", () => {
    const directory = join(state.stateDir, "review-backends");
    mkdirSync(directory, { recursive: true });
    const oldMarker = join(directory, "old.json");
    const recentMarker = join(directory, "recent.json");
    writeFileSync(oldMarker, "{}");
    writeFileSync(recentMarker, "{}");
    const now = Date.now() / 1000;
    utimesSync(oldMarker, now - 31 * 24 * 60 * 60, now - 31 * 24 * 60 * 60);
    utimesSync(recentMarker, now - 24 * 60 * 60, now - 24 * 60 * 60);

    backendForReview("prune-session", fixture.repo, "claude");

    expect(existsSync(oldMarker)).toBe(false);
    expect(existsSync(recentMarker)).toBe(true);
    expect(readdirSync(directory).some((entry) => entry !== "recent.json")).toBe(true);
  });
});

describe("delegation switched off in ai-harness", () => {
  it("plans locally and selects the local backend once the binary answers delegation_inactive", () => {
    install({ FAKE_INACTIVE: "1" });
    const decision = resolveHarnessDelegation("claude", true, { complexity: "moderate" });
    expect(decision).toMatchObject({ mode: "delegate", profile: { id: "preset:mixed" } });
    expect(harness!.callsFor("delegation-plan")).toHaveLength(1);
    expect(selectExecutionBackend().id).toBe("local");
    resolveHarnessDelegation("claude", true, { complexity: "moderate" });
    expect(harness!.callsFor("delegation-plan")).toHaveLength(1);
  });

  it("recovers the ai-harness backend and its plan once the inactive observation expires", () => {
    install({ FAKE_INACTIVE: "1" });
    expect(resolveHarnessDelegation("claude", true, { complexity: "moderate" })).toMatchObject({ mode: "delegate", profile: { id: "preset:mixed" } });
    expect(selectExecutionBackend().id).toBe("local");
    delete process.env.FAKE_INACTIVE;
    expect(selectExecutionBackend().id).toBe("local");
    const realNow = Date.now;
    Date.now = () => realNow() + 59_000;
    try { expect(selectExecutionBackend().id).toBe("local"); } finally { Date.now = realNow; }
    Date.now = () => realNow() + 61_000;
    try {
      expect(selectExecutionBackend().id).toBe("ai-harness");
      expect(resolveHarnessDelegation("claude", true, { complexity: "moderate" })).toMatchObject({ mode: "delegate", profile: { id: "fake-profile" } });
    } finally {
      Date.now = realNow;
    }
  });

  it("creates the run locally when the binary refuses to create it", () => {
    install({ FAKE_INACTIVE: "1" });
    expect(selectExecutionBackend().id).toBe("ai-harness");
    const { backend, run } = createExecutionRun(pipelineRequest(fixture.repo), planned);
    expect(backend.id).toBe("local");
    expect(run).toMatchObject({ kind: "pipeline", backend: "local" });
    expect(harness!.callsFor("external-run")).toHaveLength(1);
    expect(selectExecutionBackend().id).toBe("local");
  });

  it("does not hide other binary errors behind the local backend", () => {
    harness = createFakeHarness("unknown");
    expect(() => createExecutionRun(pipelineRequest(fixture.repo), planned)).toThrow("unknown_command");
  });

  it("ends a run created in ai-harness with an explicit state and reason instead of an exception", async () => {
    install({ FAKE_PIPELINE_STAGES: JSON.stringify([{ id: "implementer", role: "implementer", client: "claude", model: "claude-sonnet-5-5" }]) });
    const id = "00000000-0000-4000-8000-0000000000aa";
    const created = aiBackendCreate();
    expect(created.id).toBe(id);
    recordRunBackend(id, "ai-harness");
    process.env.FAKE_INACTIVE = "1";
    process.env.HERDR_ENV = "1";

    const described = describeRun(id);
    expect(described).toMatchObject({ run: { id, backend: "ai-harness", state: "blocked", reason: DELEGATION_INACTIVE } });
    expect("projection" in described).toBe(false);

    const resumed = await resumePipeline(id, { delegation: {}, timeoutMs: 60_000, cwd: fixture.repo });
    expect(resumed).toMatchObject({ error: DELEGATION_INACTIVE, run: { id, backend: "ai-harness", state: "blocked", reason: DELEGATION_INACTIVE } });
    expect(backendForRun(id).id).toBe("ai-harness");
  });

  function aiBackendCreate() {
    return backendForRun("00000000-0000-4000-8000-0000000000aa").create(pipelineRequest(fixture.repo), planned);
  }

  it("keeps the review and the dispatch decision on the backend that recorded them after the preset changes", () => {
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    expect(backendForReview("review-one", fixture.repo, "claude").id).toBe("local");
    const request = { session: "s1", turn: "t1", client: "claude", role: "advisor", work: "substantive", complexity: "moderate", availableModels: [], availableClients: [],
      objectiveDigest: digest("objective"), repositoryDigest: digest(fixture.repo), shadow: false };
    expect(recordModDelegation(request).activation).toBe("active");
    delete process.env.HERDR_JEV_DELEGATION_PRESET;
    install();
    expect(selectExecutionBackend().id).toBe("ai-harness");
    expect(backendForReview("review-one", fixture.repo, "claude").id).toBe("local");
    expect(backendForObservation("s1", "t1").id).toBe("local");

    expect(backendForReview("review-two", fixture.repo, "claude").id).toBe("ai-harness");
    process.env.HERDR_JEV_DELEGATION_PRESET = "solo";
    expect(selectExecutionBackend().id).toBe("local");
    expect(backendForReview("review-two", fixture.repo, "claude").id).toBe("ai-harness");
  });

  describe("a dispatch recorded in ai-harness when it reports delegation inactive", () => {
    const dispatchRequest = () => ({ session: "s-fall", turn: "t-fall", client: "claude", role: "advisor", work: "substantive", complexity: "moderate", availableModels: [],
      availableClients: ["claude", "codex"], objectiveDigest: digest("objective"), repositoryDigest: digest(realpathSync(fixture.repo)), shadow: false });
    const id = () => modDispatchId("s-fall", "t-fall");
    const mark = (directory: string, name: string) => {
      mkdirSync(join(state.stateDir, directory), { recursive: true });
      writeFileSync(join(state.stateDir, directory, `${name}.json`), JSON.stringify({ backend: "ai-harness" }));
    };

    it("keeps its observation where the fallback recorded it", () => {
      install();
      mark("mod-backends", id());
      expect(backendForObservation("s-fall", "t-fall").id).toBe("ai-harness");
      process.env.FAKE_INACTIVE = "1";
      const observation = recordModDelegation(dispatchRequest());
      expect(observation.id).toBe(id());
      delete process.env.FAKE_INACTIVE;
      expect(backendForObservation("s-fall", "t-fall").id).toBe("local");
      expect(backendForObservation("s-fall", "t-fall").modDelegation({ session: "s-fall", turn: "t-fall" }, "status")?.id).toBe(observation.id);
      expect(recordModDelegation(dispatchRequest()).id).toBe(observation.id);
    });

    it("never moves a dispatch to the local backend once ai-harness holds its run", () => {
      install();
      mark("mod-backends", id());
      mark("run-backends", id());
      process.env.FAKE_INACTIVE = "1";
      expect(() => recordModDelegation(dispatchRequest())).toThrow("delegation_inactive");
      expect(localBackend.modDelegation({ session: "s-fall", turn: "t-fall" }, "status")).toBeNull();
      expect(() => createExecutionRun({ ...pipelineRequest(fixture.repo), dispatchId: id(), session: "s-fall", turn: "t-fall" }, planned)).toThrow("delegation_inactive");
      expect(existsSync(join(state.stateDir, "local-harness", "runs.db"))).toBe(false);
      expect(backendForObservation("s-fall", "t-fall").id).toBe("ai-harness");
    });
  });

  it("sends the local stage targets only to the local backend", () => {
    const request = { session: "s-targets", turn: "t1", client: "claude", role: "advisor", work: "substantive", complexity: "moderate", availableModels: [], availableClients: [],
      objectiveDigest: digest("objective"), repositoryDigest: digest(fixture.repo), shadow: false, stages: planned };
    install();
    try { recordModDelegation(request); } catch {}
    const sent = harness!.callsFor("mod-delegation");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.join(" ")).not.toContain("stages");
    expect(sent[0]!.join(" ")).toContain("s-targets");
    harness!.restore();
    harness = undefined;
    resetHarnessCaches();
    expect(recordModDelegation({ ...request, session: "s-local" }).targets).toEqual(planned);
  });

  it("treats a mistyped preset as not chosen: keeps ai-harness, warns once and never sends a worker run to the local backend", () => {
    install();
    process.env.HERDR_JEV_DELEGATION_PRESET = "sollo-warning";
    const written: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      expect(selectExecutionBackend().id).toBe("ai-harness");
      expect(selectExecutionBackend().id).toBe("ai-harness");
      expect(resolveHarnessDelegation("claude", true, { complexity: "moderate" })).toMatchObject({ mode: "delegate", profile: { id: "fake-profile" } });
      createWorkerRun({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: fixture.repo, pane: "p1", handle: "h1", objectiveDigest: digest("worker") });
    } finally {
      process.stderr.write = original;
    }
    expect(written.filter((line) => line.includes("sollo-warning"))).toHaveLength(1);
    expect(written.join("")).toContain("expected one of solo, mixed");
    expect(localBackend.list({ limit: 10, kind: "all" })).toEqual([]);
    expect(harness!.callsFor("external-run").some((call) => call.includes("worker-create"))).toBe(true);
  });
});
