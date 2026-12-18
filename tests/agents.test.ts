import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import {
  buildAgentsView,
  formatAgentsTable,
  type GitRunner,
  type AgentRow,
} from "../src/herdr/agents.js";
import {
  readGridWorkers,
  readGridWorkerRecords,
  listAllGridWorkers,
  writeGridWorkers,
  updateGridWorkers,
  gridStatePath,
  type GridWorkerRecord,
} from "../src/herdr/launcher.js";
import { localBackend } from "../src/harness/backend/local/index.js";
import { createTestStateDir, assertNoRealHomeStateLeaks } from "./helpers.js";

let testEnv: { stateDir: string; cleanup: () => void };

beforeEach(() => {
  testEnv = createTestStateDir();
});

afterEach(() => {
  testEnv?.cleanup();
  assertNoRealHomeStateLeaks();
});

test("buildAgentsView groups agents by git toplevel basename", async () => {
  const workers: GridWorkerRecord[] = [
    {
      paneId: "pane-1",
      handle: "jev-impl-1",
      cwd: "/repos/proj-alpha/wt1",
      branch: "feat/alpha",
      forkSha: "sha-alpha-1",
    },
    {
      paneId: "pane-2",
      handle: "jev-impl-2",
      cwd: "/repos/proj-beta/wt2",
      branch: "feat/beta",
      forkSha: "sha-beta-1",
    },
    {
      paneId: "pane-3",
      handle: "jev-impl-3",
      cwd: "/repos/proj-alpha/wt3",
      branch: "feat/alpha-2",
      forkSha: "sha-alpha-2",
    },
  ];

  const fakeGit: GitRunner = async (args, cwd) => {
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      if (cwd?.includes("proj-alpha")) {
        return { ok: true, stdout: "/repos/proj-alpha\n", stderr: "" };
      }
      if (cwd?.includes("proj-beta")) {
        return { ok: true, stdout: "/repos/proj-beta\n", stderr: "" };
      }
    }
    if (args[0] === "rev-list" && args[1] === "--count") {
      return { ok: true, stdout: "3\n", stderr: "" };
    }
    if (args[0] === "status" && args[1] === "--porcelain") {
      return { ok: true, stdout: " M file.ts\n", stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };

  const overviewData = [
    { pane: "pane-1", state: "working", agent: "codex", model: "gpt-6.1-sol" },
    { pane: "pane-2", state: "blocked", agent: "claude", model: "claude-sonnet-5" },
    { pane: "pane-3", state: "done", agent: "codex", model: "gpt-6.1-sol" },
  ];

  const groups = await buildAgentsView(undefined, {
    workers,
    git: fakeGit,
    overviewData,
  });

  expect(groups.length).toBe(2);
  const alphaGroup = groups.find((g) => g.project === "proj-alpha");
  const betaGroup = groups.find((g) => g.project === "proj-beta");

  expect(alphaGroup).toBeDefined();
  expect(betaGroup).toBeDefined();
  expect(alphaGroup?.rows.length).toBe(2);
  expect(betaGroup?.rows.length).toBe(1);

  expect(alphaGroup?.rows[0].paneId).toBe("pane-1");
  expect(alphaGroup?.rows[1].paneId).toBe("pane-3");
  expect(betaGroup?.rows[0].paneId).toBe("pane-2");
});

test("buildAgentsView sorts rows within groups by slot 1-9 in insertion order", async () => {
  const workers: GridWorkerRecord[] = [
    { paneId: "w1", handle: "agent-1", cwd: "/repos/my-repo" },
    { paneId: "w2", handle: "agent-2", cwd: "/repos/my-repo" },
    { paneId: "w3", handle: "agent-3", cwd: "/repos/my-repo" },
  ];

  const fakeGit: GitRunner = async (args) => {
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      return { ok: true, stdout: "/repos/my-repo\n", stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };

  const groups = await buildAgentsView(undefined, {
    workers,
    git: fakeGit,
    overviewData: [],
  });

  expect(groups.length).toBe(1);
  const rows = groups[0].rows;
  expect(rows.length).toBe(3);
  expect(rows[0].slot).toBe(1);
  expect(rows[1].slot).toBe(2);
  expect(rows[2].slot).toBe(3);
});

test("buildAgentsView measures change counts against recorded fork SHA, not moving base", async () => {
  const revListCalls: string[] = [];
  const statusCalls: string[] = [];

  const recordedFork = "a1b2c3d4e5f67890";
  const movingBase = "9988776655443322";

  const workers: GridWorkerRecord[] = [
    {
      paneId: "worker-fork-test",
      handle: "agent-fork",
      cwd: "/repo/worktree-1",
      branch: "feat/fork-check",
      forkSha: recordedFork,
    },
  ];

  const fakeGit: GitRunner = async (args) => {
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      return { ok: true, stdout: "/repo/worktree-1\n", stderr: "" };
    }
    if (args[0] === "rev-list" && args[1] === "--count") {
      revListCalls.push(args[2]);
      return { ok: true, stdout: "5\n", stderr: "" };
    }
    if (args[0] === "status" && args[1] === "--porcelain") {
      statusCalls.push(args.join(" "));
      return { ok: true, stdout: " M src/index.ts\n?? tests/new.ts\n", stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };

  const groups = await buildAgentsView(undefined, {
    workers,
    git: fakeGit,
    overviewData: [{ pane: "worker-fork-test", state: "working" }],
  });

  expect(groups.length).toBe(1);
  const row = groups[0].rows[0];
  expect(row.commitsAhead).toBe(5);
  expect(row.uncommitted).toBe(2);

  expect(revListCalls).toEqual([`${recordedFork}..HEAD`]);
  expect(revListCalls.some((c) => c.includes(movingBase))).toBe(false);
  expect(statusCalls).toEqual(["status --porcelain"]);
});

test("legacy tracking format is read without rewriting and migrated by the next write, preserving pane ids", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-jev-legacy-"));
  try {
    const callerId = "legacy-caller";
    const legacyPath = gridStatePath(callerId, root);
    mkdirSync(dirname(legacyPath), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify(["worker-leg-1", "worker-leg-2"]));

    const paneIds = readGridWorkers(callerId, root);
    expect(paneIds).toEqual(["worker-leg-1", "worker-leg-2"]);

    expect(JSON.parse(readFileSync(legacyPath, "utf8"))).toEqual(["worker-leg-1", "worker-leg-2"]);
    updateGridWorkers(callerId, (current) => current, root);
    const migratedJson = JSON.parse(readFileSync(legacyPath, "utf8"));
    expect(Array.isArray(migratedJson)).toBe(false);
    expect(migratedJson.callerPaneId).toBe(callerId);
    expect(migratedJson.workerPaneIds).toEqual(["worker-leg-1", "worker-leg-2"]);
    expect(migratedJson.workers).toEqual([
      { paneId: "worker-leg-1", handle: null, cwd: null, branch: null, forkSha: null },
      { paneId: "worker-leg-2", handle: null, cwd: null, branch: null, forkSha: null },
    ]);

    const records = readGridWorkerRecords(callerId, root);
    expect(records).toEqual([
      { paneId: "worker-leg-1", handle: null, cwd: null, branch: null, forkSha: null },
      { paneId: "worker-leg-2", handle: null, cwd: null, branch: null, forkSha: null },
    ]);

    const fakeGit: GitRunner = async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
        return { ok: true, stdout: "/repos/migrated-proj\n", stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    };

    const groups = await buildAgentsView(callerId, {
      stateDir: root,
      git: fakeGit,
      overviewData: [
        { pane: "worker-leg-1", state: "blocked", agent: "codex" },
        { pane: "worker-leg-2", state: "idle", agent: "claude" },
      ],
    });

    expect(groups.length).toBe(1);
    expect(groups[0].project).toBe("migrated-proj");
    expect(groups[0].rows.length).toBe(2);
    expect(groups[0].rows[0].slot).toBe(1);
    expect(groups[0].rows[0].state).toBe("blocked");
    expect(groups[0].rows[0].loud).toBe(true);
    expect(groups[0].rows[1].slot).toBe(2);
    expect(groups[0].rows[1].state).toBe("idle");
    expect(groups[0].rows[1].loud).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy tracking object with workerPaneIds only is read as is and gains workers on the next write", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-jev-legacy-obj-"));
  try {
    const callerId = "caller-obj-leg";
    const legacyPath = gridStatePath(callerId, root);
    mkdirSync(dirname(legacyPath), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify({ callerPaneId: callerId, workerPaneIds: ["w-1", "w-2"] }));

    const records = readGridWorkerRecords(callerId, root);
    expect(records.map((r) => r.paneId)).toEqual(["w-1", "w-2"]);

    expect(JSON.parse(readFileSync(legacyPath, "utf8")).workers).toBeUndefined();
    updateGridWorkers(callerId, (current) => current, root);
    const migratedJson = JSON.parse(readFileSync(legacyPath, "utf8"));
    expect(Array.isArray(migratedJson.workers)).toBe(true);
    expect(migratedJson.workers.length).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildAgentsView sets loud boolean true only for blocked state and binds run summary", async () => {
  const workers: GridWorkerRecord[] = [
    { paneId: "w-blocked", handle: "h-blocked", cwd: "/repo/p1" },
    { paneId: "w-working", handle: "h-working", cwd: "/repo/p1" },
  ];

  const fakeGit: GitRunner = async (args) => {
    if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
      return { ok: true, stdout: "/repo/p1\n", stderr: "" };
    }
    return { ok: true, stdout: "", stderr: "" };
  };

  const runs = [
    {
      id: "run-blocked",
      timestampMs: 1000,
      mtimeMs: 1000,
      projection: {
        agent: "h-blocked",
        tasks: [{ id: "t1", state: "failed" }],
      },
    },
  ];

  const groups = await buildAgentsView(undefined, {
    workers,
    git: fakeGit,
    overviewData: [
      { pane: "w-blocked", handle: "h-blocked", state: "blocked", agent: "codex", model: "m1" },
      { pane: "w-working", handle: "h-working", state: "working", agent: "claude", model: "m2" },
    ],
    runs,
    now: 1000,
  });

  const rows = groups[0].rows;
  expect(rows[0].loud).toBe(true);
  expect(rows[0].state).toBe("blocked");
  expect(rows[0].run).toBe("t1:failed 0s ago");
  expect(rows[1].loud).toBe(false);
  expect(rows[1].state).toBe("working");
  expect(rows[1].run).toBeNull();
});

test("formatAgentsTable produces compact formatted text table", () => {
  const groups = [
    {
      project: "my-project",
      rows: [
        {
          slot: 1,
          state: "working" as const,
          loud: false,
          handle: "jev-impl-1",
          client: "codex",
          model: "gpt-6.1-sol",
          branch: "feat/agents",
          commitsAhead: 3,
          uncommitted: 0,
          run: "t1:done 1m ago",
        },
        {
          slot: 2,
          state: "blocked" as const,
          loud: true,
          handle: "jev-rev-1",
          client: "claude",
          model: "opus-5",
          branch: "feat/agents",
          commitsAhead: 0,
          uncommitted: 2,
          run: null,
        },
      ],
    },
  ];

  const table = formatAgentsTable(groups);
  expect(table).toContain("my-project");
  expect(table).toContain("1  working");
  expect(table).toContain("3/0");
  expect(table).toContain("jev-impl-1");
  expect(table).toContain("0/2");
  expect(table).toContain("t1:done 1m ago");

  expect(formatAgentsTable([])).toBe("No tracked grid agents.");
});

test("buildAgentsView drops dead worker panes not in client and persists pruned tracking file", async () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-jev-prune-"));
  try {
    const callerId = "caller-prune";
    writeGridWorkers(callerId, ["worker-live", "worker-dead"], root);
    expect(readGridWorkers(callerId, root)).toEqual(["worker-live", "worker-dead"]);

    const fakeGit: GitRunner = async (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
        return { ok: true, stdout: "/repos/proj-prune\n", stderr: "" };
      }
      return { ok: true, stdout: "", stderr: "" };
    };

    const fakeClient = {
      listPanes: async () => ({
        ok: true,
        code: 0,
        stderr: "",
        stdout: JSON.stringify({ panes: [{ id: callerId }, { id: "worker-live" }] }),
      }),
    };

    const groups = await buildAgentsView(callerId, {
      stateDir: root,
      git: fakeGit,
      client: fakeClient as any,
      overviewData: [
        { pane: "worker-live", state: "working", agent: "codex" },
      ],
    });

    expect(groups.length).toBe(1);
    expect(groups[0].rows.length).toBe(1);
    expect(groups[0].rows[0].paneId).toBe("worker-live");

    const remainingTracked = readGridWorkers(callerId, root);
    expect(remainingTracked).toEqual(["worker-live"]);
    expect(remainingTracked).not.toContain("worker-dead");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildAgentsView avoids re-attaching ambiguous CWD runs suppressed by overviewData", async () => {
  const workers: GridWorkerRecord[] = [
    { paneId: "w-a", handle: "h-a", cwd: "/repo/shared" },
    { paneId: "w-b", handle: "h-b", cwd: "/repo/shared" },
  ];
  const fakeGit: GitRunner = async (args) =>
    args[0] === "rev-parse" && args[1] === "--show-toplevel"
      ? { ok: true, stdout: "/repo/shared\n", stderr: "" }
      : { ok: true, stdout: "", stderr: "" };
  const runs = [
    {
      id: "run-shared",
      timestampMs: 1000,
      mtimeMs: 1000,
      projection: { cwd: "/repo/shared", tasks: [{ id: "impl", state: "done" }] },
    },
  ];
  const groups = await buildAgentsView(undefined, {
    workers,
    git: fakeGit,
    overviewData: [
      { pane: "w-a", cwd: "/repo/shared", state: "idle", agent: "codex", run: "" },
      { pane: "w-b", cwd: "/repo/shared", state: "idle", agent: "claude", run: "" },
    ],
    runs,
    now: 1000,
  });
  expect(groups[0].rows.map((r) => r.run)).toEqual([null, null]);
});

