import { readFileSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { resolveStateDir } from "../../../herdr/state-dir.js";
import { UNSUPPORTED_ERROR } from "../../binary.js";
import type { HarnessProbe, ProbeOptions } from "../../process-scope.js";
import type { ReviewIdentity, ReviewRunRequest } from "../types.js";
import { runGroupedCommand } from "./process.js";
import { canonicalJson, readRecord, reviewDirectory, reviewKey, sha256, withLock, writeRecord } from "./store.js";

export type ReviewStatusName = "pending_verification" | "pending_review" | "changes_required" | "ready";
type Verdict = "APPROVE" | "CHANGES_REQUIRED" | "pending";
type Reason = "timeout" | "no_verdict" | "exit_nonzero" | "evidence_invalid" | "evidence_unreadable";

interface ScopeRow {
  name: string;
  verdict: Verdict;
  digest: string | null;
  reason: Reason | null;
}

interface ReviewState {
  key: string;
  revision: number;
  status: ReviewStatusName;
  verification_digest: string | null;
  review_digest: string | null;
  scopes: ScopeRow[];
}

interface Evidence {
  kind: "verify" | "judge";
  snapshot: string;
  reviewKey: string;
  revision: number;
  verificationDigest?: string;
  scope?: string;
  scopes?: string[];
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  commandDigest: string;
  output: string;
}

const DEFAULT_SCOPE = "default";
const DEFAULT_TIMEOUT_MS = 600_000;
const MAX_TIMEOUT_MS = 1_800_000;
const MAX_SCOPES = 32;
const MAX_OUTPUT_BYTES = 200 * 1024;
const MAX_COMMAND_FILE_BYTES = 65_536;
const SCOPE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|npm_[A-Za-z0-9]{36})\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}|(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*\S+/gi;
const VERDICT_PREFIX = "REVIEW_GATE_VERDICT:";

const ok = <T>(value: T): HarnessProbe<T> => ({ ok: true, value });
const failure = (error: unknown): HarnessProbe<never> => {
  const code = error instanceof Error && /^[a-z][a-z0-9_]*$/.test(error.message) ? error.message : "harness_command_failed";
  return { ok: false, error: code, unsupported: UNSUPPORTED_ERROR.test(code) };
};

function parseScope(value: string | undefined): string {
  const name = value ?? DEFAULT_SCOPE;
  if (!SCOPE_NAME.test(name)) throw new Error("invalid_review_scope");
  return name;
}

function parseScopes(value: readonly string[] | undefined): string[] {
  if (value === undefined) return [DEFAULT_SCOPE];
  const names = value.map((name) => name.trim());
  if (!names.length || names.length > MAX_SCOPES || names.some((name) => !SCOPE_NAME.test(name)) || new Set(names).size !== names.length) throw new Error("invalid_review_scopes");
  return names;
}

function parseTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) throw new Error("invalid_review_timeout");
  return value;
}

function readCommand(path: string): string[] {
  let parsed: unknown;
  try {
    if (statSync(path).size > MAX_COMMAND_FILE_BYTES) throw new Error("invalid_review_command");
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch { throw new Error("invalid_review_command"); }
  if (!Array.isArray(parsed) || !parsed.length || parsed.some((part) => typeof part !== "string" || !part)) throw new Error("invalid_review_command");
  return parsed as string[];
}

export function repositorySnapshot(cwd: string): string {
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-C", cwd, "-c", "diff.external=", ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (result.status !== 0) throw new Error("review_git_snapshot_failed");
    return result.stdout;
  };
  const head = git(["rev-parse", "HEAD"]);
  const diff = git(["diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD"]);
  const root = resolve(cwd);
  const state = resolveStateDir();
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean)
    .filter((path) => !resolve(root, path).startsWith(`${state}/`));
  const hashes = untracked.map((path) => git(["hash-object", "--", path]));
  return sha256(canonicalJson([head, diff, untracked, hashes]));
}

function statePath(identity: ReviewIdentity): string {
  return join(reviewDirectory(identity), "state.json");
}

