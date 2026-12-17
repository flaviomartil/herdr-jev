import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { localBackend } from "../src/harness/backend/local/index.js";
import { databasePath } from "../src/harness/backend/local/store.js";
import type { HarnessWorkerRun } from "../src/harness/backend/types.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createTestStateDir } from "./helpers.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";

const CHILD = resolve(import.meta.dir, "fixtures/local-worker-child.ts");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let clients: FakeClients;

function request(pane = "pane-1", extra: Record<string, unknown> = {}) {
  return { client: "claude", model: "claude-sonnet-5-5", role: "researcher", cwd: fixture.repo, branch: "main", forkSha: null, pane, handle: `jev-${pane}`, objectiveDigest: digest(pane), ...extra };
}

function storedRunBody(id: string): string {
  const db = new Database(databasePath("runs"), { readonly: true });
  try { return (db.query("SELECT body FROM runs WHERE id=?").get(id) as { body: string }).body; } finally { db.close(); }
}

function child(method: "createWorker" | "settleWorker", payload: unknown, gate: string) {
  return Bun.spawn([process.execPath, "run", CHILD, method, JSON.stringify(payload), gate], {
    env: { ...process.env, HERDR_JEV_STATE_DIR: process.env.HERDR_JEV_STATE_DIR!, HERDR_JEV_TEST_GUARD: "1" }, stdout: "pipe", stderr: "pipe",
  });
}

async function output(process: ReturnType<typeof child>): Promise<HarnessWorkerRun | null> {
  const text = await new Response(process.stdout).text();
  await process.exited;
  return JSON.parse(text.trim().split("\n").at(-1)!);
}