const gitByCwd = (toplevels: Record<string, string>): GitRunner => async (args, cwd) => {
  if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
    const match = Object.entries(toplevels).find(([prefix]) => cwd?.startsWith(prefix));
    return match ? { ok: true, stdout: `${match[1]}\n`, stderr: "" } : { ok: false, stdout: "", stderr: "" };
  }
  return { ok: true, stdout: "", stderr: "" };
};

const pipelineRun = (reviewer: Record<string, unknown>) => ({
  id: "run-1", kind: "pipeline", client: "claude", cwd: "/repos/proj-alpha",
  stages: [
    { role: "implementer", state: "verified", client: "codex", model: "gpt-6.1-terra", effort: "xhigh", agent: "jev-impl-1", pane: "pane-impl" },
    { role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high", agent: "jev-review-1", ...reviewer },
  ],
});

const implementerRecord: GridWorkerRecord = {
  paneId: "pane-impl", handle: "jev-impl-1", cwd: "/repos/proj-alpha", runId: "run-1", runKind: "pipeline", role: "implementer", client: "codex", model: "gpt-6.1-terra",
};

describe("pipeline reviewer stage in the agents view", () => {
  const view = (reviewer: Record<string, unknown>) => buildAgentsView(undefined, {
    workers: [implementerRecord], git: gitByCwd({ "/repos/proj-alpha": "/repos/proj-alpha" }), overviewData: [{ pane: "pane-impl", state: "idle", agent: "codex", model: "gpt-6.1-terra" }],
    runs: [], harnessRuns: [pipelineRun(reviewer)] as any,
  });

  test("lists a reviewer that has no pane, with role, client, model, effort and state, in the group of the run", async () => {
    const groups = await view({ state: "working" });
    expect(groups.map((group) => group.project)).toEqual(["proj-alpha"]);
    expect(groups[0]!.rows.map((row) => row.role)).toEqual(["implementer", "reviewer"]);
    expect(groups[0]!.rows[1]).toMatchObject({ role: "reviewer", client: "claude", model: "claude-opus-5-5", effort: "high", state: "working", loud: false,
      handle: "jev-review-1", run: "reviewer/high: working", runId: "run-1", runState: "working" });
    expect(groups[0]!.rows[1]!.paneId).toBeUndefined();
    expect(groups[0]!.rows[1]!.slot).toBe(2);
  });

  test.each([["verified", "done"], ["reported", "done"], ["failed", "done"], ["blocked", "blocked"], ["unknown", "unknown"]])(
    "keeps the reviewer listed after it ends (%s)", async (stageState, agentState) => {
      const row = (await view({ state: stageState }))[0]!.rows[1]!;
      expect(row).toMatchObject({ role: "reviewer", state: agentState, runState: stageState, run: `reviewer/high: ${stageState}` });
      expect(row.loud).toBe(stageState === "blocked");
    });

  test("lists the reviewer of each run right after its own implementer when two runs share a project", async () => {
    const second = { ...pipelineRun({ state: "working" }), id: "run-2" };
    second.stages = second.stages.map((stage) => stage.role === "implementer" ? { ...stage, agent: "jev-impl-2", pane: "pane-impl-2" } : { ...stage, agent: "jev-review-2" });
    const groups = await buildAgentsView(undefined, {
      workers: [implementerRecord, { ...implementerRecord, paneId: "pane-impl-2", handle: "jev-impl-2", runId: "run-2" }],
      git: gitByCwd({ "/repos/proj-alpha": "/repos/proj-alpha" }),
      overviewData: [{ pane: "pane-impl", state: "idle", agent: "codex", model: "gpt-6.1-terra" }, { pane: "pane-impl-2", state: "idle", agent: "codex", model: "gpt-6.1-terra" }],
      runs: [], harnessRuns: [pipelineRun({ state: "working" }), second] as any,
    });
    expect(groups[0]!.rows.map((row) => `${row.runId}:${row.role}`)).toEqual(["run-1:implementer", "run-1:reviewer", "run-2:implementer", "run-2:reviewer"]);
    expect(groups[0]!.rows.map((row) => row.handle)).toEqual(["jev-impl-1", "jev-review-1", "jev-impl-2", "jev-review-2"]);
    expect(groups[0]!.rows.map((row) => row.slot)).toEqual([1, 2, 3, 4]);
  });

  test("does not list a reviewer that has not started", async () => {
    expect((await view({ state: "queued" }))[0]!.rows.map((row) => row.role)).toEqual(["implementer"]);
  });

  test("does not list a stage that already has its own pane", async () => {
    const rows = (await view({ state: "working", pane: "pane-rev" }))[0]!.rows;
    expect(rows.map((row) => row.role)).toEqual(["implementer"]);
  });
});

describe("group of a pipeline stage", () => {
  test("is the cwd of its run, not the directory of whoever lists the agents", async () => {
    const groups = await buildAgentsView(undefined, {
      workers: [{ ...implementerRecord, cwd: null }],
      git: gitByCwd({ "/repos/proj-alpha": "/repos/proj-alpha", [process.cwd()]: "/repos/viewer" }),
      overviewData: [], runs: [], harnessRuns: [pipelineRun({ state: "queued" })] as any,
    });
    expect(groups.map((group) => group.project)).toEqual(["proj-alpha"]);
  });
});

describe("pipeline stage whose launch did not produce a detected agent", () => {
  const caller = "caller-1";
  const record = (): GridWorkerRecord => ({ ...implementerRecord, paneId: "pane-start", callerPaneId: caller });
  const runs = (state: string) => [{
    id: "run-1", kind: "pipeline", client: "claude", cwd: "/repos/proj-alpha",
    stages: [{ role: "implementer", state, client: "codex", model: "gpt-6.1-terra", effort: "xhigh", agent: "jev-impl-1", pane: "pane-start" }, { role: "reviewer", state: "queued", client: "claude", model: "claude-opus-5-5" }],
  }];
  const listing = (panes: string[]) => ({ listPanes: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ panes: panes.map((id) => ({ id })) }) }) }) as any;
  const view = (root: string, state: string, panes: string[]) => buildAgentsView(caller, { stateDir: root, git: gitByCwd({ "/repos": "/repos/proj-alpha" }), client: listing(panes),
    overviewData: [], runs: [], harnessRuns: runs(state) as any });

  test.each(["unknown", "failed"])("keeps showing the stage as unknown in the group of its run while its pane is still listed (%s)", async (stageState) => {
    const root = mkdtempSync(join(tmpdir(), "herdr-jev-launch-pane-"));
    try {
      writeGridWorkers(caller, [{ ...record(), cwd: null }], root);
      const groups = await view(root, stageState, [caller, "pane-start"]);
      expect(groups.map((group) => group.project)).toEqual(["proj-alpha"]);
      expect(groups[0]!.rows).toHaveLength(1);
      expect(groups[0]!.rows[0]).toMatchObject({ paneId: "pane-start", state: "unknown", role: "implementer", runState: stageState, run: `implementer/xhigh: ${stageState}` });
      expect(readGridWorkerRecords(caller, root).map((r) => r.paneId)).toEqual(["pane-start"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("still shows the agent once Herdr detects it, and the record is still there to close the pane", async () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-jev-launch-late-"));
    try {
      writeGridWorkers(caller, [record()], root);
      await view(root, "unknown", [caller, "pane-start"]);
      const groups = await buildAgentsView(caller, { stateDir: root, git: gitByCwd({ "/repos": "/repos/proj-alpha" }), client: listing([caller, "pane-start"]),
        overviewData: [{ pane: "pane-start", state: "working", agent: "codex", handle: "jev-impl-1" }], runs: [], harnessRuns: runs("unknown") as any });
      expect(groups.flatMap((group) => group.rows.map((row) => [row.paneId, row.state]))).toEqual([["pane-start", "working"]]);
      expect(listAllGridWorkers(root).map((r) => r.workerPaneId)).toEqual(["pane-start"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("is closed and leaves the list once its pane is gone from the listing of a live caller", async () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-jev-launch-gone-"));
    try {
      writeGridWorkers(caller, [record()], root);
      const groups = await view(root, "unknown", [caller]);
      expect(groups).toEqual([]);
      expect(readGridWorkerRecords(caller, root)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a live worker of another caller", () => {
  const listing = (panes: string[]) => ({ listPanes: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ panes: panes.map((id) => ({ id })) }) }) }) as any;
  let repo: string;
  let savedPane: string | undefined;

  beforeEach(() => {
    savedPane = process.env.HERDR_PANE_ID;
    delete process.env.HERDR_PANE_ID;
    repo = mkdtempSync(join(tmpdir(), "herdr-jev-other-caller-"));
  });
  afterEach(() => {
    if (savedPane === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = savedPane;
    rmSync(repo, { recursive: true, force: true });
  });

  test("is neither pruned nor settled when the listing does not cover its caller", async () => {
    const root = process.env.HERDR_JEV_STATE_DIR!;
    const worker = localBackend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: repo, branch: "main", forkSha: null,
      pane: "wB1:p2", handle: "jev-b", objectiveDigest: createHash("sha256").update("b").digest("hex") } as any)!;
    writeGridWorkers("wA1:p1", [{ paneId: "wA1:p2", handle: "jev-a", cwd: repo }], root);
    writeGridWorkers("wB1:p1", [{ paneId: "wB1:p2", handle: "jev-b", cwd: repo, runId: worker.id }], root);

    const groups = await buildAgentsView(undefined, { stateDir: root, git: gitByCwd({}), client: listing(["wA1:p1", "wA1:p2"]), overviewData: [], runs: [], harnessRuns: [], showAll: true });

    expect(groups.flatMap((group) => group.rows.map((row) => row.paneId)).sort()).toEqual(["wA1:p2", "wB1:p2"]);
    expect(listAllGridWorkers(root).map((record) => record.workerPaneId).sort()).toEqual(["wA1:p2", "wB1:p2"]);
    expect(localBackend.list({ limit: 100, kind: "all" })?.find((run) => run.id === worker.id)?.stages?.[0]?.state).toBe("working");
  });

  test("is pruned and settled only when its own caller is listed and its pane is gone", async () => {
    const root = process.env.HERDR_JEV_STATE_DIR!;
    const worker = localBackend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: repo, branch: "main", forkSha: null,
      pane: "wB1:p2", handle: "jev-b", objectiveDigest: createHash("sha256").update("c").digest("hex") } as any)!;
    writeGridWorkers("wB1:p1", [{ paneId: "wB1:p2", handle: "jev-b", cwd: repo, runId: worker.id }], root);
    await buildAgentsView(undefined, { stateDir: root, git: gitByCwd({}), client: listing(["wB1:p1"]), overviewData: [], runs: [], harnessRuns: [] });
    expect(listAllGridWorkers(root)).toEqual([]);
    expect(localBackend.list({ limit: 100, kind: "all" })?.find((run) => run.id === worker.id)?.stages?.[0]?.state).toBe("closed");
  });
});

test("formatAgentsTable keeps long handles apart from the client and model columns", () => {
  const row = { slot: 1, state: "unknown" as const, loud: false, handle: "jev-impl-f9ae3579-2e6", client: "claude", model: "claude-sonnet-5-5", branch: "master", commitsAhead: 0, uncommitted: 2, run: "implementer/xhigh: verified" };
  const lines = formatAgentsTable([{ project: "p", rows: [row, { ...row, slot: 2, handle: "h", client: "codex", model: "gpt-6.1-terra" }] }]).split("\n");
  expect(lines[2]).toMatch(/jev-impl-f9ae3579-2e6\s+claude\s+claude-sonnet-5-5\s+master\s+implementer\/xhigh: verified$/);
  const column = (line: string, text: string) => line.indexOf(text);
  expect(column(lines[2]!, "claude ")).toBe(column(lines[1]!, "CLIENT"));
  expect(column(lines[3]!, "codex")).toBe(column(lines[1]!, "CLIENT"));
  expect(column(lines[2]!, "claude-sonnet-5-5")).toBe(column(lines[1]!, "MODEL"));
});

test("formatAgentsTable widens the C/U column for long counts and keeps it apart from the handle", () => {
  const row = { slot: 1, state: "unknown" as const, loud: false, handle: "jev-impl-9269ad7e-638", client: "claude", model: "claude-sonnet-5-5", branch: "master", commitsAhead: 140, uncommitted: 13, run: "implementer/xhigh: verified" };
  const lines = formatAgentsTable([{ project: "p", rows: [row, { ...row, slot: 2, handle: "h", commitsAhead: 0, uncommitted: 2 }] }]).split("\n");
  expect(lines[2]).toContain("140/13  jev-impl-9269ad7e-638");
  const column = (line: string, text: string) => line.indexOf(text);
  expect(column(lines[1]!, "HANDLE")).toBe(column(lines[2]!, "jev-impl-9269ad7e-638"));
  expect(column(lines[1]!, "HANDLE")).toBe(column(lines[3]!, "h "));
  expect(column(lines[1]!, "C/U")).toBe(column(lines[2]!, "140/13"));
});

test("formatAgentsTable keeps the C/U column at its minimum width for short counts", () => {
  const row = { slot: 1, state: "working" as const, loud: false, handle: "jev-a", client: "codex", model: "gpt-6.1-sol", branch: "main", commitsAhead: 1, uncommitted: 0, run: null };
  const lines = formatAgentsTable([{ project: "p", rows: [row] }]).split("\n");
  expect(lines[1]).toContain("C/U   HANDLE");
  expect(lines[2]).toContain("1/0   jev-a");
});