function evidencePath(identity: ReviewIdentity, digest: string): string {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("review_evidence_invalid");
  return join(reviewDirectory(identity), "evidence", `${digest}.json`);
}

function loadEvidence(identity: ReviewIdentity, digest: string | null): Evidence | null {
  if (!digest) return null;
  try {
    const evidence = readRecord<Evidence>(evidencePath(identity, digest));
    return evidence && sha256(canonicalJson(evidence)) === digest ? evidence : null;
  } catch {
    return null;
  }
}

function storeEvidence(identity: ReviewIdentity, evidence: Evidence): string {
  const digest = sha256(canonicalJson(evidence));
  writeRecord(evidencePath(identity, digest), evidence);
  return digest;
}

function readState(identity: ReviewIdentity): ReviewState | null {
  return readRecord<ReviewState>(statePath(identity));
}

function writeState(identity: ReviewIdentity, state: ReviewState): ReviewState {
  writeRecord(statePath(identity), state);
  return state;
}

function lockName(identity: ReviewIdentity): string {
  return `review-${reviewKey(identity)}`;
}

function resetState(identity: ReviewIdentity, previous: ReviewState | null): ReviewState {
  return writeState(identity, { key: reviewKey(identity), revision: (previous?.revision ?? 0) + 1, status: "pending_verification",
    verification_digest: null, review_digest: null, scopes: [] });
}

function aggregate(scopes: ScopeRow[]): ReviewStatusName {
  if (scopes.some((scope) => scope.verdict === "CHANGES_REQUIRED")) return "changes_required";
  return scopes.length && scopes.every((scope) => scope.verdict === "APPROVE") ? "ready" : "pending_review";
}

function evaluate(identity: ReviewIdentity, state: ReviewState | null): ReviewState | null {
  if (!state || !["ready", "pending_review"].includes(state.status)) return state;
  let snapshot: string;
  try { snapshot = repositorySnapshot(identity.cwd); } catch { return resetState(identity, state); }
  const verified = loadEvidence(identity, state.verification_digest);
  const scopeNames = state.scopes.map((scope) => scope.name);
  const valid = verified !== null && verified.kind === "verify" && verified.passed && verified.snapshot === snapshot
    && verified.revision === state.revision && canonicalJson(verified.scopes ?? null) === canonicalJson(scopeNames);
  if (!valid) return resetState(identity, state);
  let changed = false;
  const scopes = state.scopes.map((scope): ScopeRow => {
    if (scope.verdict !== "APPROVE") return scope;
    const evidence = loadEvidence(identity, scope.digest);
    const sound = evidence !== null && evidence.kind === "judge" && evidence.passed && evidence.snapshot === snapshot && evidence.scope === scope.name
      && evidence.verificationDigest === state.verification_digest && evidence.revision === state.revision;
    if (sound) return scope;
    changed = true;
    return { ...scope, verdict: "pending", reason: evidence ? "evidence_invalid" : "evidence_unreadable" };
  });
  if (state.status === "ready" && !scopes.some((scope) => scope.digest === state.review_digest)) return resetState(identity, state);
  if (!changed) return state;
  const approved = scopes.filter((scope) => scope.verdict === "APPROVE");
  return writeState(identity, { ...state, scopes, status: aggregate(scopes), review_digest: approved.at(-1)?.digest ?? null });
}

function currentState(identity: ReviewIdentity): ReviewState | null {
  return withLock(lockName(identity), () => evaluate(identity, readState(identity)));
}

export function currentReviewStatus(identity: ReviewIdentity): { key: string; revision: number; status: ReviewStatusName; verification_digest: string | null; review_digest: string | null } | null {
  const state = currentState(identity);
  return state && { key: state.key, revision: state.revision, status: state.status, verification_digest: state.verification_digest, review_digest: state.review_digest };
}

function statusView(state: ReviewState) {
  return { key: state.key, revision: state.revision, status: state.status, verification_digest: state.verification_digest, review_digest: state.review_digest };
}

