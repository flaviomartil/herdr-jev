import { describe, expect, test } from "bun:test";
import { groupRuns, ladderCells, runLadder, runRank } from "../src/hud/pipeline.js";
import { HUD_MAX_PROJECT_GROUPS, hiddenProjectsLabel, renderHudFrame } from "../src/hud/render.js";
import { SWARM_GRID_THRESHOLD } from "../src/herdr/swarm-grid.js";
import { cycleTab, tabForKey } from "../src/hud/runner.js";
import type { HudEvidenceEntry, HudRunEntry, HudState } from "../src/hud/state.js";

const NOW = 1_700_000_000_000;

function run(over: Partial<HudRunEntry> & { runId: string }): HudRunEntry {
  return {
    harness: "codex",
    model: "gpt-5",
    state: "running",
    cwd: "/work/alpha",
    startedAt: NOW - 60_000,
    endedAt: null,
    lastEventAt: NOW - 1000,
    lastActivity: null,
    toolCount: 0,
    ...over,
  };
}

function receipt(runId: string, status: "pass" | "fail", kind: HudEvidenceEntry["kind"] = "test"): HudEvidenceEntry {
  return { runId, harness: "codex", kind, status, exitCode: status === "pass" ? 0 : 1, command: null, summary: "x", cwd: null, timestamp: NOW };
}

function state(runs: HudRunEntry[], evidence: HudEvidenceEntry[] = []): HudState {
  return {
    generatedAt: new Date(NOW).toISOString(),
    agents: { harnesses: [], runs, sessions: [] },
    evidence,
    health: { lockouts: [], breakers: [], activeLockouts: 0, openBreakers: 0 },
  };
}

describe("hud run ladder", () => {
  test("climbs started -> working -> verified -> done", () => {
    expect(runLadder(run({ runId: "a" }), []).reached).toBe(1);
    expect(runLadder(run({ runId: "a", toolCount: 3 }), []).reached).toBe(2);
    expect(runLadder(run({ runId: "a", toolCount: 3 }), [receipt("a", "pass")]).reached).toBe(3);
    const done = runLadder(run({ runId: "a", state: "done", toolCount: 3 }), [receipt("a", "pass")]);
    expect(done.reached).toBe(4);
    expect(done.label).toBe("done");
  });

  test("ignores other runs' receipts and the generic 'run' exit receipt", () => {
    expect(runLadder(run({ runId: "a", toolCount: 1 }), [receipt("b", "pass")]).reached).toBe(2);
    expect(runLadder(run({ runId: "a", toolCount: 1 }), [receipt("a", "pass", "run")]).reached).toBe(2);
  });

  test("flags failure from state or an unrecovered failing receipt", () => {
    expect(runLadder(run({ runId: "a", state: "failed", toolCount: 2 }), []).failed).toBe(true);
    expect(runLadder(run({ runId: "a", toolCount: 2 }), [receipt("a", "fail")]).failed).toBe(true);
    expect(runLadder(run({ runId: "a", toolCount: 2 }), [receipt("a", "fail"), receipt("a", "pass")]).failed).toBe(false);
  });

  test("renders fixed-width cells", () => {
    expect(ladderCells(2)).toBe("▰▰▱▱");
    expect(ladderCells(9)).toBe("▰▰▰▰");
    expect(ladderCells(-1)).toBe("▱▱▱▱");
  });
});

