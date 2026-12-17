import { realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { HarnessWorkerRun, ListRunsRequest, WorkerCreateRequest, WorkerSettleRequest } from "../types.js";
import { expire, identifier, type LocalRun } from "./runs.js";
import { canonicalJson, localRunIds, nextCreatedAt, readRecord, runPath, sha256, withLock, writeRecord } from "./store.js";

type WorkerState = "working" | "done" | "failed" | "closed";

export type LocalWorkerRun = {
  id: string;
  kind: "worker";
  backend: "local";
  client: string;
  cwd: string;
  createdAt: string;
  objectiveDigest: string;
  requestDigest: string;
  branch: string | null;
  forkSha: string | null;
  head: string | null;
  stages: [{ id: "worker"; role: string; state: WorkerState; model: string; pane: string; agent: string; startedAt: string; endedAt?: string }];
};

type StoredRun = LocalRun | LocalWorkerRun;

const SETTLE_STATES: readonly string[] = ["done", "failed", "closed"];
const KINDS: readonly string[] = ["worker", "pipeline", "all"];
const CLIENT = /^[a-z][a-z0-9_-]{0,31}$/;
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9/._:@+-]{0,159}$/;
const REFERENCE = /^[a-zA-Z0-9][a-zA-Z0-9._/@+-]{0,199}$/;
const COMMIT = /^[a-fA-F0-9]{7,64}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 500;

function reference(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !REFERENCE.test(value)) throw new Error("invalid_worker_request");
  return value;
}

function commit(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !COMMIT.test(value)) throw new Error("invalid_worker_request");
  return value.toLowerCase();
}

function directory(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) throw new Error("invalid_worker_request");
  try {
    const path = realpathSync(resolve(value));
    if (!statSync(path).isDirectory()) throw new Error("invalid_worker_request");
    return path;
  } catch {
    throw new Error("invalid_worker_request");
  }
}

function field(value: unknown): string {
  try { return identifier(value); } catch { throw new Error("invalid_worker_request"); }
}

function readStored(id: string): StoredRun | null {
  try { return readRecord<StoredRun>(runPath(id)); } catch { return null; }
}

function asWorker(run: StoredRun | null): LocalWorkerRun {
  if (!run) throw new Error("external_run_missing");
  if (run.kind !== "worker") throw new Error("external_run_not_worker");
  return run;
}

function canonical<T>(run: T): T {
  return JSON.parse(canonicalJson(run)) as T;
}

export function workerStatus(id: string): LocalWorkerRun | null {
  const run = readStored(id);
  return run?.kind === "worker" ? run : null;
}

export function workerProjection(run: LocalWorkerRun) {
  const stage = run.stages[0];
  return {
    dagr: 1,
    run: { id: run.id, title: "Herdr-Jev worker", started_at: run.createdAt },
    generated_at: new Date().toISOString(),
    tasks: [{ id: stage.id, title: stage.role, kind: "worker", state: stage.state === "working" ? "working" : stage.state === "failed" ? "failed" : "done", deps: [] }],
  };
}

export function createWorker(input: WorkerCreateRequest): LocalWorkerRun {
  const request = input as unknown as Record<string, unknown>;
  if (!request || typeof request !== "object" || typeof request.client !== "string" || !CLIENT.test(request.client)) throw new Error("invalid_worker_request");
  if (typeof request.objectiveDigest !== "string" || !DIGEST.test(request.objectiveDigest)) throw new Error("invalid_objective_digest");
  if (typeof request.model !== "string" || !MODEL.test(request.model)) throw new Error("invalid_worker_request");
  const fields = {
    client: request.client,
    cwd: directory(request.cwd),
    role: field(request.role),
    model: request.model,
    pane: field(request.pane),
    handle: field(request.handle),
    branch: reference(request.branch),
    forkSha: commit(request.forkSha),
    objectiveDigest: request.objectiveDigest,
  };
  const requestDigest = sha256(canonicalJson(fields));
  return withLock("workers", () => {
    for (const id of localRunIds()) {
      const existing = readStored(id);
      if (existing?.kind === "worker" && existing.requestDigest === requestDigest && existing.stages[0].state === "working") return canonical(existing);
    }
    const run: LocalWorkerRun = {
      id: randomUUID(), kind: "worker", backend: "local", client: fields.client, cwd: fields.cwd, createdAt: nextCreatedAt(),
      objectiveDigest: fields.objectiveDigest, requestDigest, branch: fields.branch, forkSha: fields.forkSha, head: null,
      stages: [{ id: "worker", role: fields.role, state: "working", model: fields.model, pane: fields.pane, agent: fields.handle, startedAt: new Date().toISOString() }],
    };
    writeRecord(runPath(run.id), run);
    return canonical(run);
  });
}

export function settleWorker(input: WorkerSettleRequest): LocalWorkerRun & { settled?: "already" } {
  const request = input as unknown as Record<string, unknown>;
  if (!request || typeof request !== "object") throw new Error("invalid_worker_request");
  const id = field(request.id);
  if (typeof request.state !== "string" || !SETTLE_STATES.includes(request.state)) throw new Error("invalid_worker_state");
  const head = commit(request.head);
  return withLock(`run-${id}`, () => {
    const run = asWorker(readStored(id));
    const stage = run.stages[0];
    if (stage.state !== "working") return stage.state === request.state && run.head === head ? canonical(run) : { ...canonical(run), settled: "already" as const };
    stage.state = request.state as WorkerState;
    stage.endedAt = new Date().toISOString();
    run.head = head;
    writeRecord(runPath(id), run);
    return canonical(run);
  });
}

function publicPipeline(run: LocalRun): HarnessWorkerRun {
  return {
    ...run,
    stages: run.stages.map(({ token: _token, deadline: _deadline, history: _history, receiptDigest: _receipt, promptPending: _pending, promptAcknowledged: _acknowledged, ...stage }) => stage),
  };
}

export function listRuns(input: ListRunsRequest): HarnessWorkerRun[] {
  const request = input as unknown as Record<string, unknown>;
  if (!request || typeof request !== "object") throw new Error("invalid_list_request");
  const limit = request.limit === undefined ? DEFAULT_LIMIT : request.limit;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error("invalid_list_limit");
  const kind = request.kind === undefined ? "all" : request.kind;
  if (typeof kind !== "string" || !KINDS.includes(kind)) throw new Error("invalid_list_kind");
  let cwd: string | undefined;
  if (request.cwd !== undefined && request.cwd !== null) {
    if (typeof request.cwd !== "string" || !request.cwd || request.cwd.includes("\0")) throw new Error("invalid_list_cwd");
    try { cwd = realpathSync(resolve(request.cwd)); } catch { cwd = resolve(request.cwd); }
  }
  const runs: HarnessWorkerRun[] = [];
  for (const id of localRunIds()) {
    const run = readStored(id);
    if (!run || run.id !== id || !Array.isArray(run.stages)) continue;
    if (kind !== "all" && run.kind !== kind) continue;
    if (cwd !== undefined && run.cwd !== cwd) continue;
    if (run.kind === "pipeline") {
      expire(run);
      runs.push(publicPipeline(run));
    } else {
      runs.push(run);
    }
  }
  runs.sort((left, right) => {
    const a = String(left.createdAt ?? "");
    const b = String(right.createdAt ?? "");
    return a === b ? (left.id < right.id ? 1 : -1) : a < b ? 1 : -1;
  });
  return runs.slice(0, limit);
}
