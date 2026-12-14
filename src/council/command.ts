import { constants as osConstants } from "node:os";
import { availableDelegationClients, type CrossHarnessConfig } from "../delegation/cross-harness.js";
import { resolveDefaultBranch } from "../harness/review.js";
import { resolveStateDir } from "../herdr/state-dir.js";
import { decideAutoCouncil, forgetCouncilRun, parseCouncilCooldown, recordCouncilRun, type TriageFn } from "./auto.js";
import { formatCouncilSummary } from "./format.js";
import { resolveCouncilApiKey } from "./key.js";
import { MEMBER_NAMES } from "./members.js";
import { resolveRepoRoot } from "./review-dir.js";
import { CLIENT_ALIASES, MAX_MEMBER_TIMEOUT_MS, runCouncil } from "./run.js";
import type { SpawnFn } from "./spawn.js";
import { sanitizeFinding, synthesize } from "./synth.js";
import { pathText, safe } from "./text.js";
import type { CouncilSummary, JevLike } from "./synth-types.js";
import type { CouncilMemberName, CouncilMemberResult, CouncilRun } from "./types.js";

export const MIN_COUNCIL_TIMEOUT_MS = 1000;

export interface ConsultOptions {
  cwd: string;
  client: string;
  base?: string;
  question?: string;
  timeoutMs?: number;
  members?: CouncilMemberName[];
  exclude?: CouncilMemberName[];
  signal?: AbortSignal;
}

export interface ConsultDeps {
  spawn?: SpawnFn;
  jev?: JevLike;
  stateDir?: string;
  timeoutCommand?: string | null;
  crossHarness?: CrossHarnessConfig;
  resolveKey?: () => Promise<string | null>;
  triage?: TriageFn;
  now?: () => number;
}

export interface CouncilReport {
  run: CouncilRun;
  summary: CouncilSummary;
  notes: string[];
  text: string;
  skipped?: string;
}

const EMPTY_SUMMARY: CouncilSummary = { agreements: [], disagreements: [], unique: [], notes: [], messages: [], scoredBy: "none" };

const FIELD_CAP = 600;

export function sanitizeRun(run: CouncilRun): CouncilRun {
  const clean: CouncilRun = {
    ...run,
    members: run.members.map((member) => {
      const entry: CouncilMemberResult = { ...member, findings: member.findings.map(sanitizeFinding) };
      if (member.reason !== undefined) entry.reason = safe(member.reason, FIELD_CAP);
      if (member.note !== undefined) entry.note = safe(member.note, FIELD_CAP);
      return entry;
    }),
  };
  if (run.note !== undefined) clean.note = safe(run.note, FIELD_CAP);
  if (run.skippedPaths !== undefined) clean.skippedPaths = run.skippedPaths.map((path) => pathText(path, 500));
  return clean;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseCouncilMembers(list: string | undefined): CouncilMemberName[] | undefined {
  if (list === undefined) return undefined;
  const names: CouncilMemberName[] = [];
  for (const raw of list.split(",")) {
    const token = raw.trim().toLowerCase();
    if (!token) continue;
    const member = Object.hasOwn(CLIENT_ALIASES, token) ? CLIENT_ALIASES[token] : undefined;
    if (!member) throw new Error(`unknown council member "${token.slice(0, 40)}"; use ${MEMBER_NAMES.join(", ")}`);
    if (!names.includes(member)) names.push(member);
  }
  if (names.length === 0) throw new Error(`no council member named; use ${MEMBER_NAMES.join(", ")}`);
  return names;
}

export function parseCouncilTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(ms) || ms < MIN_COUNCIL_TIMEOUT_MS || ms > MAX_MEMBER_TIMEOUT_MS) {
    throw new Error(`invalid council timeout; use an integer between ${MIN_COUNCIL_TIMEOUT_MS} and ${MAX_MEMBER_TIMEOUT_MS} milliseconds`);
  }
  return ms;
}

