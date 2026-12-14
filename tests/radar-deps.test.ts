import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  findBlocked,
  findGraphCycle,
  formatRadar,
  makeRadarId,
  radarJobs,
  radarPath,
  readRadar,
  topoSort,
  validateRadar,
  writeRadar,
  type RadarJob,
} from "../src/herdr/radar-deps.js";

function graph(): RadarJob[] {
  return [
    { id: "a", agent: "researcher", task: "gather", status: "done", deps: [] },
    { id: "b", agent: "implementer", task: "build", status: "running", deps: ["a"] },
    { id: "c", agent: "reviewer", task: "review", status: "queued", deps: ["b"] },
  ];
}

const stateDir = mkdtempSync(join(tmpdir(), "herdr-jev-test-radar-"));

describe("radar dependencies", () => {
  test("validateRadar flags unknown deps", () => {
    const single = [{ id: "a", agent: "x", task: "t", status: "queued", deps: ["missing"] }];
    expect(validateRadar(single)[0]).toContain("missing");
    expect(validateRadar(graph())).toEqual([]);
  });

  test("topoSort orders by dependencies and throws on cycle", () => {
    const order = topoSort(graph());
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
    const cyclic = [{ id: "a", agent: "x", task: "t", status: "queued", deps: ["b"] }, { id: "b", agent: "x", task: "t", status: "queued", deps: ["a"] }];
    expect(() => topoSort(cyclic)).toThrow(/cycle/);
  });

  test("findGraphCycle detects a two-node cycle", () => {
    const cyclic = [{ id: "a", agent: "x", task: "t", status: "queued", deps: ["b"] }, { id: "b", agent: "x", task: "t", status: "queued", deps: ["a"] }];
    expect(findGraphCycle(cyclic)).toBeTruthy();
    expect(findGraphCycle(graph())).toBeNull();
  });

  test("findBlocked distinguishes blocked vs idle", () => {
    const g = graph();
    const findings = findBlocked(g, (id) => g.find((j) => j.id === id)!.status);
    // c is blocked waiting on b (running); b blocked waiting on a (done) -> b is idle
    const c = findings.find((f) => f.id === "c");
    expect(c?.reason).toBe("blocked");
    const b = findings.find((f) => f.id === "b");
    expect(b?.reason).toBe("idle");
  });

  test("ignores finished jobs and keeps unverified dependencies blocked", () => {
    const jobs = radarJobs([
      { id: "unverified", state: "settled_unverified" },
      { id: "verified", state: "verified" },
      { id: "finished", state: "done", deps: ["unverified"] },
      { id: "failed", state: "failed", deps: ["unverified"] },
      { id: "waiting", state: "queued", deps: ["unverified"] },
      { id: "ready", state: "queued", deps: ["verified"] },
    ]);
    expect(jobs.find((job) => job.id === "unverified")?.status).toBe("blocked");
    expect(findBlocked(jobs)).toEqual([
      { id: "waiting", agent: "waiting", reason: "blocked", deps: ["unverified"] },
      { id: "ready", agent: "ready", reason: "idle", deps: ["verified"] },
    ]);
  });

  test("writeRadar/readRadar round-trips", () => {
    writeRadar(graph(), stateDir);
    expect(readRadar(stateDir).length).toBe(3);
  });

  test("readRadar throws on corrupt graph but returns empty when missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "herdr-jev-test-radar-corrupt-"));
    try {
      expect(readRadar(dir)).toEqual([]);
      writeFileSync(radarPath(dir), "{ not valid json", "utf8");
      expect(() => readRadar(dir)).toThrow(SyntaxError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formatRadar renders a summary and rows", () => {
    const text = formatRadar(graph());
    expect(text).toContain("Radar: 3 job(s)");
    expect(text).toContain("implementer");
  });

  test("makeRadarId is stable", () => {
    const a = makeRadarId({ tool: "bash", n: 1 });
    const b = makeRadarId({ n: 1, tool: "bash" });
    expect(a).toBe(b);
  });

  test("create temp dir helper works", () => {
    const dir = mkdtempSync(join(tmpdir(), "radar-"));
    mkdirSync(join(dir, "sub"));
    expect(dir).toBeTruthy();
  });
});
