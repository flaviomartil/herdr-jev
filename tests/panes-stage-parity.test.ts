import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { localBackend } from "../src/harness/backend/local/index.js";
import { selectExecutionBackend } from "../src/harness/backend/select.js";
import { stageEventId, withStageEvents } from "../src/orchestration/stage-events.js";
import { main as panesMain } from "../src/panes/cli.js";
import { readBoundedEvents } from "../src/panes/event-reader.js";
import { eventsFile, readEvents, summarize } from "../src/panes/events.js";
import { createTestStateDir } from "./helpers.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { REPLAYED_EVENTS } from "../claude-plugin/tests/fixtures/pane-events.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";
import { captureReplayableEvents } from "./pane-events-capture.js";
import { makeFakes, mkTmp, type Fakes } from "./panes/fakes.js";

const PLUGIN_FIELDS = ["type", "cli", "model", "effort", "cwd", "parent"];
const WORKERS: Array<{ cli: string; model: string; effort: string }> = [
  { cli: "agy", model: "gemini-flash", effort: "low" },
  { cli: "codex", model: "gpt-5-5", effort: "low" },
  { cli: "kimi", model: "kimi-code/kimi-for-coding", effort: "high" },
];

let fakes: Fakes;
let state: ReturnType<typeof createTestStateDir>;
let work: string;
let promptFile: string;
let fixture: LocalFixture;
let savedPreset: string | undefined;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function workerEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_NO_TELEMETRY: "1", HERDR_JEV_PARENT: "pane-current",
    PATH: `${fakes.dir}${delimiter}/usr/bin${delimiter}/bin`, ...extra });
}

async function captured<T>(run: () => Promise<T>): Promise<{ code: T; output: string }> {
  const original = process.stdout.write;
  let output = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { output += String(chunk); return true; }) as typeof process.stdout.write;
  try {
    return { code: await run(), output };
  } finally {
    process.stdout.write = original;
  }
}

async function startWorker(runId: string, worker: { cli: string; model: string; effort: string }, env: NodeJS.ProcessEnv): Promise<void> {
  const queued = await captured(() => panesMain(["panes", "start", "--run", runId, "--cli", worker.cli, "--model", worker.model, "--effort", worker.effort,
    "--prompt-file", promptFile, "--cwd", work, "--host", "background", "--telemetry-owned", "--session", "s-parity"], env));
  expect(queued.code).toBe(0);
  expect(JSON.parse(queued.output.trim().split("\n").pop()!)).toMatchObject({ runId, status: "started", host: "background" });
  const ran = await captured(() => panesMain(["worker-run", "--cli", worker.cli, "--model", worker.model, "--effort", worker.effort, "--prompt-file", promptFile,
    "--run-id", runId, "--cwd", work, "--telemetry-owned"], env));
  expect(ran.code).toBe(0);
}

beforeAll(() => {
  fakes = makeFakes();
  writeFileSync(join(fakes.dir, "kimi"), `#!/bin/sh\nprintf '%s\\n' "kimi $*" >> "$FAKE_LOG"\necho "out from kimi"\nexit 0\n`);
  chmodSync(join(fakes.dir, "kimi"), 0o755);
  work = mkTmp("parity-work");
  promptFile = join(work, "prompt.txt");
  writeFileSync(promptFile, "do the thing");
});

beforeEach(() => {
  state = createTestStateDir();
  fixture = createLocalFixture();
  savedPreset = process.env.HERDR_JEV_DELEGATION_PRESET;
  delete process.env.HERDR_JEV_DELEGATION_PRESET;
});

afterEach(() => {
  if (savedPreset === undefined) delete process.env.HERDR_JEV_DELEGATION_PRESET;
  else process.env.HERDR_JEV_DELEGATION_PRESET = savedPreset;
  fixture.cleanup();
  state.cleanup();
});