function redact(text: string, cwd: string): string {
  const stripped = text.split(`${resolve(cwd)}/`).join("").replace(SECRET, "<REDACTED>");
  const bytes = Buffer.from(stripped, "utf8");
  if (bytes.byteLength <= MAX_OUTPUT_BYTES) return stripped;
  const marker = "\n[... output truncated ...]\n";
  const room = MAX_OUTPUT_BYTES - Buffer.byteLength(marker);
  const head = Math.floor(room * 0.2);
  return bytes.subarray(0, head).toString("utf8").replace(/�+$/, "") + marker + bytes.subarray(bytes.byteLength - (room - head)).toString("utf8").replace(/^�+/, "");
}

function verdictLine(output: string): string | undefined {
  const lines = output.trim().split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    const inner = trimmed.startsWith("**") && trimmed.endsWith("**") && trimmed.length > 4 ? trimmed.slice(2, -2).trim()
      : trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length > 2 ? trimmed.slice(1, -1).trim() : trimmed;
    return inner.startsWith(VERDICT_PREFIX) ? inner : trimmed;
  }).filter((line) => line.length > 0 && line !== "```");
  return lines.at(-1);
}

async function execute(kind: "verify" | "judge", request: ReviewRunRequest, options: ProbeOptions) {
  const identity: ReviewIdentity = { client: request.client, session: request.session, cwd: resolve(request.cwd) };
  if (!identity.session.trim()) throw new Error("review_session_required");
  realpathSync(identity.cwd);
  const command = readCommand(request.commandJson);
  const scopes = kind === "verify" ? parseScopes(request.scopes) : [];
  const scope = kind === "judge" ? parseScope(request.scope) : DEFAULT_SCOPE;
  if ((kind === "verify" && request.scope !== undefined) || (kind === "judge" && request.scopes !== undefined)) throw new Error("invalid_review_option");
  const timeoutMs = parseTimeout(request.timeoutMs);
  let before: ReviewState;
  if (kind === "verify") {
    before = withLock(lockName(identity), () => resetState(identity, readState(identity)));
  } else {
    const found = currentState(identity);
    if (!found || !found.scopes.length) throw new Error("review_verification_required");
    const target = found.scopes.find((entry) => entry.name === scope);
    if (!target) throw new Error("review_scope_unknown");
    if (target.verdict === "APPROVE") return statusView(found);
    if (target.verdict === "CHANGES_REQUIRED" || !["pending_review", "changes_required"].includes(found.status)) throw new Error("review_verification_required");
    before = found;
  }
  const snapshot = repositorySnapshot(identity.cwd);
  if (kind === "judge") {
    const verified = loadEvidence(identity, before.verification_digest);
    if (!verified || verified.snapshot !== snapshot) throw new Error("review_verification_stale");
  }
  const result = await runGroupedCommand(command, { cwd: identity.cwd, timeoutMs, scope: options.scope,
    env: { ...process.env, ...options.env, HERDR_JEV_REVIEW_KIND: kind, HERDR_JEV_REVIEW_SCOPE: scope } });
  if (result.interrupted) throw new Error("harness_interrupted");
  const verdict = verdictLine(result.stdout);
  const approved = verdict === `${VERDICT_PREFIX} APPROVE`;
  const rejected = verdict === `${VERDICT_PREFIX} CHANGES_REQUIRED`;
  const passed = !result.timedOut && result.code === 0 && (kind === "verify" || approved);
  const reason: Reason | undefined = kind !== "judge" ? undefined : result.timedOut ? "timeout"
    : approved && result.code !== 0 ? "exit_nonzero" : approved || rejected ? undefined : "no_verdict";
  const unchanged = (() => { try { return repositorySnapshot(identity.cwd) === snapshot; } catch { return false; } })();
  if (kind === "judge" && !unchanged && passed) {
    return withLock(lockName(identity), () => {
      const latest = readState(identity);
      if (!latest || latest.revision !== before.revision) throw new Error("review_state_changed");
      const scopes = latest.scopes.map((entry): ScopeRow => entry.name === scope && entry.verdict === "pending" ? { ...entry, reason: "evidence_invalid" } : entry);
      return { ...statusView(writeState(identity, { ...latest, scopes })), reason: "evidence_invalid" as Reason };
    });
  }
  const evidence: Evidence = { kind, snapshot, reviewKey: reviewKey(identity), revision: before.revision, exitCode: result.code, passed, timedOut: result.timedOut,
    commandDigest: sha256(canonicalJson(command)), output: redact(kind === "verify" ? [result.stdout, result.stderr].filter((text) => text.trim()).join("\n") : result.stdout, identity.cwd),
    ...(kind === "judge" ? { verificationDigest: before.verification_digest ?? undefined, scope } : { scopes }) };
  const digest = storeEvidence(identity, evidence);
  return withLock(lockName(identity), () => {
    const latest = readState(identity);
    if (!latest || latest.revision !== before.revision) throw new Error("review_state_changed");
    if (kind === "verify") {
      if (latest.status !== "pending_verification") throw new Error("review_state_changed");
      if (passed && !unchanged) throw new Error("review_verification_stale");
      return statusView(writeState(identity, { ...latest, status: passed ? "pending_review" : "changes_required", verification_digest: digest, review_digest: null,
        scopes: passed ? scopes.map((name) => ({ name, verdict: "pending" as Verdict, digest: null, reason: null })) : [] }));
    }
    if (!["pending_review", "changes_required"].includes(latest.status)) throw new Error("review_state_changed");
    const scopeRows = latest.scopes.map((entry): ScopeRow => entry.name === scope && entry.verdict === "pending"
      ? { name: scope, verdict: reason ? "pending" : passed ? "APPROVE" : "CHANGES_REQUIRED", digest, reason: reason ?? null } : entry);
    const next = writeState(identity, { ...latest, scopes: scopeRows, status: aggregate(scopeRows), review_digest: reason ? latest.review_digest : digest });
    return { ...statusView(next), ...(reason ? { reason } : {}) };
  });
}