describe("hud run grouping", () => {
  test("groups by cwd, live projects first, running before finished", () => {
    const runs = [
      run({ runId: "old-done", cwd: "/work/beta", state: "done", lastEventAt: NOW }),
      run({ runId: "alpha-done", cwd: "/work/alpha", state: "done", lastEventAt: NOW - 5000 }),
      run({ runId: "alpha-run", cwd: "/work/alpha", state: "running", lastEventAt: NOW - 9000 }),
    ];
    const { groups } = groupRuns(runs);
    expect(groups.map((g) => g.name)).toEqual(["alpha", "beta"]);
    expect(groups[0]!.runs.map((r) => r.runId)).toEqual(["alpha-run", "alpha-done"]);
    expect(groups[0]!.running).toBe(1);
    expect(runRank("running")).toBeLessThan(runRank("blocked"));
    expect(runRank("blocked")).toBeLessThan(runRank("done"));
  });

  test("caps groups and rows and reports overflow", () => {
    const runs = [
      ...Array.from({ length: 5 }, (_, i) => run({ runId: `a${i}`, cwd: "/w/a", lastEventAt: NOW - i })),
      run({ runId: "b", cwd: "/w/b" }),
      run({ runId: "c", cwd: "/w/c" }),
    ];
    const r = groupRuns(runs, { maxGroups: 2, maxRunsPerGroup: 3 });
    expect(r.groups).toHaveLength(2);
    expect(r.groups[0]!.runs).toHaveLength(3);
    expect(r.groups[0]!.total).toBe(5);
    expect(r.hiddenGroups).toBe(1);
    expect(r.hiddenRuns).toBe(2 + 1);
  });

  test("runs without cwd land in '(no project)'", () => {
    expect(groupRuns([run({ runId: "x", cwd: null })]).groups[0]!.name).toBe("(no project)");
  });
});

describe("hud agents tab with pilot-inspired chrome", () => {
  test("renders project headers, ladder meters and legend", () => {
    const s = state(
      [
        run({ runId: "codex-1", toolCount: 4, lastActivity: "bash: bun test" }),
        run({ runId: "claude-1", harness: "claude", cwd: "/work/beta", state: "done", toolCount: 2 }),
      ],
      [receipt("codex-1", "pass"), receipt("claude-1", "pass")],
    );
    const frame = renderHudFrame(s, { tab: "agents", ansi: false, now: NOW, height: 30 });
    expect(frame).toContain("▸ alpha  1 running");
    expect(frame).toContain("▸ beta  1 done");
    expect(frame).toContain("▰▰▰▱ 3/4");
    expect(frame).toContain("▰▰▰▰ 4/4");
    expect(frame).toContain("● running");
    expect(frame).toContain("h/l or tab switch");
  });
});

describe("hud tab navigation keys", () => {
  test("h/l and tab cycle with wraparound", () => {
    expect(tabForKey("h")).toBe("prev");
    expect(tabForKey("l")).toBe("next");
    expect(tabForKey("\t")).toBe("next");
    expect(cycleTab("agents", -1)).toBe("health");
    expect(cycleTab("health", 1)).toBe("agents");
    expect(cycleTab("agents", 1)).toBe("evidence");
  });
});

describe("hud agents tab on short terminals", () => {
  test("falls back to a flat list with the project inline when headers do not fit", () => {
    const runs = Array.from({ length: 5 }, (_, i) => run({ runId: `r${i}`, cwd: `/w/p${i}`, lastEventAt: NOW - i }));
    const frame = renderHudFrame(state(runs), { tab: "agents", ansi: false, now: NOW, height: 14 });
    for (let i = 0; i < 5; i++) expect(frame).toContain(`r${i}`);
    expect(frame).not.toContain("▸ p0");
    expect(frame).toContain("p0");
  });
});

describe("hud agents tab hidden projects", () => {
  test("the project cap matches the Swarm Grid threshold (6)", () => {
    expect(HUD_MAX_PROJECT_GROUPS).toBe(SWARM_GRID_THRESHOLD);
    expect(HUD_MAX_PROJECT_GROUPS).toBe(6);
  });

  test("formats the hidden-projects line", () => {
    expect(hiddenProjectsLabel(1)).toBe("+1 more project");
    expect(hiddenProjectsLabel(2)).toBe("+2 more projects");
    expect(hiddenProjectsLabel(0)).toBeNull();
  });
});