describe("panes start with the local backend", () => {
  for (const variant of ["no ai-harness binary", "explicit local preset"]) {
    it(`queues and runs agy, codex and kimi workers with cli, model and effort (${variant})`, async () => {
      const env = workerEnv();
      expect(Bun.which("ai-harness", { PATH: env.PATH })).toBeNull();
      if (variant === "explicit local preset") {
        process.env.HERDR_JEV_DELEGATION_PRESET = "mixed";
        expect(selectExecutionBackend().id).toBe("local");
      }
      for (const worker of WORKERS) await startWorker(`parity-${worker.cli}`, worker, env);

      const listed = await captured(() => panesMain(["panes", "list"], env));
      const entries = JSON.parse(listed.output.trim()).entries as Array<Record<string, any>>;
      expect(entries.map((entry) => [entry.runId, entry.cli, entry.model, entry.effort ?? null, entry.session, entry.state])).toEqual(
        WORKERS.map((worker) => [`parity-${worker.cli}`, worker.cli, worker.model, worker.effort, "s-parity", "done"]));

      for (const worker of WORKERS) {
        const id = `parity-${worker.cli}`;
        const events = readEvents(id, env);
        expect(events[0]).toMatchObject({ type: "queued", cli: worker.cli, model: worker.model });
        expect(events.find((event) => event.type === "start")).toMatchObject({ type: "start", cli: worker.cli, model: worker.model, effort: worker.effort, cwd: work, parent: "pane-current" });
        expect(summarize(id, events)).toMatchObject({ state: "done", cli: worker.cli, model: worker.model, parent: "pane-current", exitCode: 0 });
        expect(readBoundedEvents(eventsFile(id))?.events.find((event) => event.type === "start")).toMatchObject({ cli: worker.cli, model: worker.model });
      }
      expect(readFileSync(fakes.log, "utf8")).toContain("kimi -m kimi-code/kimi-for-coding -p do the thing");
    });
  }
});

describe("pipeline stages share the pane event stream", () => {
  const planned = [
    { role: "implementer", client: "codex", model: "gpt-5-5", effort: "high" },
    { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
  ] as any;
  let clients: FakeClients;

  beforeEach(() => {
    clients = installFakeClients(["claude", "codex"]);
  });

  afterEach(() => clients.restore());

  it("writes stage start events with the fields the plugin reads from a panes start worker, in the same directory layout", async () => {
    const env = workerEnv();
    await startWorker("parity-codex", WORKERS[1]!, env);
    const run = localBackend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd: fixture.repo, objectiveDigest: digest("objective") }, planned);
    const tracked = withStageEvents(localBackend, run, "pane-current");
    const claim = tracked.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    tracked.run("ack", { id: run.id, stage: "implementer", token: claim.token, pane: "pane-9" });

    const workerStart = readEvents("parity-codex", env).find((event) => event.type === "start")!;
    const stageId = stageEventId(run.id, "implementer");
    const stageStart = readEvents(stageId, env)[0]!;
    for (const field of PLUGIN_FIELDS) expect(Object.keys(stageStart)).toContain(field);
    for (const field of PLUGIN_FIELDS) expect(Object.keys(workerStart)).toContain(field);
    expect(stageStart).toMatchObject({ type: "start", cli: "codex", model: "gpt-5-5", effort: "high", cwd: fixture.repo, parent: "pane-current", role: "implementer", runId: run.id });
    expect(dirname(dirname(eventsFile(stageId)))).toBe(dirname(dirname(eventsFile("parity-codex"))));
    expect(dirname(eventsFile(stageId))).toBe(join(state.stateDir, "runs", stageId));

    expect(summarize(stageId, readEvents(stageId, env))).toMatchObject({ state: "running", status: "working", cli: "codex", model: "gpt-5-5", parent: "pane-current", paneId: "pane-9" });
    expect(summarize("parity-codex", readEvents("parity-codex", env))).toMatchObject({ state: "done", cli: "codex", model: "gpt-5-5", parent: "pane-current" });
    expect(readBoundedEvents(eventsFile(stageId))?.events[0]).toMatchObject({ type: "start", cli: "codex", effort: "high" });
  });

  it("ends the stage in the same stream when it closes, as a worker run ends with its exit event", async () => {
    const env = workerEnv();
    const run = localBackend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd: fixture.repo, objectiveDigest: digest("objective-two") }, planned);
    const tracked = withStageEvents(localBackend, run, "pane-current");
    const claim = tracked.run("claim", { id: run.id, stage: "implementer", timeoutMs: 60_000 });
    tracked.run("settle", { id: run.id, stage: "implementer", token: claim.token, state: "failed" });
    const stageId = stageEventId(run.id, "implementer");
    expect(summarize(stageId, readEvents(stageId, env))).toMatchObject({ state: "failed", exitCode: 1, cli: "codex" });
  });
});

describe("events replayed by the plugin discovery test", () => {
  let clients: FakeClients;

  beforeEach(() => {
    clients = installFakeClients(["claude", "codex"]);
  });

  afterEach(() => clients.restore());

  it("are exactly what panes start workers and pipeline stages write", async () => {
    expect(await captureReplayableEvents(state.stateDir)).toEqual(REPLAYED_EVENTS);
  });
});
