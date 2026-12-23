import type { Database } from "bun:sqlite";
import type { ReviewIdentity } from "../types.js";
import { reviewContextPins, repositorySnapshot, validateReviewBinding, type ReviewContextPins } from "./review-context.js";
import {
  DEFAULT_REVIEW_SCOPE, findingsErrorCode, parseReviewJudgeReport, parseReviewScope, parseReviewScopes, readEvidence, readStoredFindings, validateImpactEvidence,
} from "./review-report.js";
import { canonicalJson, hasDatabase, inTransaction, reviewKey, sha256, withDatabase } from "./store.js";

export type ReviewStatusName = "pending_verification" | "pending_review" | "changes_required" | "ready" | "stale";

export const PENDING_REVIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface ExpiredReview { key: string; updatedAt: string }
export type ScopeVerdict = "APPROVE" | "CHANGES_REQUIRED" | "pending";
export type ScopeReason = "timeout" | "no_verdict" | "exit_nonzero" | "invalid_findings" | "review_context_required" | "evidence_invalid" | "evidence_unreadable" | "output_truncated";

export interface ReviewStatus {
  key: string;
  revision: number;
  status: ReviewStatusName;
  verification_digest: string | null;
  review_digest: string | null;
}

export interface ReviewScope { name: string; verdict: ScopeVerdict; digest: string | null; reason: ScopeReason | null }

const DIGEST = /^[0-9a-f]{64}$/;

function keyOf(identity: ReviewIdentity): string {
  if (!identity.session.trim()) throw new Error("review_session_required");
  return reviewKey(identity);
}

function readStatus(db: Database, key: string): ReviewStatus | null {
  return db.query("SELECT key, revision, status, verification_digest, review_digest FROM reviews WHERE key=?").get(key) as ReviewStatus | null;
}

function scopeRows(db: Database, key: string): ReviewScope[] {
  return db.query("SELECT name, verdict, digest, reason FROM review_scopes WHERE key=? ORDER BY position").all(key) as ReviewScope[];
}

function beginVerificationIn(db: Database, key: string): ReviewStatus {
  const now = new Date().toISOString();
  db.query("INSERT OR IGNORE INTO reviews(key, revision, status, verification_digest, review_digest, updated_at) VALUES (?,0,'pending_verification',NULL,NULL,?)").run(key, now);
  db.query("UPDATE reviews SET revision=revision+1, status='pending_verification', verification_digest=NULL, review_digest=NULL, updated_at=? WHERE key=?").run(now, key);
  db.query("DELETE FROM review_scopes WHERE key=?").run(key);
  return readStatus(db, key)!;
}

function successfulEvidence(identity: ReviewIdentity, key: string, revision: number, digest: string | null, kind: "verify" | "judge",
  snapshot: string, scope?: string, verificationDigest?: string | null): Record<string, unknown> {
  if (!digest || !DIGEST.test(digest)) throw new Error("review_evidence_invalid");
  const evidence = readEvidence(digest);
  if (evidence.kind !== kind || evidence.snapshot !== snapshot || evidence.passed !== true || evidence.exitCode !== 0 || evidence.timedOut === true
    || [evidence.commandDigest, evidence.stdoutDigest, evidence.stderrDigest].some((value) => typeof value !== "string" || !DIGEST.test(value))
    || evidence.reviewKey !== key || evidence.revision !== revision) throw new Error("review_evidence_invalid");
  if (kind === "judge") {
    if ((evidence.scope ?? DEFAULT_REVIEW_SCOPE) !== scope || evidence.verdict !== "APPROVE" || (evidence.reason !== undefined && evidence.reason !== null)
      || evidence.verificationDigest !== verificationDigest) throw new Error("review_evidence_invalid");
    let stored: string;
    try { stored = readStoredFindings(digest); }
    catch (error) { if (findingsErrorCode(error) === "review_findings_invalid") throw new Error("review_evidence_invalid"); throw error; }
    if (typeof evidence.reportDigest !== "string" || !DIGEST.test(evidence.reportDigest) || typeof evidence.coverageDigest !== "string" || !DIGEST.test(evidence.coverageDigest)
      || !evidence.reviewContext) throw new Error("review_evidence_invalid");
    let report;
    try { report = parseReviewJudgeReport(stored, "APPROVE", evidence.reviewContext as ReviewContextPins); }
    catch { throw new Error("review_evidence_invalid"); }
    if (sha256(canonicalJson(report)) !== evidence.reportDigest || sha256(canonicalJson(report.coverage)) !== evidence.coverageDigest) throw new Error("review_evidence_invalid");
    try { validateImpactEvidence(identity.cwd, report); }
    catch { throw new Error("review_evidence_invalid"); }
  }
  if (evidence.reviewContext !== undefined) {
    try { validateReviewBinding(identity.cwd, { ...(evidence.reviewContext as ReviewContextPins), snapshot }); }
    catch { throw new Error("review_evidence_invalid"); }
  }
  return evidence;
}