describe("hud run ladder receipt order", () => {
  const at = (runId: string, status: "pass" | "fail", ts: number, kind: HudEvidenceEntry["kind"] = "test") => ({
    ...receipt(runId, status, kind),
    timestamp: ts,
  });

  test("a later failing receipt of the same kind overrides an earlier pass", () => {
    // Evidence is stored newest first, so feed it in both orders to prove the result follows timestamps.
    const newestFirst = [at("a", "fail", NOW), at("a", "pass", NOW - 5000)];
    const oldestFirst = [at("a", "pass", NOW - 5000), at("a", "fail", NOW)];
    for (const evidence of [newestFirst, oldestFirst]) {
      const ladder = runLadder(run({ runId: "a", toolCount: 2 }), evidence);
      expect(ladder.reached).toBe(2);
      expect(ladder.label).toBe("working");
      expect(ladder.failed).toBe(true);
    }
  });

  test("a later passing receipt of the same kind clears an earlier failure", () => {
    const ladder = runLadder(run({ runId: "a", toolCount: 2 }), [at("a", "pass", NOW), at("a", "fail", NOW - 5000)]);
    expect(ladder.reached).toBe(3);
    expect(ladder.label).toBe("verified");
    expect(ladder.failed).toBe(false);
  });

  test("is verified only when the latest receipt of every kind passed", () => {
    const mixed = runLadder(run({ runId: "a", toolCount: 2 }), [at("a", "pass", NOW, "test"), at("a", "fail", NOW - 1000, "lint")]);
    expect(mixed.reached).toBe(2);
    expect(mixed.failed).toBe(true);
    const allPass = runLadder(run({ runId: "a", toolCount: 2 }), [at("a", "pass", NOW, "test"), at("a", "fail", NOW - 3000, "lint"), at("a", "pass", NOW - 1000, "lint")]);
    expect(allPass.reached).toBe(3);
    expect(allPass.failed).toBe(false);
  });
});

describe("hud agents tab glyphs and flat overflow", () => {
  test("an interrupted run uses the failed glyph from the legend", () => {
    const frame = renderHudFrame(state([run({ runId: "int-1", state: "interrupted" })]), { tab: "agents", ansi: false, now: NOW, height: 30 });
    const row = frame.split("\n").find((l) => l.includes("int-1"))!;
    expect(row).toContain("✗");
    expect(row).not.toContain("○");
  });

  test("the flat fallback still reports runs past the per-project cap with '+N more'", () => {
    const runs = Array.from({ length: 6 }, (_, i) => run({ runId: `r${i}`, cwd: "/w/alpha", lastEventAt: NOW - i }));
    const tall = renderHudFrame(state(runs), { tab: "agents", ansi: false, now: NOW, height: 60 });
    expect(tall).toContain("▸ alpha");
    expect(tall).toContain("+2 more");
    const short = renderHudFrame(state(runs), { tab: "agents", ansi: false, now: NOW, height: 13 });
    expect(short).not.toContain("▸ alpha");
    expect(short).toContain("alpha");
    expect(short).toContain("+2 more");
  });
});

function runRow(over: Partial<HudRunEntry> & { runId: string }): string {
  const frame = renderHudFrame(state([run(over)]), { tab: "agents", width: 120, height: 20, ansi: false, now: NOW });
  return frame.split("\n").map(line => Bun.stripANSI(line)).find(line => line.includes(over.runId)) ?? "";
}

describe("hud run row", () => {
  test("blocked and retry runs show the attention glyph, idle keeps the idle glyph", () => {
    expect(runRow({ runId: "rb", state: "blocked" })).toContain("! ");
    expect(runRow({ runId: "rr", state: "retry" })).toContain("! ");
    expect(runRow({ runId: "ri", state: "idle" })).toContain("○ ");
    expect(runRow({ runId: "rb", state: "blocked" })).not.toContain("○");
  });

  test("a running run with an old last event shows stalled, a fresh one does not", () => {
    const stale = runRow({ runId: "rs", lastEventAt: NOW - 40 * 60_000 });
    expect(stale).toContain("stalled 40m");
    expect(runRow({ runId: "rf", lastEventAt: NOW - 60_000 })).not.toContain("stalled");
    expect(runRow({ runId: "rd", state: "done", lastEventAt: NOW - 40 * 60_000 })).not.toContain("stalled");
  });
});
