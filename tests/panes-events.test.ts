import { describe, expect, test } from "bun:test";
import { normalizeLiveStatus, parseEvents, summarize, type RunEvent } from "../src/panes/events";

describe("panes/events summarize", () => {
  test("reflects live status, tool activity, metadata, and aggregated usage while keeping state running", () => {
    const events: RunEvent[] = [
      {
        t: 100,
        type: "start",
        cli: "opencode",
        model: "opencode-go/muse-ember-1.1-free",
        cwd: "/repo/app",
        paneId: "w1:p2",
        parent: "w1:p1",
        parentRunId: "run-parent-1",
        pid: 4321,
      },
      { t: 110, type: "status", status: "working" },
      { t: 120, type: "tool", phase: "start", callId: "c1", tool: "read", summary: "src/index.ts" },
      { t: 130, type: "tool", phase: "done", callId: "c1", tool: "read", summary: "src/index.ts", durationMs: 10 },
      { t: 140, type: "usage", inputTokens: 120, outputTokens: 30, cacheReadTokens: 50, costUsd: 0.002 },
      { t: 150, type: "status", status: "blocked", reason: "approval", message: "waiting for approval" },
      { t: 160, type: "tool", phase: "start", callId: "c2", tool: "bash", summary: "bun test" },
      { t: 170, type: "usage", inputTokens: 80, outputTokens: 20, cacheReadTokens: 10, costUsd: 0.001 },
      { t: 180, type: "receipt", kind: "test", ok: true, tool: "bash", summary: "2 pass", exitCode: 0 },
      { t: 190, type: "progress", step: 2 },
      { t: 195, type: "verification", ok: true },
    ];

    const sum = summarize("opencode-s1", events);
    expect(sum.state).toBe("running");
    expect(sum.status).toBe("blocked");
    expect(sum.cli).toBe("opencode");
    expect(sum.model).toBe("opencode-go/muse-ember-1.1-free");
    expect(sum.cwd).toBe("/repo/app");
    expect(sum.paneId).toBe("w1:p2");
    expect(sum.parent).toBe("w1:p1");
    expect(sum.parentRunId).toBe("run-parent-1");
    expect(sum.pid).toBe(4321);
    expect(sum.lastTool).toBe("bash");
    expect(sum.lastToolSummary).toBe("bun test");
    expect(sum.toolCount).toBe(2);
    expect(sum.usage).toEqual({
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 60,
      costUsd: 0.003,
    });
  });

  test("supports legacy status.state and tool.status/command fields and counts anonymous tool pairs once", () => {
    const events = parseEvents([
      JSON.stringify({ t: 1, type: "start", cli: "codex", model: "gpt-6.1-terra", cwd: "/work" }),
      JSON.stringify({ t: 2, type: "tool", status: "start", tool: "shell", command: "bun test" }),
      JSON.stringify({ t: 3, type: "tool", status: "done", tool: "shell", command: "bun test", exitCode: 0 }),
      JSON.stringify({ t: 4, type: "status", state: "retry", reason: "rate_limit" }),
    ].join("\n"));

    const sum = summarize("codex-s1", events);
    expect(sum.state).toBe("running");
    expect(sum.status).toBe("retry");
    expect(sum.lastTool).toBe("shell");
    expect(sum.lastToolSummary).toBe("bun test");
    expect(sum.toolCount).toBe(1);
    expect(sum.usage).toBeNull();
  });

  test("transitions status cleanly for queued, running, idle, error, done, failed, timeout, and interrupted", () => {
    expect(summarize("q", []).status).toBeNull();
    expect(summarize("q", [{ t: 1, type: "queued" }]).state).toBe("queued");

    const runningNoStatus = summarize("r", [{ t: 1, type: "start", cli: "agy" }]);
    expect([runningNoStatus.state, runningNoStatus.status]).toEqual(["running", "working"]);

    const midSession = summarize("m", [{ t: 1, type: "status", status: "idle" }]);
    expect([midSession.state, midSession.status]).toEqual(["running", "idle"]);

    const errStatus = summarize("e", [{ t: 1, type: "start" }, { t: 2, type: "status", status: "error" }]);
    expect([errStatus.state, errStatus.status]).toEqual(["running", "error"]);

    const doneAfterBlocked = summarize("d", [
      { t: 1, type: "start" },
      { t: 2, type: "status", status: "blocked" },
      { t: 3, type: "exit", outcome: "done", code: 0 },
    ]);
    expect([doneAfterBlocked.state, doneAfterBlocked.status]).toEqual(["done", "idle"]);

    const failed = summarize("f", [{ t: 1, type: "start" }, { t: 2, type: "exit", outcome: "failed", code: 1 }]);
    expect([failed.state, failed.status]).toEqual(["failed", "error"]);

    const timedOut = summarize("t", [{ t: 1, type: "start" }, { t: 2, type: "timeout" }, { t: 3, type: "exit", outcome: "failed", code: 124 }]);
    expect([timedOut.state, timedOut.status]).toEqual(["timeout", "error"]);

    const interrupted = summarize("i", [{ t: 1, type: "start" }, { t: 2, type: "interrupted" }]);
    expect([interrupted.state, interrupted.status]).toEqual(["interrupted", null]);
  });

  test("aggregates token-only usage with costUsd null and tracks latest model", () => {
    const sum = summarize("u", [
      { t: 1, type: "start", cli: "agy", model: "gemini-4-hydrogen" },
      { t: 2, type: "usage", inputTokens: 40, outputTokens: 10, model: "gemini-4-carbon" },
    ]);
    expect(sum.model).toBe("gemini-4-carbon");
    expect(sum.usage).toEqual({
      inputTokens: 40,
      outputTokens: 10,
      cacheReadTokens: 0,
      costUsd: null,
    });
    expect(normalizeLiveStatus("retry")).toBe("retry");
    expect(normalizeLiveStatus("bogus")).toBeNull();
  });
});
