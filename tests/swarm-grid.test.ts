import { describe, expect, it } from "bun:test";
import { readOverview } from "../src/herdr/overview.js";
import { renderRadar } from "../src/herdr/radar.js";
import {
  BRAILLE_LEVELS,
  renderBrailleBar,
  renderSwarmGrid,
  renderSwarmGridDetailed,
  swarmGridColumns,
  SWARM_GRID_THRESHOLD,
  type SwarmAgentState,
  type SwarmGridAgent,
} from "../src/herdr/swarm-grid.js";
import { renderHudFrame } from "../src/hud/render.js";
import type { HudRunEntry, HudState } from "../src/hud/state.js";

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (s: string) => s.replace(ANSI_RE, "");

const SYNTHETIC_TASKS = [
  "acme-api · auth-audit",
  "billing-sync · stripe webhook retry",
  "cache-warmer · redis eviction tuning",
  "checkout-ui · cart state reducer",
  "search-index · stemmer tokenizer",
  "ledger-core · double-entry guard",
  "notify-worker · email batch queue",
  "metrics-pipe · histogram rollup",
  "oauth-bridge · pkce refresh flow",
  "schema-lint · migration diff check",
  "rate-limiter · sliding window test",
  "webhook-hub · hmac digest verify",
  "export-csv · streaming chunk writer",
  "profile-svc · avatar resize worker",
  "audit-trail · append-only checksum",
  "session-gc · expired token sweep",
  "feature-flags · cohort evaluator",
  "docs-parser · markdown ast walker",
  "queue-relay · dead-letter replay",
  "health-probe · readiness checks",
];

function makeSyntheticAgents(count: number, opts: { allDone?: boolean } = {}): SwarmGridAgent[] {
  const states: SwarmAgentState[] = ["done", "working", "working", "done", "blocked", "failed", "working", "done"];
  return Array.from({ length: count }, (_, i) => {
    const state: SwarmAgentState = opts.allDone ? "done" : states[i % states.length]!;
    const progress = state === "done" ? 100 : state === "working" ? 30 + ((i * 13) % 60) : state === "blocked" ? 50 : 40;
    return {
      id: `worker-${i + 1}`,
      label: `worker-${i + 1}`,
      snippet: SYNTHETIC_TASKS[i % SYNTHETIC_TASKS.length]!,
      state,
      progress,
    };
  });
}

function makeHudState(runCount: number, now = 1_700_000_000_000): HudState {
  const harnesses = ["claude", "codex", "agy", "opencode", "pi"];
  const runs: HudRunEntry[] = Array.from({ length: runCount }, (_, i) => {
    const state = i % 3 === 0 ? "done" : i % 7 === 0 ? "failed" : "running";
    return {
      runId: `run-${String(i + 1).padStart(2, "0")}`,
      harness: harnesses[i % harnesses.length]!,
      model: "synth-model-1",
      state,
      cwd: `/tmp/acme-workspace/svc-${i + 1}`,
      startedAt: now - 30_000,
      endedAt: state === "done" ? now - 5_000 : null,
      lastEventAt: now - 1_000,
      lastActivity: SYNTHETIC_TASKS[i % SYNTHETIC_TASKS.length]!,
      toolCount: (i % 5) + 1,
    };
  });
  return {
    generatedAt: new Date(now).toISOString(),
    agents: {
      harnesses: harnesses.map((harness) => {
        const mine = runs.filter((r) => r.harness === harness);
        return {
          harness,
          active: mine.filter((r) => r.state === "running").length,
          running: mine.filter((r) => r.state === "running").length,
          recoverable: 0,
          reconcileRequired: 0,
          completed: mine.filter((r) => r.state === "done").length,
          total: mine.length,
        };
      }),
      runs,
      sessions: [],
    },
    evidence: [],
    health: { lockouts: [], breakers: [], activeLockouts: 0, openBreakers: 0 },
  };
}

