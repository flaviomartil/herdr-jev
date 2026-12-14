import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOverview } from "../src/herdr/overview.js";
import { focusRadarPane, radarKey, radarRows, renderRadar } from "../src/herdr/radar.js";
import { windowsShim } from "./helpers.js";

const now = 1_000_000;
const report = { terminalId: "t1", sessionId: "s1", agent: "codex", cwd: "/one", activity: "Ready", percent: 100, reason: "review", reportedAt: now, inbox: null };
const snapshot = { focused_workspace_id: "w1", focused_pane_id: "p1", workspaces: [{ workspace_id: "w1", label: "Alpha", branch: "main" }, { workspace_id: "w2", label: "Beta", branch: "main" }], agents: [
  { workspace_id: "w1", pane_id: "p1", terminal_id: "t1", agent_session: { kind: "id", value: "s1" }, cwd: "/one", agent: "codex", agent_status: "working", tokens: { jev_handle: "worker-1", jev_progress: JSON.stringify(report) } },
  { workspace_id: "w1", pane_id: "p2", cwd: "/two", agent: "claude", agent_status: "blocked", tokens: {} },
  { workspace_id: "w1", pane_id: "p3", cwd: "/three", agent: "codex", agent_status: "done", tokens: {} },
  { workspace_id: "w2", pane_id: "p4", cwd: "/four", agent: "codex", agent_status: "working", tokens: {} },
] };
const run = async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot } }) });
const runs = [{ id: "run", timestampMs: now, mtimeMs: now, projection: { tasks: [
  { id: "build", state: "done", attempts: [{ actor: "codex", outcome: { evidence: "verified" } }] },
  { id: "review", state: "settled_unverified", attempts: [{ locator: { pane: "p1", agent: "worker-1" } }] },
] } }];

test("radar associates locator, distinguishes reports, scopes, navigates and focuses", async () => {
  const agents = await readOverview(run, runs, now, { radar: true });
  expect(agents.find(a => a.pane === "p1")?.hasRun).toBe(true);
  expect(agents.find(a => a.pane === "p3")?.hasRun).toBe(false);
  const conflictingRuns = [{ ...runs[0]!, projection: { tasks: [
    { id: "review", state: "working", attempts: [{ actor: "worker-1", locator: { pane: "p4", agent: "worker-1" } }] },
  ] } }];
  const conflict = await readOverview(run, conflictingRuns, now, { radar: true });
  expect(conflict.find(a => a.pane === "p1")?.hasRun).toBe(false);
  expect(conflict.find(a => a.pane === "p4")?.hasRun).toBe(true);
  const view = { global: false, expanded: false, selected: "p1", notice: "" };
  const env = {};
  expect(radarRows(agents, view, env).map(a => a.pane)).toEqual(["p2", "p1"]);
  expect(radarRows(agents, view, { HERDR_PLUGIN_CONTEXT_JSON: '{"focused_workspace_id":"w2"}' }).map(a => a.pane)).toEqual(["p4"]);
  const screen = renderRadar(agents, view, 120, 24, false, env);
  expect(screen).toContain("✓ verified  build");
  radarKey(agents, view, { name: "s" }, env);
  expect(renderRadar(agents, view, 120, 24, false, env)).toContain("reported · unverified  review");
  expect(screen).toContain("100% reported");
  expect(screen).toContain("1/2 verified");
  expect(screen).not.toContain("\x1b");
  expect(screen).not.toContain("Beta");
  radarKey(agents, view, { name: "k" }, env);
  expect(renderRadar(agents, view, 120, 24, false, env)).toContain("Update unavailable");
  expect(renderRadar(agents, view, 120, 24, false, env)).toContain("1/2 verified");
  expect(radarKey(agents, view, { name: "return" }, env)).toBe("focus:p2");
  const calls: string[][] = [];
  expect(await focusRadarPane("p2", async argv => { calls.push([...argv]); return { ok: true, code: 0, stdout: "", stderr: "" }; })).toBe("Focused p2");
  expect(calls[0]?.slice(-3)).toEqual(["agent", "focus", "p2"]);
  expect(await focusRadarPane("bad\n", run)).toContain("invalid pane");
  radarKey(agents, view, { name: "d" }, env);
  expect(radarRows(agents, view, env).map(a => a.pane)).toContain("p3");
  expect(view.selected).toBe("p2");
  radarKey(agents, view, { name: "g" }, env);
  expect(radarRows(agents, view, env).map(a => a.pane)).toContain("p4");
  expect(radarKey(agents, view, { name: "escape" }, env)).toBe("close");
  const stale = await readOverview(run, runs, now + 300_000, { radar: true });
  expect(stale.find(a => a.pane === "p1")?.report).toBeNull();
  const wideNames = agents.map(agent => ({ ...agent, project: "国際化".repeat(10), agent: "開発".repeat(10) }));
  expect(renderRadar(wideNames, view, 28, 12, false, env).split("\r\n").every(line => Bun.stringWidth(line) <= 28)).toBe(true);
  const narrow = renderRadar(agents, view, 28, 8, false, env);
  expect(narrow).toContain("Esc/q");
  expect(narrow).toContain("p2 claude");
});

test("interactive falls back to existing plain overview when redirected", async () => {
  const root = mkdtempSync(join(tmpdir(), "radar-test-"));
  try {
    const fake = join(root, "fake-herdr");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ result: { snapshot } })}'\n`);
    chmodSync(fake, 0o755);
    const env = { ...process.env, HOME: root, HERDR_BIN_PATH: windowsShim(fake), HERDR_JEV_STATE_DIR: root, HERDR_JEV_TEST_GUARD: "", AI_HARNESS_TEST_GUARD: "" };
    const invoke = async (args: string[]) => {
      const child = Bun.spawn([process.execPath, "run", "src/cli.ts", "overview", ...args], { env, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ code, err }).toEqual({ code: 0, err: "" });
      return out;
    };
    expect(await invoke(["--interactive"])).toBe(await invoke([]));
    expect(JSON.parse(await invoke(["--json", "--interactive"]))).toEqual(JSON.parse(await invoke(["--json"])));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("radar renders liveRun status/tool/summary/model from events.jsonl when progress report is absent", async () => {
  const enriched = (await readOverview(run, runs, now, { radar: true })).map((agent) =>
    agent.pane === "p2"
      ? {
          ...agent,
          model: "opencode-go/muse-ember-1.1-free",
          report: null,
          liveRun: {
            runId: "xm1",
            cli: "opencode",
            model: "opencode-go/muse-ember-1.1-free",
            status: "working",
            reason: null,
            tool: "Bash",
            toolPhase: "start",
            summary: "bun test",
            active: true,
            lastEventAt: now,
          },
        }
      : agent,
  );
  const screen = renderRadar(enriched, { global: false, expanded: false, selected: "p2", notice: "" }, 120, 24, false, {});
  expect(screen).toContain("opencode-go/muse-ember-1.1-free");
  expect(screen).toContain("working · Bash: bun test");
  expect(screen).not.toContain("Update unavailable");
});
