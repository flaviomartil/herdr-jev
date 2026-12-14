import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { resolveStateDir } from "../herdr/state-dir.js";

/**
 * Radar dependencies = terminal translation of cc-haha's Agent Teams swimlanes:
 * subagents as a graph with explicit dependency edges. Detects cycles, idle
 * agents and topological order for scheduling. Pure stdlib.
 */

export type RadarStatus = "queued" | "running" | "blocked" | "done" | "failed";

export interface RadarJob {
  id: string;
  agent: string;
  task: string;
  status: RadarStatus;
  deps: string[];
  model?: string;
}

function radarDir(stateDir?: string): string {
  const dir = join(stateDir ?? resolveStateDir(), "radar");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function radarPath(stateDir?: string): string {
  return join(radarDir(stateDir), "graph.json");
}

export function writeRadar(graph: RadarJob[], stateDir?: string): string {
  const file = radarPath(stateDir);
  writeFileSync(file, JSON.stringify(graph, null, 2), { mode: 0o600 });
  return file;
}

export function readRadar(stateDir?: string): RadarJob[] {
  try {
    return JSON.parse(readFileSync(radarPath(stateDir), "utf8")) as RadarJob[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Builds an id->job index and validates that every dep references a real job. */
export function validateRadar(graph: RadarJob[]): string[] {
  const ids = new Set(graph.map((j) => j.id));
  const problems: string[] = [];
  for (const job of graph) {
    for (const dep of job.deps) {
      if (!ids.has(dep)) problems.push(`${job.id} depends on unknown job "${dep}"`);
    }
  }
  return problems;
}

/** Kahn's algorithm; throws a cycle report if a cycle exists. */
export function topoSort(graph: RadarJob[]): string[] {
  const indeg = new Map(graph.map((j) => [j.id, 0]));
  const adj = new Map<string, string[]>();
  for (const j of graph) adj.set(j.id, []);
  for (const j of graph) {
    for (const dep of j.deps) {
      if (indeg.has(dep)) {
        adj.get(dep)!.push(j.id);
        indeg.set(j.id, indeg.get(j.id)! + 1);
      }
    }
  }
  const ready = [...indeg.entries()]
    .filter(([, v]) => v === 0)
    .map(([k]) => k)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const order: string[] = [];
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const next of adj.get(id) ?? []) {
      const d = indeg.get(next)! - 1;
      indeg.set(next, d);
      if (d === 0) ready.push(next);
    }
  }
  if (order.length !== graph.length) {
    const remaining = graph.map((j) => j.id).filter((id) => !order.includes(id)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    throw new Error(`radar cycle: ${remaining.join(", ")}`);
  }
  return order;
}

export interface RadarFinding {
  id: string;
  agent: string;
  reason: "blocked" | "idle" | "done" | "failed";
  deps: string[];
}

/** Jobs waiting on something that is not done/failed (can still start) or is stuck. */
export function findBlocked(graph: RadarJob[], statusOf: (id: string) => RadarStatus = (id) => {
  const g = graph.find((j) => j.id === id);
  return g?.status ?? "queued";
}): RadarFinding[] {
  const findings: RadarFinding[] = [];
  for (const job of graph) {
    if (job.status === "done" || job.status === "failed" || job.deps.length === 0) continue;
    const stuck = job.deps.filter((dep) => {
      const st = statusOf(dep);
      return st !== "done";
    });
    if (stuck.length > 0) findings.push({ id: job.id, agent: job.agent, reason: "blocked", deps: stuck });
    else findings.push({ id: job.id, agent: job.agent, reason: "idle", deps: job.deps });
  }
  return findings;
}

export function findGraphCycle(graph: RadarJob[]): string[] | null {
  const adj = new Map<string, string[]>();
  for (const j of graph) adj.set(j.id, [...j.deps].filter((d) => graph.some((o) => o.id === d)));
  const color = new Map<string, number>(); // 0=white,1=gray,2=black
  const stack: string[] = [];
  let cycle: string[] | null = null;
  const dfs = (id: string): boolean => {
    color.set(id, 1);
    stack.push(id);
    for (const next of adj.get(id) ?? []) {
      if (color.get(next) === 1) {
        const idx = stack.indexOf(next);
        cycle = stack.slice(idx).concat(next);
        return true;
      }
      if (!color.get(next) && dfs(next)) return true;
    }
    stack.pop();
    color.set(id, 2);
    return false;
  };
  for (const j of graph) {
    if (!color.get(j.id) && dfs(j.id)) return cycle;
  }
  return null;
}

export function makeRadarId(parts: Record<string, string | number>): string {
  const payload = Object.entries(parts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("|");
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

export function radarJobs(stages: { id: string; state: string; deps?: string[]; title?: string }[]): RadarJob[] {
  return stages.map(({ id, state, deps, title }) => ({
    id, agent: title || id, task: id, deps: Array.isArray(deps) ? deps.filter(d => typeof d === "string") : [],
    status: ["verified", "done"].includes(state) ? "done"
      : ["working", "running"].includes(state) ? "running"
      : state === "failed" ? "failed" : state === "queued" ? "queued" : "blocked",
  }));
}

export function formatRadar(graph: RadarJob[]): string {
  if (!graph.length) return "Empty radar.";
  const header = `Radar: ${graph.length} job(s)`;
  const byStatus: Record<RadarStatus, number> = { queued: 0, running: 0, blocked: 0, done: 0, failed: 0 };
  for (const j of graph) byStatus[j.status] += 1;
  const summary = Object.entries(byStatus)
    .map(([k, v]) => `${k}: ${v}`)
    .join(" · ");
  const rows = graph.map(
    (j) => `${j.id}  [${j.status.padEnd(7)}]  ${j.agent.padEnd(12)}  deps:[${j.deps.join(",") || "-"}]  ${j.task.slice(0, 48)}`,
  );
  return [header, `  ${summary}`, "", ...rows].join("\n");
}