export function storedReviewStatus(identity: ReviewIdentity): ReviewStatus | null {
  const key = keyOf(identity);
  return withDatabase("reviews", (db) => readStatus(db, key));
}

export function reviewScopes(identity: ReviewIdentity): ReviewScope[] {
  const key = keyOf(identity);
  return withDatabase("reviews", (db) => scopeRows(db, key));
}

export function currentReviewStatus(identity: ReviewIdentity): ReviewStatus | null {
  const key = keyOf(identity);
  return withDatabase("reviews", (db) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = readStatus(db, key);
      if (!current || !["ready", "pending_review"].includes(current.status)) return current;
      let valid = false;
      const rows = scopeRows(db, key);
      const invalid: Array<{ scope: ReviewScope; reason: ScopeReason }> = [];
      try {
        const snapshot = repositorySnapshot(identity.cwd);
        const verified = successfulEvidence(identity, key, current.revision, current.verification_digest, "verify", snapshot);
        valid = canonicalJson(parseReviewScopes(verified.scopes as string[] | undefined)) === canonicalJson(rows.map((scope) => scope.name));
        for (const scope of rows.filter((entry) => entry.verdict === "APPROVE")) {
          try { successfulEvidence(identity, key, current.revision, scope.digest, "judge", snapshot, scope.name, current.verification_digest); }
          catch (error) { invalid.push({ scope, reason: error instanceof Error && error.message === "review_evidence_invalid" ? "evidence_invalid" : "evidence_unreadable" }); }
        }
        if (current.status === "ready" && (!rows.length || rows.some((scope) => scope.verdict !== "APPROVE") || !rows.some((scope) => scope.digest === current.review_digest))) valid = false;
      } catch {
        valid = false;
      }
      const observed = db.transaction(() => {
        const latest = readStatus(db, key);
        if (!latest) return null;
        if (latest.revision !== current.revision || latest.status !== current.status || latest.review_digest !== current.review_digest
          || latest.verification_digest !== current.verification_digest) return undefined;
        if (canonicalJson(scopeRows(db, key)) !== canonicalJson(rows)) return undefined;
        if (!valid) return beginVerificationIn(db, key);
        if (!invalid.length) return latest;
        for (const { scope, reason } of invalid) db.query("UPDATE review_scopes SET verdict='pending', reason=? WHERE key=? AND name=?").run(reason, key, scope.name);
        const approved = scopeRows(db, key).filter((scope) => scope.verdict === "APPROVE");
        db.query("UPDATE reviews SET status='pending_review', review_digest=? WHERE key=? AND revision=?").run(approved.at(-1)?.digest ?? null, key, current.revision);
        return readStatus(db, key);
      }).immediate();
      if (observed !== undefined) return observed;
    }
    return null;
  });
}

export function beginReviewVerification(identity: ReviewIdentity): ReviewStatus {
  const key = keyOf(identity);
  return inTransaction("reviews", (db) => beginVerificationIn(db, key));
}

export function judgeDecision(identity: ReviewIdentity, scope: string): "run" | "replay" {
  const key = keyOf(identity);
  return withDatabase("reviews", (db) => {
    const current = readStatus(db, key);
    const rows = scopeRows(db, key);
    if (!current || !rows.length) throw new Error("review_verification_required");
    const target = rows.find((entry) => entry.name === scope);
    if (!target) throw new Error("review_scope_unknown");
    if (target.verdict === "APPROVE") return "replay";
    if (target.verdict === "CHANGES_REQUIRED" || !["pending_review", "changes_required"].includes(current.status)) throw new Error("review_verification_required");
    return "run";
  });
}