async function makeRadarAgents(count: number, now = 1_000_000) {
  const agents = Array.from({ length: count }, (_, i) => {
    const status = i % 3 === 0 ? "done" : i % 7 === 0 ? "blocked" : "working";
    const task = SYNTHETIC_TASKS[i % SYNTHETIC_TASKS.length]!;
    const report = {
      terminalId: `t-${i + 1}`,
      sessionId: `s-${i + 1}`,
      agent: i % 2 === 0 ? "codex" : "claude",
      cwd: `/tmp/acme/w-${i + 1}`,
      activity: task,
      percent: status === "done" ? 100 : 40 + ((i * 7) % 50),
      reason: null,
      reportedAt: now,
      inbox: null,
    };
    return {
      workspace_id: "w-acme",
      pane_id: `p-${i + 1}`,
      terminal_id: `t-${i + 1}`,
      cwd: `/tmp/acme/w-${i + 1}`,
      agent: i % 2 === 0 ? "codex" : "claude",
      agent_status: status,
      tokens: {
        jev_handle: `acme-${String(i + 1).padStart(2, "0")}`,
        jev_progress: JSON.stringify(report),
      },
    };
  });
  const snapshot = {
    focused_workspace_id: "w-acme",
    focused_pane_id: "p-1",
    workspaces: [{ workspace_id: "w-acme", label: "Acme", branch: "main" }],
    agents,
  };
  const run = async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot } }) });
  return readOverview(run, [], now, { radar: true });
}

