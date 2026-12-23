import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as launcher from "../src/herdr/launcher.js";
import * as clientModule from "../src/herdr/client.js";
import { resetHarnessCaches } from "../src/harness/bridge.js";
import { resolveStateDir } from "../src/herdr/state-dir.js";
import { stageEventId } from "../src/orchestration/stage-events.js";
import { readEvents } from "../src/panes/events.js";
import type { TriageDecision } from "../src/types/index.js";
import { createTestStateDir } from "./helpers.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";

const originalLauncher = { ...launcher };
const originalClient = { ...clientModule };
let waitOutput = '{"state":"done"}';
let waitOk = true;
let replyOutput: string | undefined;
let waitCalls = 0;
let waitBlocks = false;
let finalReply = "final worker reply";
let onRead: () => void = () => {};
let readThrows = false;
let waitHangMs = 0;
let waitOverrunMs = 0;
let onWaitFor: () => void = () => {};
let launchResult: Record<string, unknown> = { ok: true, paneId: "pane-1", ackStatus: "accepted", commandText: "" };
let runPipeline: typeof import("../src/orchestration/pipeline.js").runPipeline;
const { planExecution } = await import("../src/pipelines/planner.js");

beforeAll(async () => {
  mock.module("../src/herdr/launcher.js", () => ({
    ...originalLauncher,
    launchStageInHerdr: async () => launchResult,
  }));
  mock.module("../src/herdr/client.js", () => ({
    ...originalClient,
    createHerdrClient: () => ({
      waitFor: async (input: { waitForReply?: boolean; timeoutMs?: number }) => {
        waitCalls += 1;
        onWaitFor();
        if (waitHangMs > 0) await Bun.sleep(waitHangMs);
        if (waitBlocks && !input.waitForReply) await Bun.sleep((input.timeoutMs ?? 0) + waitOverrunMs);
        if (input.waitForReply && replyOutput !== undefined) return { ok: true, stdout: replyOutput, stderr: "", code: 0 };
        return { ok: waitOk, stdout: waitOutput, stderr: "", code: waitOk ? 0 : 1 };
      },
      readAgent: async () => {
        if (readThrows) throw new Error("read failed");
        onRead();
        return { ok: true, stdout: finalReply, stderr: "", code: 0 };
      },
      notify: async () => ({ ok: true, stdout: "", stderr: "", code: 0 }),
    }),
  }));
  ({ runPipeline } = await import("../src/orchestration/pipeline.js"));
});

afterAll(() => {
  mock.module("../src/herdr/launcher.js", () => originalLauncher);
  mock.module("../src/herdr/client.js", () => originalClient);
});

const triage: TriageDecision = { complexity: "moderate", confidence: 1, needsResearch: false, effort: "high", recommendedPipeline: "triad", latencyMs: 0, rawAnswers: {} };