export function completeReview(identity: ReviewIdentity, revision: number, kind: "verify" | "judge", digest: string, passed: boolean,
  options: { scope?: string; scopes?: readonly string[]; reason?: ScopeReason; blocking?: boolean } = {}): boolean {
  const key = keyOf(identity);
  return inTransaction("reviews", (db) => {
    const current = readStatus(db, key);
    const now = new Date().toISOString();
    if (kind === "verify") {
      const declared = parseReviewScopes(options.scopes);
      if (!current || current.revision !== revision || current.status !== "pending_verification") return false;
      if (passed) {
        try {
          const evidence = successfulEvidence(identity, key, revision, digest, "verify", repositorySnapshot(identity.cwd));
          if (canonicalJson(parseReviewScopes(evidence.scopes as string[] | undefined)) !== canonicalJson(declared)) return false;
        } catch { return false; }
      }
      const changed = db.query("UPDATE reviews SET status=?, verification_digest=?, updated_at=? WHERE key=? AND revision=? AND status='pending_verification'")
        .run(passed ? "pending_review" : "changes_required", digest, now, key, revision);
      if (changed.changes !== 1) return false;
      db.query("DELETE FROM review_scopes WHERE key=?").run(key);
      if (passed) declared.forEach((name, position) => db.query("INSERT INTO review_scopes(key, name, position, verdict, digest, reason) VALUES (?,?,?,'pending',NULL,NULL)").run(key, name, position));
      return true;
    }
    const scope = parseReviewScope(options.scope);
    if (!current || current.revision !== revision || !["pending_review", "changes_required", "stale"].includes(current.status)) return false;
    if (passed) {
      try {
        const snapshot = repositorySnapshot(identity.cwd);
        successfulEvidence(identity, key, revision, current.verification_digest, "verify", snapshot);
        successfulEvidence(identity, key, revision, digest, "judge", snapshot, scope, current.verification_digest);
      } catch { return false; }
    }
    const reason = options.reason ?? null;
    const settled = !reason || (options.blocking === true && !passed);
    const updated = db.query("UPDATE review_scopes SET verdict=?, digest=?, reason=? WHERE key=? AND name=? AND verdict='pending'")
      .run(!settled ? "pending" : passed && !reason ? "APPROVE" : "CHANGES_REQUIRED", digest, reason, key, scope);
    if (updated.changes !== 1) return false;
    const rows = scopeRows(db, key);
    const next = rows.some((row) => row.verdict === "CHANGES_REQUIRED") ? "changes_required" : rows.every((row) => row.verdict === "APPROVE") ? "ready" : "pending_review";
    if (!settled) db.query("UPDATE reviews SET status=?, updated_at=? WHERE key=? AND revision=?").run(next, now, key, revision);
    else db.query("UPDATE reviews SET status=?, review_digest=?, updated_at=? WHERE key=? AND revision=?").run(next, digest, now, key, revision);
    return true;
  });
}

export function expireStaleReviews(options: { apply?: boolean; now?: number } = {}): ExpiredReview[] {
  if (!hasDatabase("reviews")) return [];
  const now = options.now ?? Date.now();
  const run = options.apply ? inTransaction : withDatabase;
  return run("reviews", (db) => {
    const rows = db.query("SELECT key, updated_at FROM reviews WHERE status='pending_review' AND updated_at IS NOT NULL ORDER BY key").all() as Array<{ key: string; updated_at: string }>;
    const expired = rows.filter((row) => now - Date.parse(row.updated_at) > PENDING_REVIEW_TTL_MS).map((row) => ({ key: row.key, updatedAt: row.updated_at }));
    if (options.apply) {
      const stamp = new Date(now).toISOString();
      for (const review of expired) db.query("UPDATE reviews SET status='stale', updated_at=? WHERE key=? AND status='pending_review' AND updated_at=?").run(stamp, review.key, review.updatedAt);
    }
    return expired;
  });
}
