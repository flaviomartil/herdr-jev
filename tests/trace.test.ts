import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createToolSpan,
  finishToolSpan,
  findStuckSpans,
  filterTraceSpans,
  formatTrace,
  recordTraceSpan,
  traceIndexPath,
} from "../src/orchestration/trace.js";

describe("trace spans", () => {
  test("tool filter matches literal text case-insensitively", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-literal-"));
    try {
      const literal = createToolSpan({ tool: "Run[Task].*" });
      recordTraceSpan(literal, dir);
      recordTraceSpan(createToolSpan({ tool: "RunTask" }), dir);
      expect(filterTraceSpans({ tool: "[TASK].*" }, dir).map(span => span.id)).toEqual([literal.id]);
      expect(filterTraceSpans({ tool: "[" }, dir).map(span => span.id)).toEqual([literal.id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("read-only trace operations do not create directories and surface unexpected errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-read-"));
    try {
      const absent = join(dir, "absent");
      expect(traceIndexPath(absent)).toBe(join(absent, "trace", "index.jsonl"));
      expect(filterTraceSpans({}, absent)).toEqual([]);
      expect(findStuckSpans({}, absent)).toEqual([]);
      expect(existsSync(absent)).toBe(false);
      mkdirSync(join(dir, "trace", "index.jsonl"), { recursive: true });
      expect(() => filterTraceSpans({}, dir)).toThrow();
      expect(() => findStuckSpans({}, dir)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("default trace reads do not migrate legacy state", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-migration-"));
    const keys = ["HOME", "AI_HARNESS_GENERATED_DIR", "HERDR_JEV_STATE_DIR", "HERDR_PLUGIN_STATE_DIR", "HERDR_JEV_TEST_GUARD", "AI_HARNESS_TEST_GUARD"] as const;
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      for (const key of keys) delete process.env[key];
      process.env.HOME = dir;
      process.env.AI_HARNESS_GENERATED_DIR = join(dir, "generated");
      mkdirSync(process.env.AI_HARNESS_GENERATED_DIR, { recursive: true });
      const configured = join(dir, "configured");
      writeFileSync(join(process.env.AI_HARNESS_GENERATED_DIR, "tool-env.json"), JSON.stringify({ tools: { "herdr-jev": { stateDir: configured } } }));
      const legacy = join(dir, ".local", "state", "herdr-jev");
      mkdirSync(legacy, { recursive: true });
      expect(filterTraceSpans()).toEqual([]);
      expect(existsSync(legacy)).toBe(true);
      expect(existsSync(configured)).toBe(false);
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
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
