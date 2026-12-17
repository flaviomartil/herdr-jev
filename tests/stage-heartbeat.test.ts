import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ExecutionBackend } from "../src/harness/backend/types.js";
import { refreshStageHeartbeats, stageEventId, withStageEvents } from "../src/orchestration/stage-events.js";
import { readEvents } from "../src/panes/events.js";
import { createTestStateDir } from "./helpers.js";

const WORKING = (id: string) => readEvents(id).filter((event) => event.type === "status" && event.status === "working").length;

describe("stage heartbeats", () => {
  let state: ReturnType<typeof createTestStateDir>;

  beforeEach(() => {
    state = createTestStateDir();
  });

  afterEach(() => {
    state.cleanup();
  });

  it("keeps writing status working events while a stage runs and stops once it settles", async () => {
    const backend = { run: () => ({}) } as unknown as ExecutionBackend;
    const run = { id: "heartbeat-run", cwd: state.stateDir };
    const tracked = withStageEvents(backend, run, undefined, 20);
    const id = stageEventId(run.id, "implementer");
    try {
      tracked.run("claim", { stage: "implementer" });
      const afterClaim = WORKING(id);
      await Bun.sleep(120);
      expect(WORKING(id)).toBeGreaterThanOrEqual(afterClaim + 2);

      tracked.run("settle", { stage: "implementer", state: "done" });
      const afterSettle = readEvents(id).length;
      await Bun.sleep(120);
      expect(readEvents(id).length).toBe(afterSettle);
    } finally {
      tracked.run("settle", { stage: "implementer", state: "done" });
    }
  });

  it("refreshes a working stage from a poll once its last event is old enough, and leaves other stages alone", async () => {
    const backend = { run: () => ({}) } as unknown as ExecutionBackend;
    const run = { id: "poll-run", cwd: state.stateDir, stages: [{ role: "implementer", state: "working", effort: "high" }, { role: "reviewer", state: "queued" }] };
    const tracked = withStageEvents(backend, run, undefined, 60_000);
    const id = stageEventId(run.id, "implementer");
    tracked.run("claim", { stage: "implementer" });
    tracked.run("settle", { stage: "implementer", state: "unknown" });
    const before = readEvents(id).length;
    refreshStageHeartbeats(run, 60_000);
    expect(readEvents(id).length).toBe(before);
    await Bun.sleep(30);
    refreshStageHeartbeats(run, 20);
    const events = readEvents(id);
    expect(events.length).toBe(before + 1);
    expect(events.at(-1)).toMatchObject({ type: "status", status: "working", role: "implementer", effort: "high", runId: "poll-run" });
    expect(readEvents(stageEventId(run.id, "reviewer")).length).toBe(0);
  });
});