export function reviewBaseFor(cwd: string, base: string | undefined): string | undefined {
  if (base !== undefined) return base;
  try {
    return resolveDefaultBranch(cwd) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function consultCouncil(options: ConsultOptions, deps: ConsultDeps = {}): Promise<CouncilReport> {
  const notes: string[] = [];
  let run: CouncilRun;
  try {
    const available = availableDelegationClients(options.client, deps.crossHarness);
    const allowed = new Set(available.map((client) => CLIENT_ALIASES[client.trim().toLowerCase()]).filter((member): member is CouncilMemberName => member !== undefined));
    if (available.length === 0) {
      notes.push(`no council member is available for client ${options.client}: cross-harness delegation is disabled or no peer is configured for it`);
    }
    for (const member of options.members ?? []) {
      if (!allowed.has(member)) notes.push(`requested member ${member} was dropped: client ${options.client} cannot use it under the cross-harness configuration`);
    }
    run = await runCouncil({
      cwd: options.cwd,
      base: options.base,
      members: options.members,
      timeoutMs: options.timeoutMs,
      question: options.question,
      availableClients: available,
      exclude: options.exclude,
      spawn: deps.spawn,
      signal: options.signal,
      stateDir: deps.stateDir,
      timeoutCommand: deps.timeoutCommand,
    });
  } catch (error) {
    run = { members: [], diffHash: "", ran: false, note: `council failed: ${message(error)}`.slice(0, 400) };
  }
  run = sanitizeRun(run);
  let summary: CouncilSummary;
  try {
    const findings = run.members.flatMap((member) => member.findings);
    const apiKey = findings.length > 0 && !deps.jev ? await (deps.resolveKey ?? resolveCouncilApiKey)() : undefined;
    summary = await synthesize(findings, { jev: deps.jev, apiKey, signal: options.signal });
  } catch (error) {
    summary = { ...EMPTY_SUMMARY, messages: [`synthesis failed: ${message(error)}`.slice(0, 300)] };
  }
  if (run.ran && run.diffHash) {
    try {
      const stateDir = deps.stateDir ?? resolveStateDir();
      const repoRoot = await resolveRepoRoot(options.cwd);
      if (options.signal?.aborted) forgetCouncilRun(stateDir, repoRoot, run.diffHash);
      else recordCouncilRun(stateDir, repoRoot, run.diffHash, (deps.now ?? Date.now)());
    } catch {
    }
  }
  let text = formatCouncilSummary(summary, run);
  if (notes.length > 0) text += `\n\nCouncil member selection\n${notes.map((note) => `- ${note}`).join("\n")}`;
  return { run, summary, notes, text };
}

export interface CouncilCommandOptions {
  members?: string;
  base?: string;
  question?: string;
  timeout?: string;
  wait?: string;
  json?: boolean;
  auto?: boolean;
  task?: string;
  cooldown?: string;
}

export interface CouncilCommandResult {
  output: string;
  exitCode: 0 | 2;
}

export async function runCouncilCommand(options: CouncilCommandOptions, context: { cwd: string; client: string }, deps: ConsultDeps = {}, signal?: AbortSignal): Promise<CouncilCommandResult> {
  let members: CouncilMemberName[] | undefined;
  let timeoutMs: number | undefined;
  let cooldownMs: number | undefined;
  try {
    members = parseCouncilMembers(options.members);
    timeoutMs = parseCouncilTimeout(options.timeout);
    cooldownMs = parseCouncilCooldown(options.cooldown);
  } catch (error) {
    const reason = message(error);
    return { output: options.json ? JSON.stringify({ error: reason }) : `Council not run: ${reason}`, exitCode: 2 };
  }
  if (options.auto) {
    const gate = await decideAutoCouncil({ task: options.task, cwd: context.cwd, base: options.base, cooldownMs }, { triage: deps.triage, stateDir: deps.stateDir, now: deps.now });
    if (!gate.run) return { output: options.json ? JSON.stringify({ skipped: gate.note }) : gate.note, exitCode: 2 };
  }
  const report = await consultCouncil({ cwd: context.cwd, client: context.client, base: options.base, question: options.question, timeoutMs, members, signal }, deps);
  const output = options.json ? JSON.stringify({ run: report.run, summary: report.summary, notes: report.notes }, null, 2) : report.text;
  return { output, exitCode: report.run.ran ? 0 : 2 };
}

export const DEFAULT_COUNCIL_WAIT_MS = 60_000;
export const MAX_COUNCIL_WAIT_MS = 30 * 60 * 1000;
export const COUNCIL_CANCELLED_BY_REVIEW = "cancelled (review finished first)";

export function parseCouncilWait(value: string | undefined): number {
  if (value === undefined) return DEFAULT_COUNCIL_WAIT_MS;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isSafeInteger(ms) || ms > MAX_COUNCIL_WAIT_MS) {
    throw new Error(`invalid council wait; use an integer between 0 and ${MAX_COUNCIL_WAIT_MS} milliseconds`);
  }
  return ms;
}

export interface CouncilAlongside {
  promise: Promise<CouncilReport>;
  abort(): void;
  settle(): Promise<CouncilReport>;
}

function notRun(reason: string): CouncilReport {
  const run: CouncilRun = { members: [], diffHash: "", ran: false, note: reason.slice(0, 400) };
  return { run, summary: EMPTY_SUMMARY, notes: [], text: formatCouncilSummary(EMPTY_SUMMARY, run) };
}

function alongsideOf(controller: AbortController, promise: Promise<CouncilReport>, waitMs: number): CouncilAlongside {
  const abort = () => controller.abort();
  const settle = async (): Promise<CouncilReport> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), waitMs);
    });
    try {
      const outcome = await Promise.race([promise, expired]);
      if (outcome === "expired") {
        abort();
        return notRun(COUNCIL_CANCELLED_BY_REVIEW);
      }
      return outcome;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return { promise, abort, settle };
}