async function guarded<T>(action: () => Promise<T> | T): Promise<HarnessProbe<T>> {
  try { return ok(await action()); } catch (error) { return failure(error); }
}

export const localReview = {
  status: (identity: ReviewIdentity) => guarded(() => {
    const state = currentState(identity);
    return state && { ...statusView(state), scopes: state.scopes.map(({ name, verdict, reason }) => ({ name, verdict, ...(reason ? { reason } : {}) })) };
  }),
  verify: (request: ReviewRunRequest, options: ProbeOptions = {}) => guarded(() => execute("verify", request, options)),
  judge: (request: ReviewRunRequest, options: ProbeOptions = {}) => guarded(() => execute("judge", request, options)),
  findings: (identity: ReviewIdentity, scope?: string) => guarded(() => {
    const wanted = scope === undefined ? undefined : parseScope(scope);
    const state = currentState(identity);
    const verification = state?.status === "changes_required" && !state.scopes.length ? loadEvidence(identity, state.verification_digest) : null;
    if (wanted !== undefined && !state?.scopes.some((entry) => entry.name === wanted) && !verification) throw new Error("review_scope_unknown");
    const verified = loadEvidence(identity, state?.verification_digest ?? null);
    return {
      snapshot: verified?.snapshot ?? repositorySnapshot(identity.cwd),
      status: state?.status ?? "pending_verification",
      ...(verification ? { verification: { status: "failed", output: verification.output } } : {}),
      scopes: (state?.scopes ?? []).filter((entry) => wanted === undefined || entry.name === wanted).map((entry) => {
        const base = { name: entry.name, verdict: entry.verdict, ...(entry.reason ? { reason: entry.reason } : {}) };
        if (!entry.digest) return { ...base, findings: "" };
        const evidence = loadEvidence(identity, entry.digest);
        return evidence ? { ...base, findings: evidence.output } : { ...base, findings: null, findingsError: "findings_unreadable" };
      }),
    };
  }),
};