function newPipeline() {
  return localBackend.create({ client: "claude", model: "claude-opus-5-5", availableModels: [], role: "advisor", work: "substantive", cwd: fixture.repo, objectiveDigest: digest("objective") }, [
    { role: "implementer", client: "claude", model: "claude-sonnet-5-5", effort: "xhigh" },
    { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high" },
  ]);
}

beforeEach(() => {
  state = createTestStateDir();
  fixture = createLocalFixture();
  clients = installFakeClients(["claude"]);
});

afterEach(() => {
  clients.restore();
  fixture.cleanup();
  state.cleanup();
});

describe("local worker runs", () => {
  it("stores only structural metadata and never the prompt", () => {
    const run = localBackend.createWorker(request("pane-1", { prompt: "PRIVATE-OBJECTIVE-TEXT", transcript: "PRIVATE-TRANSCRIPT" }))!;
    const stored = storedRunBody(run.id);
    expect(stored).not.toContain("PRIVATE");
    expect(stored).toContain(digest("pane-1"));
    expect(JSON.parse(stored).stages[0].role).toBe("researcher");
  });

  it("refuses to settle a pipeline run as a worker and a worker run as a pipeline stage", () => {
    const pipeline = newPipeline();
    const worker = localBackend.createWorker(request())!;
    expect(localBackend.settleWorker({ id: pipeline.id, state: "closed", head: null })).toBeNull();
    expect(() => localBackend.run("claim", { id: worker.id, stage: "implementer", timeoutMs: 60_000 })).toThrow("external_run_not_pipeline");
  });

  it("reports a worker run through status and as a single task in the projection", () => {
    const worker = localBackend.createWorker(request())!;
    expect(localBackend.run("status", { id: worker.id })).toMatchObject({ id: worker.id, kind: "worker", stages: [{ state: "working" }] });
    expect(localBackend.run("project", { id: worker.id })).toMatchObject({ dagr: 1, run: { id: worker.id }, tasks: [{ id: "worker", title: "researcher", state: "working", deps: [] }] });
    localBackend.settleWorker({ id: worker.id, state: "failed", head: null });
    expect(localBackend.run("project", { id: worker.id }).tasks[0].state).toBe("failed");
  });

  it("lists twenty runs by default, newest first even when created in the same millisecond", () => {
    const ids: string[] = [];
    for (let index = 0; index < 25; index++) ids.push(localBackend.createWorker(request(`pane-${index}`))!.id);
    const listed = localBackend.list({ kind: "all" } as never)!;
    expect(listed).toHaveLength(20);
    expect(listed.map((run) => run.id)).toEqual(ids.slice(5).reverse());
  });

  it("skips unreadable records and keeps creating and listing around them", () => {
    const before = localBackend.createWorker(request("pane-1"))!;
    const forged = new Database(databasePath("runs"));
    try {
      forged.query("INSERT INTO runs(id, body, digest) VALUES (?,?,?)").run("00000000-0000-4000-8000-0000000000ee",
        JSON.stringify({ id: "x", kind: "worker", cwd: fixture.repo, createdAt: "2099-01-01T00:00:00.000Z", stages: [{ state: "working" }] }), "0".repeat(64));
    } finally { forged.close(); }
    const after = localBackend.createWorker(request("pane-2"))!;
    expect(localBackend.list({ limit: 10, kind: "worker" })!.map((run) => run.id)).toEqual([after.id, before.id]);
    expect(localBackend.createWorker(request("pane-2"))!.id).toBe(after.id);
  });

  it("applies the deadline expiry to a listed pipeline run without writing it", async () => {
    const run = newPipeline();
    localBackend.run("claim", { id: run.id, stage: "implementer", timeoutMs: 1_000 });
    await Bun.sleep(1_100);
    expect(localBackend.list({ limit: 10, kind: "pipeline" })![0]!.stages![0]!.state).toBe("unknown");
    expect(JSON.parse(storedRunBody(run.id)).stages[0].state).toBe("working");
  });

  it("answers a worker request that is not an object with no run", () => {
    expect(localBackend.createWorker(null as never)).toBeNull();
    expect(localBackend.settleWorker(undefined as never)).toBeNull();
    expect(localBackend.list(null as never)).toBeNull();
  });

  it("creates one run when two processes create the same worker at once", async () => {
    const gate = join(fixture.dir, "go");
    const first = child("createWorker", request(), gate);
    const second = child("createWorker", request(), gate);
    await Bun.sleep(300);
    writeFileSync(gate, "go");
    const runs = await Promise.all([output(first), output(second)]);
    expect(runs[0]!.id).toBe(runs[1]!.id);
    expect(localBackend.list({ limit: 10, kind: "worker" })).toHaveLength(1);
  });

  it("opens one new state from four processes at once five times over", async () => {
    for (let round = 0; round < 5; round++) {
      const roundState = createTestStateDir();
      try {
        const gate = join(fixture.dir, `go-${round}`);
        const children = Array.from({ length: 4 }, (_, index) => child("createWorker", request(`pane-${index}`), gate));
        await Bun.sleep(300);
        writeFileSync(gate, "go");
        const runs = await Promise.all(children.map(output));
        expect(runs.every((run) => run?.id)).toBe(true);
      } finally {
        roundState.cleanup();
      }
    }
  });

  it("keeps the first terminal state when two processes settle at once and settles after a crash", async () => {
    const run = localBackend.createWorker(request())!;
    const gate = join(fixture.dir, "go");
    const done = child("settleWorker", { id: run.id, state: "done", head: null }, gate);
    const failed = child("settleWorker", { id: run.id, state: "failed", head: null }, gate);
    await Bun.sleep(300);
    writeFileSync(gate, "go");
    const results = await Promise.all([output(done), output(failed)]);
    const final = localBackend.run("status", { id: run.id }).stages[0].state;
    expect(["done", "failed"]).toContain(final);
    expect(results.filter((result) => result?.settled === "already")).toHaveLength(1);
    expect(results.find((result) => result?.settled === undefined)!.stages![0]!.state).toBe(final);

    const survivor = localBackend.createWorker(request("pane-9"))!;
    const closed = await output(child("settleWorker", { id: survivor.id, state: "closed", head: null }, gate));
    expect(closed!.stages![0]!.state).toBe("closed");
  });
});