describe("delegated run without implementer handoff", () => {
  let harness: FakeHarness;
  let state: ReturnType<typeof createTestStateDir>;
  const savedEnv = process.env.HERDR_ENV;

  const run = (timeoutMs = 5000, claimDeadlineMs = timeoutMs, extra: Record<string, unknown> = {}) => {
    harness = createFakeHarness("contract", {
      FAKE_PROFILE: "routed",
      FAKE_CLAIM_DEADLINE_MS: String(claimDeadlineMs),
      FAKE_PIPELINE_STAGES: JSON.stringify([{ id: "implementer", role: "implementer", client: "claude", model: "claude-sonnet-5" }]),
    });
    const plan = planExecution("task", "claude", triage, { forceTriad: true, requestDelegation: true,
      delegation: { model: "opus-5", availableModels: ["claude-sonnet-5", "opus-5"] } });
    return runPipeline(plan, { delegation: { model: "opus-5", availableModels: [] }, timeoutMs, cwd: process.cwd(), wait: true, ...extra });
  };

  const settles = () => harness.callsFor("external-run")
    .filter((argv) => argv[argv.indexOf("--action") + 1] === "settle")
    .map((argv) => JSON.parse(argv[argv.indexOf("--request-json") + 1]) as Record<string, unknown>);

  beforeEach(() => {
    state = createTestStateDir();
    process.env.HERDR_ENV = "1";
    waitOutput = '{"state":"done"}';
    waitOk = true;
    replyOutput = undefined;
    waitCalls = 0;
    waitBlocks = false;
    finalReply = "final worker reply";
    onRead = () => {};
    readThrows = false;
    waitHangMs = 0;
    waitOverrunMs = 0;
    onWaitFor = () => {};
    launchResult = { ok: true, paneId: "pane-1", ackStatus: "accepted", commandText: "" };
    resetHarnessCaches();
  });

  afterEach(() => {
    harness?.restore();
    state.cleanup();
    if (savedEnv === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = savedEnv;
    resetHarnessCaches();
  });

  it("settles once using the worker final reply as handoff", async () => {
    await run();
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("done");
    const handoff = calls[0].handoff as string;
    expect(existsSync(handoff)).toBe(true);
    const text = readFileSync(handoff, "utf8");
    expect(text).toContain("final worker reply");
    expect(text.split("\n")[0]).toBe("handoff-source: worker-screen-fallback");
  });

  it("settles once as unknown when reading the worker throws", async () => {
    readThrows = true;
    await run();
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("unknown");
    expect(calls[0].handoff).toBeUndefined();
  });

  it("settles once as unknown when the worker reply is empty", async () => {
    finalReply = "   ";
    await run();
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("unknown");
  });

  it("keeps an implementer.md that appears while the fallback is read", async () => {
    onRead = () => writeFileSync(join(resolveStateDir(), "00000000-0000-4000-8000-0000000000aa", "implementer.md"), "worker wrote this\n");
    await run();
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("done");
    expect(readFileSync(calls[0].handoff as string, "utf8")).toBe("worker wrote this\n");
  });

  it("settles once as unknown when the worker wait fails", async () => {
    waitOk = false;
    waitOutput = "";
    await run();
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("unknown");
  });

  it("settles as done before the deadline when the worker wrote its handoff and went idle without a done state", async () => {
    waitOutput = '{"error":{"code":"timeout","message":"timed out waiting for agent status"}}';
    replyOutput = '{"result":{"agent":{"agent_status":"idle"}}}';
    onRead = () => { throw new Error("the screen fallback must not run"); };
    let wrote = false;
    const write = setInterval(() => {
      const dir = join(resolveStateDir(), "00000000-0000-4000-8000-0000000000aa");
      if (!wrote && existsSync(dir)) { writeFileSync(join(dir, "implementer.md"), "worker wrote this\n"); wrote = true; }
    }, 20);
    const started = Date.now();
    try { await run(20_000); } finally { clearInterval(write); }
    expect(Date.now() - started).toBeLessThan(15_000);
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("done");
    expect(readFileSync(calls[0].handoff as string, "utf8")).toBe("worker wrote this\n");
  }, 30_000);

  it("settles as done before the deadline when the completion wait blocks for its whole timeout", async () => {
    waitBlocks = true;
    waitOutput = '{"error":{"code":"timeout","message":"timed out waiting for agent status"}}';
    replyOutput = '{"result":{"agent":{"agent_status":"idle"}}}';
    onRead = () => { throw new Error("the screen fallback must not run"); };
    const write = setInterval(() => {
      const dir = join(resolveStateDir(), "00000000-0000-4000-8000-0000000000aa");
      if (existsSync(dir) && !existsSync(join(dir, "implementer.md"))) writeFileSync(join(dir, "implementer.md"), "worker wrote this\n");
    }, 20);
    const started = Date.now();
    try { await run(20_000); } finally { clearInterval(write); }
    expect(Date.now() - started).toBeLessThan(15_000);
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("done");
  }, 30_000);

  it("does not settle as done while the worker that wrote a handoff is still working", async () => {
    waitOutput = '{"error":{"code":"timeout","message":"timed out waiting for agent status"}}';
    replyOutput = '{"result":{"agent":{"agent_status":"working"}}}';
    const write = setInterval(() => {
      const dir = join(resolveStateDir(), "00000000-0000-4000-8000-0000000000aa");
      if (existsSync(dir) && !existsSync(join(dir, "implementer.md"))) writeFileSync(join(dir, "implementer.md"), "partial\n");
    }, 20);
    const started = Date.now();
    try { await run(1000); } finally { clearInterval(write); }
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("unknown");
  });

  const stageEvents = () => readEvents(stageEventId("00000000-0000-4000-8000-0000000000aa", "implementer"));
  const lastStatus = () => stageEvents().filter((event) => event.type === "status").at(-1);

  it("records the launch error as the reason of the stage event instead of unknown", async () => {
    launchResult = { ok: false, ackStatus: "uncertain", error: "agent_prompt_stalled", commandText: "" };
    await run();
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("unknown");
    expect(calls[0].errorReason).toBeUndefined();
    expect(lastStatus()).toMatchObject({ status: "error", reason: "agent_prompt_stalled" });
  });

  it("settles before the deadline when no handoff appears and records the terminal event", async () => {
    waitOutput = "{\"state\":\"working\"}";
    await run(6000);
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("unknown");
    expect(lastStatus()).toMatchObject({ status: "error", reason: "deadline" });
    expect(lastStatus()!.t).toBeLessThan(stageEvents()[0].t + 6000 - 500);
  }, 15_000);

  it("records a deadline error event when a hung worker wait carries the stage past its deadline and the settle is fenced", async () => {
    waitOutput = "{\"state\":\"working\"}";
    waitHangMs = 3500;
    const result: any = await run(3000);
    expect(result.error).toBe("execution_requires_reconciliation");
    expect(settles()).toHaveLength(1);
    expect(lastStatus()).toMatchObject({ status: "error", reason: "deadline" });
  }, 15_000);

  it("keeps polling past the early cutoff once the handoff exists and settles done when the worker goes idle before the deadline", async () => {
    waitOutput = "{\"state\":\"working\"}";
    replyOutput = '{"result":{"agent":{"agent_status":"working"}}}';
    onRead = () => { throw new Error("the screen fallback must not run"); };
    let firstWait = 0;
    onWaitFor = () => {
      firstWait ||= Date.now();
      const elapsed = Date.now() - firstWait;
      const dir = join(resolveStateDir(), "00000000-0000-4000-8000-0000000000aa");
      if (elapsed >= 16_500 && !existsSync(join(dir, "implementer.md"))) writeFileSync(join(dir, "implementer.md"), "worker wrote this\n");
      if (elapsed >= 18_300) replyOutput = '{"result":{"agent":{"agent_status":"idle"}}}';
    };
    await run(24_000);
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("done");
  }, 40_000);

  it("settles a poll done before the deadline when the worker wait would block past it", async () => {
    waitBlocks = true;
    waitOverrunMs = 300;
    waitOutput = '{"error":{"code":"timeout","message":"timed out waiting for agent status"}}';
    replyOutput = '{"result":{"agent":{"agent_status":"idle"}}}';
    onRead = () => { throw new Error("the screen fallback must not run"); };
    const write = setInterval(() => {
      const dir = join(resolveStateDir(), "00000000-0000-4000-8000-0000000000aa");
      if (existsSync(dir) && !existsSync(join(dir, "implementer.md"))) writeFileSync(join(dir, "implementer.md"), "worker wrote this\n");
    }, 20);
    let result: any;
    try { result = await run(1000, 1000, { poll: true }); } finally { clearInterval(write); }
    expect(result.error).toBeUndefined();
    expect(result.run.stages[0].state).toBe("reported");
    expect(lastStatus()).toMatchObject({ status: "idle", reason: "reported" });
  }, 15_000);

  it("settles once as unknown when the deadline passes while the worker is still working", async () => {
    waitOutput = "{\"state\":\"working\"}";
    await run(1000);
    const calls = settles();
    expect(calls).toHaveLength(1);
    expect(calls[0].state).toBe("unknown");
  });
});
