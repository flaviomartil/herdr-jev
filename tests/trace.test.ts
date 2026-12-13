import { describe, expect, test } from "bun:test";
import {
  createToolSpan,
  finishToolSpan,
  findStuckSpans,
  filterTraceSpans,
  formatTrace,
  recordTraceSpan,
} from "../src/orchestration/trace.js";

describe("trace spans", () => {
  test("records a span and reads it back via filter", () => {
    const span = createToolSpan({ tool: "herdr_plan", subagent: "s1" });
    recordTraceSpan(span);
    const spans = filterTraceSpans({});
    expect(spans.some((s) => s.id === span.id)).toBe(true);
  });

  test("finishToolSpan sets status/ms and re-record reflects it", () => {
    const span = createToolSpan({ tool: "bash", subagent: "s2", model: "claude" });
    recordTraceSpan(span);
    finishToolSpan(span, { status: "ok" });
    recordTraceSpan(span);
    const found = filterTraceSpans({}).find((s) => s.id === span.id)!;
    expect(found.status).toBe("ok");
  });

  test("filterTraceSpans filters by tool and status array", () => {
    const a = createToolSpan({ tool: "bash", subagent: "a" });
    const b = createToolSpan({ tool: "read", subagent: "b" });
    recordTraceSpan(a);
    recordTraceSpan(b);
    finishToolSpan(a, { status: "error" });
    recordTraceSpan(a);
    const byTool = filterTraceSpans({ tool: "bash" });
    expect(byTool.length).toBeGreaterThan(0);
    expect(byTool.every((s) => s.tool.includes("bash"))).toBe(true);
    const byStatus = filterTraceSpans({ status: ["error"] });
    expect(byStatus.length).toBeGreaterThan(0);
  });

  test("findStuckSpans returns timed-out spans sorted by ms desc", () => {
    const stuck = createToolSpan({ tool: "herdr_clink", subagent: "x" });
    recordTraceSpan(stuck);
    finishToolSpan(stuck, { status: "timeout" });
    recordTraceSpan(stuck);
    const stucks = findStuckSpans({ statuses: ["timeout"] });
    expect(stucks.length).toBeGreaterThan(0);
    const sorted = stucks.slice().sort((p, q) => q.span.ms - p.span.ms);
    expect(sorted).toEqual(stucks);
  });

  test("formatTrace renders tool names", () => {
    const span = createToolSpan({ tool: "bash" });
    recordTraceSpan(span);
    finishToolSpan(span, { status: "ok" });
    const text = formatTrace(filterTraceSpans({}));
    expect(text).toContain("bash");
  });
});
