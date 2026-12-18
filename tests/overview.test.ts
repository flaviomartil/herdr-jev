import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatOverviewRun,
  isProcessAlive,
  LIVE_RUN_STALE_TTL_MS,
  listLiveEventRuns,
  matchRunForPane,
  readOverview,
  cleanModel,
} from "../src/herdr/overview.js";

test("overview joins projects, deduplicates branch reads and excludes transcripts", async () => {
  const calls: readonly string[][] = [];
  const run = async (argv: readonly string[]) => {
    (calls as string[][]).push([...argv]);
    return { ok: true, code: 0, stderr: "", stdout: argv.includes("snapshot") ? JSON.stringify({ result: { snapshot: {
      workspaces: [{ workspace_id: "w1", label: "API" }],
      agents: ["blocked", "working"].map((state) => ({ workspace_id: "w1", pane_id: state,
        cwd: "/tmp/api", agent: "codex", agent_status: state, terminal_title: "private transcript",
        tokens: { quota_model: "gpt-6.1-sol", quota_week_inline_normal: "7d 80%" } })),
    } } }) : "feature/task\n" };
  };
  const agents = await readOverview(run);
  expect(calls.length).toBe(2);
  expect(agents[0]).toMatchObject({ project: "API", branch: "feature/task", state: "blocked", weekly: "7d 80%" });
  expect(JSON.stringify(agents)).not.toContain("private transcript");
  await expect(readOverview(async () => ({ ok: true, code: 0, stderr: "", stdout: "{}" }))).rejects.toThrow("Invalid Herdr snapshot");
  await expect(readOverview(async () => ({ ok: false, code: 1, stderr: "offline", stdout: "" }))).rejects.toThrow("offline");
});

test("overview keeps the agent key as null for a pane herdr reports without an agent", async () => {
  const run = async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot: {
    workspaces: [{ workspace_id: "w1", label: "API" }],
    agents: [
      { workspace_id: "w1", pane_id: "plain", cwd: "/tmp/api", agent_status: "unknown", tokens: {} },
      { workspace_id: "w1", pane_id: "coder", cwd: "/tmp/api", agent: "codex", agent_status: "idle", tokens: {} },
    ],
  } } }) });
  const rows = JSON.parse(JSON.stringify(await readOverview(run, []))) as Array<Record<string, unknown>>;
  expect(rows.map((row) => row.agent).sort()).toEqual(["codex", null]);
  for (const row of rows) for (const key of ["pane", "agent", "state", "cwd"]) expect(key in row).toBe(true);
});

test("overview matches runs by pane id, agent handle, or cwd fallback and formats summary with age", async () => {
  const now = 1_000_000;
  const runs = [
    {
      id: "run-new-cwd",
      timestampMs: now - 30_000,
      mtimeMs: now - 30_000,
      projection: {
        cwd: "/tmp/api",
        tasks: [{ id: "implementer", state: "done" }],
      },
    },
    {
      id: "run-direct-pane",
      timestampMs: now - 120_000,
      mtimeMs: now - 120_000,
      projection: {
        tasks: [
          {
            id: "implementer",
            state: "failed",
            attempts: [{ pane: "pane-target" }],
          },
        ],
      },
    },
    {
      id: "run-direct-handle",
      timestampMs: now - 60_000,
      mtimeMs: now - 60_000,
      projection: {
        tasks: [
          {
            id: "advisor",
            state: "done",
            attempts: [{ agent: "jev-handle-1" }],
          },
        ],
      },
    },
  ];

  const paneMatch = matchRunForPane(runs, { pane: "pane-target", cwd: "/tmp/api" });
  expect(paneMatch?.id).toBe("run-direct-pane");
  expect(formatOverviewRun(paneMatch, now)).toBe("implementer:failed 2m ago");

  const handleMatch = matchRunForPane(runs, { pane: "other-pane", handle: "jev-handle-1" });
  expect(handleMatch?.id).toBe("run-direct-handle");
  expect(formatOverviewRun(handleMatch, now)).toBe("advisor:done 1m ago");

  const cwdMatch = matchRunForPane(runs, { pane: "unreferenced-pane", cwd: "/tmp/api" });
  expect(cwdMatch?.id).toBe("run-new-cwd");
  expect(formatOverviewRun(cwdMatch, now)).toBe("implementer:done 30s ago");

  const noMatch = matchRunForPane(runs, { pane: "nowhere", cwd: "/tmp/other" });
  expect(noMatch).toBeUndefined();
  expect(formatOverviewRun(noMatch, now)).toBe("");

  const runCommand = async (argv: readonly string[]) => {
    return {
      ok: true,
      code: 0,
      stderr: "",
      stdout: argv.includes("snapshot")
        ? JSON.stringify({
            result: {
              snapshot: {
                workspaces: [{ workspace_id: "w1", label: "API" }],
                agents: [
                  {
                    workspace_id: "w1",
                    pane_id: "pane-target",
                    cwd: "/tmp/api",
                    agent: "codex",
                    agent_status: "working",
                    tokens: {},
                  },
                  {
                    workspace_id: "w1",
                    pane_id: "pane-unmatched",
                    cwd: "/tmp/other",
                    agent: "codex",
                    agent_status: "idle",
                    tokens: {},
                  },
                ],
              },
            },
          })
        : "feature/task\n",
    };
  };

  const agents = await readOverview(runCommand, runs, now);
  expect(agents[0].run).toBe("implementer:failed 2m ago");
  expect(agents[1].run).toBe("");
});

