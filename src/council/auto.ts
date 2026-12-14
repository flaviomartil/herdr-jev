import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateDir } from "../herdr/state-dir.js";
import { triageTaskWithJev } from "../triage/client.js";
import { buildReviewPatch } from "./review-dir.js";
import { alive } from "./scope.js";

export const DEFAULT_COUNCIL_COOLDOWN_MS = 10 * 60 * 1000;
export const MAX_COUNCIL_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const AUTO_COMPLEXITIES: readonly string[] = ["moderate", "architectural"];
const TASK_CAP = 4000;
const AUTO_DIR = "council-auto";
const RUN_ID = /^[a-f0-9-]{36}$/;

export type TriageFn = (task: string) => Promise<{ complexity: string; rawAnswers?: Record<string, unknown> }>;

export interface AutoGateInput {
  task?: string;
  cwd: string;
  base?: string;
  cooldownMs?: number;
}

export interface AutoGateDeps {
  triage?: TriageFn;
  stateDir?: string;
  now?: () => number;
}

export type AutoGate = { run: true; diffHash: string } | { run: false; note: string };

export interface LastCouncilRun {
  diffHash: string;
  at: number;
}

export function parseCouncilCooldown(value: string | undefined): number {
  if (value === undefined) return DEFAULT_COUNCIL_COOLDOWN_MS;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(ms) || ms > MAX_COUNCIL_COOLDOWN_MS) {
    throw new Error(`invalid council cooldown; use an integer between 0 and ${MAX_COUNCIL_COOLDOWN_MS} milliseconds`);
  }
  return ms;
}

function statePath(stateDir: string, repoRoot: string): string {
  return join(stateDir, AUTO_DIR, `${createHash("sha256").update(repoRoot).digest("hex")}.json`);
}

interface StoredCouncilRun extends LastCouncilRun {
  pending?: boolean;
  pid?: number;
  previous?: LastCouncilRun;
}

function readStoredCouncilRun(stateDir: string, repoRoot: string): StoredCouncilRun | undefined {
  try {
    const raw = JSON.parse(readFileSync(statePath(stateDir, repoRoot), "utf8")) as { diffHash?: unknown; at?: unknown; pending?: unknown; pid?: unknown; previous?: { diffHash?: unknown; at?: unknown } } | undefined;
    if (typeof raw?.diffHash !== "string" || typeof raw?.at !== "number" || !Number.isFinite(raw.at)) return undefined;
    const stored: StoredCouncilRun = { diffHash: raw.diffHash, at: raw.at };
    if (raw.pending === true) stored.pending = true;
    if (typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0) stored.pid = raw.pid;
    const previous = raw.previous;
    if (typeof previous?.diffHash === "string" && typeof previous?.at === "number" && Number.isFinite(previous.at)) stored.previous = { diffHash: previous.diffHash, at: previous.at };
    return stored;
  } catch {
  }
  return undefined;
}

export function readLastCouncilRun(stateDir: string, repoRoot: string): LastCouncilRun | undefined {
  const stored = readStoredCouncilRun(stateDir, repoRoot);
  if (!stored) return undefined;
  if (stored.pending && (stored.pid === undefined || !alive(stored.pid))) {
    return stored.previous ? { diffHash: stored.previous.diffHash, at: stored.previous.at } : undefined;
  }
  return { diffHash: stored.diffHash, at: stored.at };
}

function writeRecord(path: string, record: object): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
  renameSync(temporary, path);
}

export function recordCouncilRun(stateDir: string, repoRoot: string, diffHash: string, at: number, options: { pending?: boolean } = {}): void {
  try {
    const dir = join(stateDir, AUTO_DIR);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const path = statePath(stateDir, repoRoot);
    const current = readStoredCouncilRun(stateDir, repoRoot);
    const previous = current?.pending ? current.previous : current ? { diffHash: current.diffHash, at: current.at } : undefined;
    const record: StoredCouncilRun = { diffHash, at };
    if (options.pending) {
      record.pending = true;
      record.pid = process.pid;
    }
    if (previous) record.previous = { diffHash: previous.diffHash, at: previous.at };
    writeRecord(path, record);
  } catch {
  }
}

export function forgetCouncilRun(stateDir: string, repoRoot: string, diffHash: string, at: number): void {
  try {
    const path = statePath(stateDir, repoRoot);
    const stored = readStoredCouncilRun(stateDir, repoRoot);
    if (stored?.pending === true && stored.diffHash === diffHash && stored.at === at) {
      const previous = stored.previous;
      if (previous) writeRecord(path, { diffHash: previous.diffHash, at: previous.at });
      else rmSync(path, { force: true });
    }
  } catch {
  }
}

export function readRunObjective(id: string | undefined, stateDir: string = resolveStateDir()): string | undefined {
  if (!id || !RUN_ID.test(id)) return undefined;
  try {
    const path = join(stateDir, id, "objective.md");
    if (!existsSync(path)) return undefined;
    const text = readFileSync(path, "utf8").trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

function seconds(ms: number): string {
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

export async function decideAutoCouncil(input: AutoGateInput, deps: AutoGateDeps = {}): Promise<AutoGate> {
  const task = input.task?.trim().slice(0, TASK_CAP) ?? "";
  if (task === "") return { run: false, note: "council skipped: no task summary" };

  let complexity: string;
  try {
    const decision = await (deps.triage ?? triageTaskWithJev)(task);
    if (decision.rawAnswers?.fallback === true) return { run: false, note: "council skipped: triage unavailable" };
    complexity = String(decision.complexity);
  } catch {
    return { run: false, note: "council skipped: triage unavailable" };
  }
  if (!AUTO_COMPLEXITIES.includes(complexity)) return { run: false, note: `council skipped: triage ${complexity.slice(0, 40)}` };

  let repoRoot: string;
  let hash: string;
  try {
    const patch = await buildReviewPatch(input.cwd, input.base);
    if (patch.patch.trim() === "") return { run: false, note: "council skipped: no diff" };
    repoRoot = patch.repoRoot;
    hash = patch.hash;
  } catch {
    return { run: false, note: "council skipped: cannot read the diff" };
  }

  let stateDir: string;
  try {
    stateDir = deps.stateDir ?? resolveStateDir();
  } catch {
    return { run: true, diffHash: hash };
  }
  const last = readLastCouncilRun(stateDir, repoRoot);
  if (last) {
    if (last.diffHash === hash) return { run: false, note: "council skipped: same diff as the last council run" };
    const cooldownMs = input.cooldownMs ?? DEFAULT_COUNCIL_COOLDOWN_MS;
    const age = (deps.now ?? Date.now)() - last.at;
    if (cooldownMs > 0 && age >= 0 && age < cooldownMs) {
      return { run: false, note: `council skipped: cooldown, last council run ${seconds(age)} ago (window ${seconds(cooldownMs)})` };
    }
  }
  return { run: true, diffHash: hash };
}
