import { harnessProbe, harnessProbeAsync, type HarnessProbe, type ProbeOptions } from "./process-scope.js";

export interface HarnessWorkerRun {
  id: string;
  kind?: string;
  client?: string;
  cwd?: string;
  createdAt?: string;
  stages?: Array<{ role?: string; state?: string; model?: string; pane?: string; agent?: string }>;
  [key: string]: unknown;
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

function runObject(value: unknown): HarnessWorkerRun | null {
  const run = value as HarnessWorkerRun | undefined;
  return run && typeof run === "object" && typeof run.id === "string" && RUN_ID.test(run.id) ? run : null;
}

export function createWorkerRun(request: {
  client: string; model: string; role: string; cwd: string; branch?: string | null; forkSha?: string | null;
  pane: string; handle: string; objectiveDigest: string;
}): HarnessWorkerRun | null {
  const probe = harnessProbe(["external-run", "--action", "worker-create", "--request-json", JSON.stringify(request)]);
  return probe.ok ? runObject(probe.value) : null;
}

export function settleWorkerRun(request: { id: string; state: "done" | "failed" | "closed"; head: string | null }): HarnessWorkerRun | null {
  const probe = harnessProbe(["external-run", "--action", "worker-settle", "--request-json", JSON.stringify(request)]);
  return probe.ok ? runObject(probe.value) : null;
}

type ListRunsRequest = { limit: number; kind: "worker" | "pipeline" | "all"; cwd?: string };

function listRunsArgs(request: ListRunsRequest): string[] {
  return ["external-run", "--action", "list", "--request-json", JSON.stringify(request)];
}

function runsFromProbe(probe: HarnessProbe<unknown>): HarnessWorkerRun[] | null {
  if (!probe.ok || !Array.isArray(probe.value)) return null;
  return (probe.value as unknown[]).flatMap((item) => {
    const run = runObject(item);
    return run ? [run] : [];
  });
}

export function listHarnessRuns(request: ListRunsRequest): HarnessWorkerRun[] | null {
  return runsFromProbe(harnessProbe(listRunsArgs(request)));
}

export async function listHarnessRunsAsync(request: ListRunsRequest, options: ProbeOptions = {}): Promise<HarnessWorkerRun[] | null> {
  return runsFromProbe(await harnessProbeAsync(listRunsArgs(request), options));
}