test("cleanModel and readOverview trim leading zero-width spaces and whitespace from models", async () => {
  expect(cleanModel(" \u200B gpt-6.1-sol ")).toBe("gpt-6.1-sol");
  expect(cleanModel("")).toBeNull();
  expect(cleanModel(null)).toBeNull();

  const runCommand = async () => ({
    ok: true,
    code: 0,
    stderr: "",
    stdout: JSON.stringify({
      result: {
        snapshot: {
          workspaces: [{ workspace_id: "w1", label: "API" }],
          agents: [
            {
              workspace_id: "w1",
              pane_id: "p1",
              cwd: "/tmp/api",
              agent: "codex",
              agent_status: "working",
              tokens: { quota_model: "  \u200B  gpt-6.1-sol  " },
            },
          ],
        },
      },
    }),
  });

  const agents = await readOverview(runCommand);
  expect(agents[0].model).toBe("gpt-6.1-sol");
});

test("matchRunForPane and readOverview fail closed on ambiguous sibling CWDs without direct pane match", async () => {
  const now = 1_000_000;
  const runs = [
    {
      id: "run-shared-cwd",
      timestampMs: now - 10_000,
      mtimeMs: now - 10_000,
      projection: {
        cwd: "/tmp/shared",
        tasks: [{ id: "implementer", state: "done" }],
      },
    },
    {
      id: "run-direct-p1",
      timestampMs: now - 20_000,
      mtimeMs: now - 20_000,
      projection: {
        cwd: "/tmp/shared",
        tasks: [{ id: "reviewer", state: "working", attempts: [{ pane: "p1" }] }],
      },
    },
  ];

  expect(matchRunForPane(runs, { pane: "p2", cwd: "/tmp/shared" }, { siblingCwds: ["/tmp/shared"] })?.id).toBe("run-shared-cwd");
  expect(matchRunForPane(runs, { pane: "p2", cwd: "/tmp/shared/" }, { siblingCwds: ["/tmp/shared"] })?.id).toBe("run-shared-cwd");
  expect(matchRunForPane(runs, { pane: "p2", cwd: "/tmp/shared" }, { siblingCwds: ["/tmp/shared", "/tmp/shared/"] })).toBeUndefined();
  expect(matchRunForPane(runs, { pane: "p1", cwd: "/tmp/shared" }, { siblingCwds: ["/tmp/shared", "/tmp/shared"] })?.id).toBe("run-direct-p1");

  const runCommand = async (argv: readonly string[]) => ({
    ok: true,
    code: 0,
    stderr: "",
    stdout: argv.includes("snapshot")
      ? JSON.stringify({
          result: {
            snapshot: {
              workspaces: [{ workspace_id: "w1", label: "Shared" }],
              agents: [
                { workspace_id: "w1", pane_id: "p1", cwd: "/tmp/shared", agent: "codex", agent_status: "working", tokens: {} },
                { workspace_id: "w1", pane_id: "p2", cwd: "/tmp/shared", agent: "claude", agent_status: "idle", tokens: {} },
              ],
            },
          },
        })
      : "main\n",
  });

  const agents = await readOverview(runCommand, runs, now);
  const byPane = new Map(agents.map((a) => [a.pane, a]));
  expect(byPane.get("p1")?.run).toBe("reviewer:working 20s ago");
  expect(byPane.get("p2")?.run).toBe("");
});