describe("renderSwarmGrid", () => {
  it("computes responsive column counts across all width breakpoints", () => {
    expect(swarmGridColumns(44)).toBe(1);
    expect(swarmGridColumns(65)).toBe(1);
    expect(swarmGridColumns(66)).toBe(2);
    expect(swarmGridColumns(80)).toBe(2);
    expect(swarmGridColumns(99)).toBe(2);
    expect(swarmGridColumns(100)).toBe(3);
    expect(swarmGridColumns(139)).toBe(3);
    expect(swarmGridColumns(140)).toBe(4);
    expect(swarmGridColumns(179)).toBe(4);
    expect(swarmGridColumns(180)).toBe(5);
    expect(swarmGridColumns(220)).toBe(5);
  });

  it("renders 12 and 20 synthetic agents across 44, 80, 140, and 180 columns with strict width bounds", () => {
    const brailleSet = new Set<string>(BRAILLE_LEVELS);
    const widths = [44, 80, 140, 180] as const;

    for (const count of [12, 20] as const) {
      const agents = makeSyntheticAgents(count);
      const expectedWorking = agents.filter((a) => a.state === "working").length;
      const expectedDone = agents.filter((a) => a.state === "done").length;
      const expectedBlocked = agents.filter((a) => a.state === "blocked" || a.state === "waiting").length;
      const expectedFailed = agents.filter((a) => a.state === "failed").length;
      const expectedPct = Math.round((expectedDone / count) * 100);

      for (const width of widths) {
        const plain = renderSwarmGrid(agents, { width, noColor: true });
        expect(plain).not.toContain("\x1b");

        const lines = plain.split("\n");
        for (const line of lines) {
          expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
        }

        // Header + rule + ceil(count / cols) rows + blank line + footer
        const expectedCols = swarmGridColumns(width);
        expect(lines.length).toBe(4 + Math.ceil(count / expectedCols));
        expect(lines[0]).toContain("◈ Agent Swarm");
        expect(lines[0]).toContain(`${expectedWorking} working`);
        expect(lines[0]).toContain(`${expectedDone}/${count} done`);
        if (width >= 80) {
          expect(lines[0]).toContain(`${expectedBlocked} waiting`);
          expect(lines[0]).toContain(`${expectedFailed} failed`);
        }
        expect(lines[1]).toMatch(/^─+$/);
        expect(lines.at(-2)).toBe("");

        // Exact 3-digit indices 001..012 / 001..020
        for (let i = 1; i <= count; i++) {
          const idx = String(i).padStart(3, "0");
          expect(plain).toContain(`${idx} [`);
        }

        // Braille bars strictly use the Unicode braille ramp
        const bars = plain.match(/\[[^\]]+\]/g) ?? [];
        expect(bars.length).toBe(count);
        for (const bar of bars) {
          const inner = bar.slice(1, -1);
          expect(inner.length).toBeGreaterThanOrEqual(4);
          expect(inner.length).toBeLessThanOrEqual(6);
          for (const ch of inner) {
            expect(brailleSet.has(ch)).toBe(true);
          }
        }

        // Status glyphs present
        expect(plain).toContain("✓");
        expect(plain).toContain("!");
        expect(plain).toContain("✗");

        // Aggregate progress footer
        const footer = lines.at(-1)!;
        expect(footer).toContain(`● Working (${expectedDone}/${count})`);
        expect(footer).toContain(`${expectedPct}%`);
        expect(footer).toContain("━");

        // ANSI 256-color mode also respects width and emits color codes
        const colored = renderSwarmGrid(agents, { width, noColor: false });
        expect(colored).toContain("\x1b[");
        expect(colored).toContain("38;5;80"); // cyan accent/indices
        expect(colored).toContain("38;5;78"); // emerald working bar
        expect(colored).toContain("38;5;221"); // amber blocked
        expect(colored).toContain("38;5;203"); // red failed
        for (const line of colored.split("\n")) {
          expect(Bun.stringWidth(stripAnsi(line))).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  it("renders a Complete footer when every agent is done", () => {
    const agents = makeSyntheticAgents(12, { allDone: true });
    const out = renderSwarmGrid(agents, { width: 100, noColor: true });
    expect(out).toContain("◈ Agent Swarm · 0 working · 12/12 done");
    expect(out).toContain("✓ Complete (12/12)");
    expect(out).toContain("100%");
    expect(out).not.toContain("● Working");
  });

  it("sanitizes ANSI escape injection and wide CJK text without overflowing width", () => {
    const hostile: SwarmGridAgent[] = Array.from({ length: 8 }, (_, i) => ({
      id: `h-${i + 1}`,
      label: `h-${i + 1}`,
      snippet: `\x1b[31mFAKE-ANSI\x1b[0m\n国際化タスクテスト-${i + 1}-very-long-description`,
      state: i % 2 === 0 ? "working" : "done",
      progress: 65,
    }));
    const out = renderSwarmGrid(hostile, { width: 44, noColor: true });
    expect(out).not.toContain("\x1b");
    for (const line of out.split("\n")) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(44);
    }
  });

  it("renders braille progress bars smoothly across percentages and states", () => {
    expect(renderBrailleBar("done", 100, { color: false })).toBe("[⣿⣿⣿⣿⣿⣿]");
    expect(renderBrailleBar("working", 0, { color: false })).toBe("[⠀⠀⠀⠀⠀⠀]");
    expect(renderBrailleBar("working", 67, { color: false })).toBe("[⣿⣿⣿⣿⠀⠀]");
    const amber = renderBrailleBar("blocked", 50, { color: true });
    expect(amber).toContain("38;5;221");
    const red = renderBrailleBar("failed", 40, { color: true });
    expect(red).toContain("38;5;203");
  });

  it("sizes columns by innerWidth when indented and preserves ANSI colors when clipping narrow lines", () => {
    const agents = makeSyntheticAgents(8);
    // width=66 with 2-space indent gives innerWidth=64 -> 1 col instead of cramming 2 cols
    const indented = renderSwarmGridDetailed(agents, { width: 66, indent: "  ", noColor: true });
    expect(indented.columns).toBe(1);
    for (const line of indented.lines) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(66);
    }

    // Narrow 36-col colored render clips header cleanly while preserving ANSI color codes & reset
    const narrowColored = renderSwarmGrid(agents, { width: 36, noColor: false });
    const firstLine = narrowColored.split("\n")[0]!;
    expect(firstLine).toContain("38;5;80");
    expect(firstLine).toContain("38;5;78");
    expect(firstLine.endsWith("\x1b[0m")).toBe(true);
    for (const line of narrowColored.split("\n")) {
      expect(Bun.stringWidth(stripAnsi(line))).toBeLessThanOrEqual(36);
    }
  });

  it("respects maxLines budget while keeping selected agent visible", () => {
    const agents = makeSyntheticAgents(20);
    agents[18]!.selected = true;
    const res = renderSwarmGridDetailed(agents, { width: 80, noColor: true, maxLines: 6 });
    expect(res.lines.length).toBeLessThanOrEqual(6);
    expect(res.visibleIds.has("worker-19")).toBe(true);
    expect(res.lines[0]).toContain("◈ Agent Swarm");
    expect(res.lines.at(-2)).toBe("");
    expect(res.lines.at(-1)).toContain("● Working");
  });
});

describe("Radar & HUD auto-switch at > 6 agents", () => {
  it("keeps Radar detailed list at <= 6 agents, renders English footer & full-width selection, and switches to Swarm Grid at > 6 agents", async () => {
    const sixAgents = await makeRadarAgents(SWARM_GRID_THRESHOLD);
    const view6 = { global: false, expanded: true, selected: "p-1", notice: "" };
    const screen6 = renderRadar(sixAgents, view6, 120, 24, false, {});
    expect(screen6).toContain("Agents");
    expect(screen6).not.toContain("◈ Agent Swarm");
    expect(screen6).toContain("acme-01");
    expect(screen6).toContain("Enter open · r resume · t timeline · Esc / q");
    expect(screen6).not.toContain("Enter abrir");
    const selectedLine = screen6.split("\r\n").find((l) => l.includes("❯"))!;
    expect(Bun.stringWidth(selectedLine)).toBe(119);
    // Breathing blank line before Agents and divider rule before footer at height >= 16
    const lines6 = screen6.split("\r\n");
    expect(lines6[lines6.findIndex((l) => l.includes("Agents")) - 1]).toBe("");
    expect(lines6.at(-3)?.trim()).toMatch(/^─+$/);

    const twelveAgents = await makeRadarAgents(12);
    const view12 = { global: false, expanded: false, selected: "p-2", notice: "" };
    const screen12 = renderRadar(twelveAgents, view12, 140, 24, false, {});
    expect(screen12).toContain("◈ Agent Swarm");
    expect(screen12).toContain("001 [");
    expect(screen12).toContain("012 [");
    expect(screen12).toContain("● Working (");
    for (const line of screen12.split("\r\n")) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(140);
    }

    const twentyAgents = await makeRadarAgents(20);
    const screen20 = renderRadar(twentyAgents, { global: false, expanded: false, selected: "p-1", notice: "" }, 180, 24, true, {});
    expect(stripAnsi(screen20)).toContain("◈ Agent Swarm");
    expect(stripAnsi(screen20)).toContain("020 [");
    for (const line of screen20.split("\r\n")) {
      expect(Bun.stringWidth(stripAnsi(line))).toBeLessThanOrEqual(180);
    }
  });

  it("keeps HUD Recent runs list at <= 6 agents, colors inactive tab badges & full-width rules, and switches to Swarm Grid at > 6 agents", () => {
    const state6 = makeHudState(SWARM_GRID_THRESHOLD);
    state6.evidence = [{
      runId: "run-01",
      harness: "codex",
      kind: "test",
      status: "pass",
      exitCode: 0,
      command: "bun test",
      summary: "14 pass",
      cwd: "/tmp/acme-workspace/svc-1",
      timestamp: 1_700_000_000_000,
    }];
    const frame6 = renderHudFrame(state6, { tab: "agents", width: 120, height: 24, ansi: false });
    expect(frame6).toContain("Harnesses");
    expect(frame6).toContain("Recent runs and sessions");
    expect(frame6).not.toContain("◈ Agent Swarm");
    expect(frame6).toContain("run-01");
    expect(frame6.split("\n")[1]).toBe("─".repeat(120));
    expect(frame6.split("\n").at(-2)).toBe("─".repeat(120));

    const frame6Ansi = renderHudFrame(state6, { tab: "agents", width: 120, height: 24, ansi: true });
    // Inactive Evidence tab keeps semantic green color for ✓1 badge
    expect(frame6Ansi.split("\n")[0]).toContain("\x1b[38;5;114m ✓1\x1b[0m");

    const state12 = makeHudState(12);
    const frame12 = renderHudFrame(state12, { tab: "agents", width: 140, height: 24, ansi: false });
    expect(frame12).toContain("Harnesses");
    expect(frame12).toContain("◈ Agent Swarm");
    expect(frame12).not.toContain("Recent runs and sessions");
    expect(frame12).toContain("001 [");
    expect(frame12).toContain("012 [");
    expect(frame12).toContain("● Working (");
    for (const line of frame12.split("\n")) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(140);
    }

    const state20 = makeHudState(20);
    const frame20 = renderHudFrame(state20, { tab: "agents", width: 180, height: 24, ansi: true });
    const plain20 = stripAnsi(frame20);
    expect(plain20).toContain("◈ Agent Swarm");
    expect(plain20).toContain("001 [");
    expect(plain20).toContain("020 [");
    for (const line of plain20.split("\n")) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(180);
    }
  });
});
