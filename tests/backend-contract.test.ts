import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aiHarnessBackend } from "../src/harness/backend/ai-harness.js";
import { localBackend } from "../src/harness/backend/local/index.js";
import type { ExecutionBackend, PlannedStage } from "../src/harness/backend/types.js";
import { resetHarnessCaches } from "../src/harness/bridge.js";
import { eventsFile } from "../src/panes/events.js";
import { stageEventId, withStageEvents } from "../src/orchestration/stage-events.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";
import { createTestStateDir } from "./helpers.js";

const planned: PlannedStage[] = [
  { role: "implementer", client: "claude", model: "claude-sonnet-5-5", effort: "xhigh" },
  { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
];
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

interface Harnessed {
  name: string;
  backend: () => ExecutionBackend;
  up: () => void;
  down: () => void;
}

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let fake: FakeHarness | undefined;
let clients: FakeClients;

const backends: Harnessed[] = [
  { name: "local", backend: () => localBackend, up: () => {}, down: () => {} },
  {
    name: "ai-harness double",
    backend: () => aiHarnessBackend,
    up: () => {
      fake = createFakeHarness("contract", { FAKE_PROFILE: "1", FAKE_PIPELINE_STAGES: JSON.stringify([
        { id: "implementer", role: "implementer", client: "claude", model: "claude-sonnet-5-5", effort: "xhigh" },
        { id: "reviewer", role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
      ]) });
    },
    down: () => { fake?.restore(); fake = undefined; },
  },
];

beforeEach(() => {
  state = createTestStateDir();
  fixture = createLocalFixture();
  clients = installFakeClients(["claude", "codex"]);
  resetHarnessCaches();
});

afterEach(() => {
  clients.restore();
  fixture.cleanup();
  state.cleanup();
  resetHarnessCaches();
});

describe.each(backends)("execution backend contract: $name", (entry) => {
  beforeEach(() => entry.up());
  afterEach(() => entry.down());

  it("creates a run, claims, settles, verifies and judges both stages through the same interface", async () => {
    const backend = entry.backend();
    const run = backend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive",
      cwd: fixture.repo, objectiveDigest: digest("objective") }, planned);
    expect(typeof run.id).toBe("string");
    expect(run.stages.map((stage: any) => [stage.role, stage.state])).toEqual([["implementer", "queued"], ["reviewer", "queued"]]);

    const claim = backend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    expect(typeof claim.token).toBe("string");
    expect(typeof claim.agent).toBe("string");
    backend.run("ack", { id: run.id, stage: "implementer", token: claim.token, pane: "pane-1" });

    const handoff = join(fixture.dir, "implementer.md");
    writeFileSync(handoff, "Changed a.txt. Checks pass.\n");
    const settled = backend.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff });
    expect(settled.state).toBe("reported");
    expect(settled.handoffDigest).toBe(digest("Changed a.txt. Checks pass.\n"));
    expect(backend.run("handoff", { path: handoff })).toEqual({ text: "Changed a.txt. Checks pass.\n", digest: digest("Changed a.txt. Checks pass.\n") });

    const identity = { client: "claude", session: run.id, cwd: fixture.repo };
    const verified = await backend.reviewVerify({ ...identity, commandJson: fixture.command("verify-pass"), scopes: ["default"] });
    expect(verified).toMatchObject({ ok: true, value: { status: "pending_review" } });
    backend.run("verify", { id: run.id, stage: "implementer" });
    expect(backend.run("status", { id: run.id }).stages[0].state).toBe("verified");

    const reviewer = backend.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 });
    const judged = await backend.reviewJudge({ ...identity, commandJson: fixture.command("reviewer-approve"), scope: "default" });
    expect(judged).toMatchObject({ ok: true, value: { status: "ready" } });
    expect(await backend.reviewStatus(identity)).toMatchObject({ ok: true, value: { status: "ready" } });
    const findings = await backend.reviewFindings(identity);
    expect(findings).toMatchObject({ ok: true, value: { status: "ready", scopes: [{ name: "default", verdict: "APPROVE" }] } });

    const reviewHandoff = join(fixture.dir, "reviewer.md");
    writeFileSync(reviewHandoff, "Independent review recorded.\n");
    backend.run("settle", { id: run.id, stage: "reviewer", token: reviewer.token, state: "done", handoff: reviewHandoff });
    backend.run("verify", { id: run.id, stage: "reviewer" });
    expect(backend.run("status", { id: run.id }).stages.map((stage: any) => stage.state)).toEqual(["verified", "verified"]);
  });

  it("announces each stage as an agent in the pane event stream with role, cli, model, effort and state", async () => {
    const backend = entry.backend();
    const run = backend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive",
      cwd: fixture.repo, objectiveDigest: digest("objective") }, planned);
    const tracked = withStageEvents(backend, run, "w1:p1");
    const events = (role: string) => readFileSync(eventsFile(stageEventId(run.id, role)), "utf8").trim().split("\n").map((line) => JSON.parse(line));

    const claim = tracked.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    tracked.run("ack", { id: run.id, stage: "implementer", token: claim.token, pane: "pane-1" });
    const [implementer, reviewer] = run.stages;
    expect(events("implementer")[0]).toMatchObject({ type: "start", cli: implementer.client, model: implementer.model, effort: implementer.effort,
      role: "implementer", runId: run.id, parent: "w1:p1", cwd: fixture.repo });
    expect(events("implementer").at(-1)).toMatchObject({ type: "status", status: "working", paneId: "pane-1", role: "implementer" });

    const handoff = join(fixture.dir, "implementer.md");
    writeFileSync(handoff, "Changed a.txt. Checks pass.\n");
    tracked.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "done", handoff });
    expect(events("implementer").at(-1)).toMatchObject({ type: "status", status: "idle", reason: "reported" });
    const identity = { client: "claude", session: run.id, cwd: fixture.repo };
    await backend.reviewVerify({ ...identity, commandJson: fixture.command("verify-pass"), scopes: ["default"] });
    tracked.run("verify", { id: run.id, stage: "implementer" });
    expect(events("implementer").at(-1)).toMatchObject({ type: "exit", outcome: "done", code: 0 });

    const reviewing = tracked.run("claim", { id: run.id, stage: "reviewer", timeoutMs: 60_000 });
    expect(events("reviewer")[0]).toMatchObject({ type: "start", cli: reviewer.client, model: reviewer.model, effort: reviewer.effort, role: "reviewer", parent: "w1:p1" });
    tracked.run("settle", { id: run.id, stage: "reviewer", token: reviewing.token, state: "failed" });
    expect(events("reviewer").at(-1)).toMatchObject({ type: "exit", outcome: "failed", code: 1, role: "reviewer" });
    expect(events("reviewer").filter((event) => event.type === "start")).toHaveLength(1);
  });

  it("tracks a worker run from creation to close and lists it in the shape the panes read", async () => {
    const backend = entry.backend();
    const created = backend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "researcher", cwd: fixture.repo, branch: "main", forkSha: null,
      pane: "pane-1", handle: "jev-research-abc", objectiveDigest: digest("worker objective") });
    expect(created).toMatchObject({ kind: "worker", client: "claude", cwd: fixture.repo,
      stages: [{ role: "researcher", state: "working", model: "claude-sonnet-5-5", pane: "pane-1", agent: "jev-research-abc" }] });
    const id = created!.id;

    const listed = backend.list({ limit: 10, kind: "worker" })!;
    expect(listed.find((run) => run.id === id)).toMatchObject({ kind: "worker", stages: [{ role: "researcher", state: "working", pane: "pane-1", agent: "jev-research-abc" }] });
    expect((await backend.listAsync({ limit: 10, kind: "worker" }))!.map((run) => run.id)).toContain(id);

    const closed = backend.settleWorker({ id, state: "closed", head: null });
    expect(closed!.stages![0]!.state).toBe("closed");
    expect(backend.list({ limit: 10, kind: "worker" })!.find((run) => run.id === id)!.stages![0]!.state).toBe("closed");
    expect(backend.settleWorker({ id: "00000000-0000-4000-8000-00000000ffff", state: "closed", head: null })).toBeNull();
  });
});