test("readOverview includes agy/antigravity nativeSession and enriches missing model/progress from runs/*/events.jsonl", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "overview-events-"));
  try {
    const now = 2_000_000;
    const mkRun = (id: string, lines: object[]) => {
      const dir = join(stateDir, "runs", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    };

    mkRun("xm1-pane", [
      { t: now - 10_000, type: "start", cli: "opencode", model: "opencode-go/muse-ember-1.1-free", cwd: "/tmp/oc", paneId: "p-oc" },
      { t: now - 2_000, type: "tool", phase: "start", tool: "Bash", summary: "bun test" },
    ]);
    mkRun("xm2-session", [
      { t: now - 12_000, type: "start", cli: "antigravity", sessionId: "agy-sess-1", model: "gemini-3-pro", cwd: "/tmp/agy" },
      { t: now - 1_500, type: "status", status: "blocked", reason: "approval", message: "Approve deploy" },
    ]);
    const bigDir = join(stateDir, "runs", "xm3-big");
    mkdirSync(bigDir, { recursive: true });
    const startLine = JSON.stringify({ t: now - 20_000, type: "start", cli: "codex", pid: process.pid, model: "gpt-6.1-sol", cwd: "/tmp/big" }) + "\n";
    const pad = (JSON.stringify({ t: now - 10_000, type: "out", line: "x".repeat(500) }) + "\n").repeat(600);
    const tailLine = JSON.stringify({ t: now - 500, type: "tool", phase: "start", tool: "Edit", summary: "src/app.ts" }) + "\n";
    writeFileSync(join(bigDir, "events.jsonl"), startLine + pad + tailLine);
    mkRun("xm4-clicwd", [
      { t: now - 8_000, type: "start", cli: "codex", model: "gpt-6.1-terra", cwd: "/tmp/solo" },
      { t: now - 1_000, type: "status", status: "working", message: "Running checks" },
    ]);

    const snapshot = {
      workspaces: [{ workspace_id: "w1", label: "Demo", branch: "main" }],
      agents: [
        { workspace_id: "w1", pane_id: "p-oc", cwd: "/tmp/oc", agent: "opencode", agent_status: "working", tokens: { jev_handle: "opencode" } },
        { workspace_id: "w1", pane_id: "p-agy", cwd: "/tmp/agy", agent: "agy", agent_status: "idle", agent_session: { kind: "id", value: "agy-sess-1" }, tokens: { jev_handle: "agy" } },
        { workspace_id: "w1", pane_id: "p-big", cwd: "/tmp/big", agent: "codex", pid: process.pid, agent_status: "working", tokens: {} },
        { workspace_id: "w1", pane_id: "p-solo", cwd: "/tmp/solo", agent: "codex", agent_status: "working", tokens: {} },
      ],
    };
    const runCommand = async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot } }) });
    const rows = await readOverview(runCommand, stateDir, now, { radar: true });
    const byPane = new Map(rows.map((r) => [r.pane, r]));

    expect(byPane.get("p-oc")).toMatchObject({
      model: "opencode-go/muse-ember-1.1-free",
      liveRun: { runId: "xm1-pane", tool: "Bash", summary: "bun test", status: "working", active: true },
    });
    expect(byPane.get("p-agy")).toMatchObject({
      nativeSession: "agy:agy-sess-1",
      model: "gemini-3-pro",
      attention: "now",
      attentionReason: "approval",
      liveRun: { runId: "xm2-session", status: "blocked", reason: "approval", active: true },
    });
    expect(byPane.get("p-big")).toMatchObject({
      model: "gpt-6.1-sol",
      liveRun: { runId: "xm3-big", tool: "Edit", summary: "src/app.ts", active: true },
    });
    expect(byPane.get("p-solo")).toMatchObject({
      model: "gpt-6.1-terra",
      liveRun: { runId: "xm4-clicwd", status: "working", summary: "Running checks", active: true },
    });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("listLiveEventRuns and readOverview enforce PID liveness, staleness TTL, and pane client/session compatibility", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "overview-g8-"));
  try {
    const now = 5_000_000;
    const mkRun = (id: string, lines: object[]) => {
      const dir = join(stateDir, "runs", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    };

    // Dead PID crashed without exit event -> inactive immediately, no phantom blocked attention.
    mkRun("dead-pid", [
      { t: now - 10_000, type: "start", cli: "codex", pid: 99991, paneId: "p-dead", model: "gpt-6.1-sol", cwd: "/tmp/dead" },
      { t: now - 5_000, type: "status", status: "blocked", reason: "approval" },
    ]);
    // Live PID older than 15 min without fresh events -> stays active.
    mkRun("live-pid-old", [
      { t: now - LIVE_RUN_STALE_TTL_MS - 60_000, type: "start", cli: "codex", pid: 77777, paneId: "p-live-old", model: "gpt-6.1-sol", cwd: "/tmp/live-old" },
    ]);
    // Abandoned run without PID older than 15 min -> ages out as inactive.
    mkRun("stale-nopid", [
      { t: now - LIVE_RUN_STALE_TTL_MS - 1_000, type: "start", cli: "opencode", paneId: "p-stale", model: "stale-model", cwd: "/tmp/stale" },
    ]);
    // Reused pane: old codex run on p-reused, snapshot now runs claude on p-reused -> must NOT attach.
    mkRun("reused-codex", [
      { t: now - 5_000, type: "start", cli: "codex", paneId: "p-reused", model: "wrong-codex-model", cwd: "/tmp/reused" },
    ]);
    // Reused pane with mismatched sessionId: old session on p-sess vs new session in snapshot -> must NOT attach.
    mkRun("reused-sess", [
      { t: now - 5_000, type: "start", cli: "codex", paneId: "p-sess", sessionId: "sess-old", model: "old-sess-model", cwd: "/tmp/sess" },
    ]);
    // Alias match: antigravity run on p-agy-alias matches agy agent on same pane.
    mkRun("alias-agy", [
      { t: now - 5_000, type: "start", cli: "antigravity", paneId: "p-agy-alias", sessionId: "conv-1", model: "gemini-4-pro", cwd: "/tmp/agy-alias" },
      { t: now - 2_000, type: "status", status: "blocked", reason: "question", sessionId: "conv-1" },
      { t: now - 1_000, type: "status", status: "working", sessionId: "conv-1", subSessionId: "sub-1" },
    ]);
    // AgY Stop emits status: "idle" (or "error") with NO exit event while host pid stays alive -> must NOT be active.
    mkRun("agy-stopped-idle", [
      { t: now - 4_000, type: "start", cli: "agy", pid: 77777, paneId: "p-agy-idle", sessionId: "conv-idle", model: "gemini-4-pro", cwd: "/tmp/agy-idle" },
      { t: now - 3_000, type: "status", status: "working", sessionId: "conv-idle" },
      { t: now - 1_000, type: "status", status: "idle", reason: "done", sessionId: "conv-idle" },
    ]);
    mkRun("agy-stopped-error", [
      { t: now - 4_000, type: "start", cli: "agy", pid: 77777, paneId: "p-agy-err", sessionId: "conv-err", model: "gemini-4-pro", cwd: "/tmp/agy-err" },
      { t: now - 1_000, type: "status", status: "error", reason: "failed", sessionId: "conv-err" },
    ]);

    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(-1)).toBe(false);

    const isPidAlive = (pid: number) => pid === 77777;
    const runs = listLiveEventRuns(stateDir, 100, now, isPidAlive);
    const byId = new Map(runs.map((r) => [r.runId, r]));
    expect(byId.get("dead-pid")?.active).toBe(false);
    expect(byId.get("live-pid-old")?.active).toBe(true);
    expect(byId.get("stale-nopid")?.active).toBe(false);
    expect(byId.get("alias-agy")?.status).toBe("blocked");
    expect(byId.get("agy-stopped-idle")).toMatchObject({ active: false, status: "idle" });
    expect(byId.get("agy-stopped-error")).toMatchObject({ active: false, status: "error" });

    const snapshot = {
      workspaces: [{ workspace_id: "w1", label: "Demo", branch: "main" }],
      agents: [
        { workspace_id: "w1", pane_id: "p-dead", cwd: "/tmp/dead", agent: "codex", agent_status: "idle", tokens: {} },
        { workspace_id: "w1", pane_id: "p-live-old", cwd: "/tmp/live-old", agent: "codex", agent_status: "working", tokens: {} },
        { workspace_id: "w1", pane_id: "p-stale", cwd: "/tmp/stale", agent: "opencode", agent_status: "idle", tokens: {} },
        { workspace_id: "w1", pane_id: "p-reused", cwd: "/tmp/reused", agent: "claude", agent_status: "working", tokens: {} },
        { workspace_id: "w1", pane_id: "p-sess", cwd: "/tmp/sess", agent: "codex", agent_status: "working", agent_session: { kind: "id", value: "sess-new" }, tokens: {} },
        { workspace_id: "w1", pane_id: "p-agy-alias", cwd: "/tmp/agy-alias", agent: "agy", agent_status: "idle", agent_session: { kind: "id", value: "conv-1" }, tokens: {} },
        { workspace_id: "w1", pane_id: "p-agy-idle", cwd: "/tmp/agy-idle", agent: "agy", agent_status: "idle", agent_session: { kind: "id", value: "conv-idle" }, tokens: {} },
        { workspace_id: "w1", pane_id: "p-agy-err", cwd: "/tmp/agy-err", agent: "agy", agent_status: "idle", agent_session: { kind: "id", value: "conv-err" }, tokens: {} },
      ],
    };
    const runCommand = async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot } }) });
    const rows = await readOverview(runCommand, stateDir, now, { isPidAlive });
    const byPane = new Map(rows.map((r) => [r.pane, r]));

    // Dead PID within PROGRESS_TTL_MS still shows inactive liveRun, never raises blocked attention.
    expect(byPane.get("p-dead")?.liveRun?.active).toBe(false);
    expect(byPane.get("p-dead")?.attention).toBe("none");
    // Dead PID ages out completely once past PROGRESS_TTL_MS.
    const agedRows = await readOverview(runCommand, stateDir, now + 400_000, { isPidAlive });
    expect(agedRows.find((r) => r.pane === "p-dead")?.liveRun).toBeNull();
    // Idle/error agy Stop runs with live PID are inactive and age out past PROGRESS_TTL_MS.
    expect(byPane.get("p-agy-idle")?.liveRun).toMatchObject({ runId: "agy-stopped-idle", status: "idle", active: false });
    expect(byPane.get("p-agy-err")?.liveRun).toMatchObject({ runId: "agy-stopped-error", status: "error", active: false });
    expect(agedRows.find((r) => r.pane === "p-agy-idle")?.liveRun).toBeNull();

    // Live PID stays attached even past 15-min TTL.
    expect(byPane.get("p-live-old")?.liveRun).toMatchObject({ runId: "live-pid-old", active: true });
    // Abandoned no-PID run past 15-min TTL is not attached as liveRun.
    expect(byPane.get("p-stale")?.liveRun).toBeNull();
    // Reused pane with different harness does NOT inherit old run or model.
    expect(byPane.get("p-reused")?.liveRun).toBeNull();
    expect(byPane.get("p-reused")?.model).toBeNull();
    // Reused pane with different sessionId does NOT inherit old run or model.
    expect(byPane.get("p-sess")?.liveRun).toBeNull();
    expect(byPane.get("p-sess")?.model).toBeNull();
    // Alias match succeeds and root blocked status survives child subSessionId working event.
    expect(byPane.get("p-agy-alias")).toMatchObject({
      model: "gemini-4-pro",
      attention: "now",
      attentionReason: "question",
      liveRun: { runId: "alias-agy", status: "blocked", active: true },
    });
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
