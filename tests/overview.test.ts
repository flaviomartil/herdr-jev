import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatOverviewRun, matchRunForPane, readOverview, cleanModel } from "../src/herdr/overview.js";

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
    const startLine = JSON.stringify({ t: now - 20_000, type: "start", cli: "codex", pid: 4242, model: "gpt-6.1-sol", cwd: "/tmp/big" }) + "\n";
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
        { workspace_id: "w1", pane_id: "p-big", cwd: "/tmp/big", agent: "codex", pid: 4242, agent_status: "working", tokens: {} },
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