export function startCouncilAlongside(options: CouncilCommandOptions, context: { cwd: string; client: string }, deps: ConsultDeps = {}): CouncilAlongside {
  const controller = new AbortController();
  let promise: Promise<CouncilReport>;
  let waitMs = DEFAULT_COUNCIL_WAIT_MS;
  try {
    const members = parseCouncilMembers(options.members);
    const timeoutMs = parseCouncilTimeout(options.timeout);
    waitMs = parseCouncilWait(options.wait);
    promise = consultCouncil({ cwd: context.cwd, client: context.client, base: reviewBaseFor(context.cwd, options.base), question: options.question, timeoutMs, members, signal: controller.signal }, deps).catch((error) => notRun(`council failed: ${message(error)}`));
  } catch (error) {
    promise = Promise.resolve(notRun(`council not run: ${message(error)}`));
  }
  return alongsideOf(controller, promise, waitMs);
}

function skippedReport(note: string): CouncilReport {
  const report = notRun(note);
  report.skipped = note;
  return report;
}

export function startAutoCouncilAlongside(options: CouncilCommandOptions, context: { cwd: string; client: string }, deps: ConsultDeps = {}): CouncilAlongside {
  const controller = new AbortController();
  let promise: Promise<CouncilReport>;
  let waitMs = DEFAULT_COUNCIL_WAIT_MS;
  try {
    const members = parseCouncilMembers(options.members);
    const timeoutMs = parseCouncilTimeout(options.timeout);
    const cooldownMs = parseCouncilCooldown(options.cooldown);
    waitMs = parseCouncilWait(options.wait);
    const base = reviewBaseFor(context.cwd, options.base);
    promise = (async () => {
      const gate = await decideAutoCouncil({ task: options.task, cwd: context.cwd, base, cooldownMs }, { triage: deps.triage, stateDir: deps.stateDir, now: deps.now });
      if (!gate.run) return skippedReport(gate.note);
      if (controller.signal.aborted) return notRun("cancelled");
      return consultCouncil({ cwd: context.cwd, client: context.client, base, question: options.question, timeoutMs, members, signal: controller.signal }, deps);
    })().catch((error) => notRun(`council failed: ${message(error)}`));
  } catch (error) {
    promise = Promise.resolve(notRun(`council not run: ${message(error)}`));
  }
  return alongsideOf(controller, promise, waitMs);
}

export interface ShutdownTracker {
  code(): number | undefined;
  release(): void;
}

const TRACKED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function trackShutdownSignals(): ShutdownTracker {
  let received: number | undefined;
  const handlers = TRACKED_SIGNALS.map((signal) => {
    const handler = () => {
      received ??= 128 + (osConstants.signals[signal] ?? 0);
      if (process.listenerCount(signal) <= 1) {
        process.off(signal, handler);
        process.kill(process.pid, signal);
      }
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  return {
    code: () => received,
    release: () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    },
  };
}

export type ReviewCouncilMode = "off" | "always" | "auto";

export function parseReviewCouncilMode(value: string | boolean | undefined, members: string | undefined): ReviewCouncilMode {
  if (value === undefined) return members !== undefined ? "always" : "off";
  if (value === true) return "always";
  if (value === "auto") return "auto";
  throw new Error(`invalid --council value "${String(value).slice(0, 40)}"; use --council or --council auto`);
}

export type PipelineCouncilMode = "off" | "auto";

export function parsePipelineCouncilMode(value: string | undefined): PipelineCouncilMode {
  if (value === undefined || value === "off") return "off";
  if (value === "auto") return "auto";
  throw new Error(`invalid --council value "${String(value).slice(0, 40)}"; use off or auto`);
}

export const REVIEW_COUNCIL_HEADING = "Council (consultative only: it does not change the review status or the exit code)";

export function appendCouncilText(reviewText: string, council: CouncilReport): string {
  if (council.skipped !== undefined) return `${reviewText}\n\n${council.skipped}`;
  return `${reviewText}\n\n----\n${REVIEW_COUNCIL_HEADING}\n----\n${council.text}`;
}

export function withCouncilJson<T extends object>(report: T, council: CouncilReport): T & { council: { ran: boolean; run: CouncilRun; summary: CouncilSummary; notes: string[] } } | T & { councilNote: string } {
  if (council.skipped !== undefined) return { ...report, councilNote: council.skipped };
  return { ...report, council: { ran: council.run.ran, run: council.run, summary: council.summary, notes: council.notes } };
}

export function renderReview<T extends object>(report: T, reviewText: string, council: CouncilReport | undefined, json: boolean | undefined): string {
  if (json) return JSON.stringify(council ? withCouncilJson(report, council) : report, null, 2);
  return council ? appendCouncilText(reviewText, council) : reviewText;
}

export function exitAfterFlush(code: number): void {
  const force = setTimeout(() => process.exit(code), 2000);
  force.unref?.();
  process.stdout.write("", () => process.exit(code));
}
