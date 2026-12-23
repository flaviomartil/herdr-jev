import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { MASK_MARKER, maskSecrets } from "./redaction.js";
import { reviewSourcePaths, type ReviewContextPins } from "./review-context.js";
import { canonicalJson, evidenceDirectory, sha256 } from "./store.js";

export const DEFAULT_REVIEW_SCOPE = "default";
export const DEFAULT_REVIEW_TIMEOUT_MS = 600_000;
export const MAX_REVIEW_TIMEOUT_MS = 1_800_000;
export const MAX_FINDINGS_BYTES = 200 * 1024;
export const REVIEW_IMPACT_LIMIT = 50;
export const REVIEW_SEARCH_FILE_LIMIT = 2000;
export const REVIEW_SEARCH_BYTE_LIMIT = 10_000_000;
export const REVIEW_EVIDENCE_LINE_TOLERANCE = 3;
export const REVIEW_EVIDENCE_TOLERANCE_MIN_CHARS = 8;
export const REVIEW_SEARCH_PATTERN_LIMIT = 128;
export const REVIEW_SEARCH_REGEX_TEXT_LIMIT = 4_000_000;
export const REVIEW_SEARCH_REGEX_TIMEOUT_MS = 2_000;
const REVIEW_SEARCH_PATH_LENGTH = 512;
export const REVIEW_GATE_REPORT_PREFIX = "REVIEW_GATE_REPORT: ";
export const REVIEW_GATE_VERDICT_PREFIX = "REVIEW_GATE_VERDICT: ";
const MAX_SCOPES = 32;
const REDACTION_INPUT_CHARS = 1_000_000;
const SCOPE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TRUNCATION_MARKER = "\n[... output truncated ...]\n";
const HEAD_SHARE = 0.2;

export interface ReviewSourceReference { file: string; line: number; evidence: string }
export interface ReviewImpactSearch { category: "callers" | "dependents" | "tests"; query: string; matches: number; paths?: string[] }
export interface ReviewJudgeReport {
  schemaVersion: 1;
  context: ReviewContextPins | null;
  coverage: {
    changedFiles: "complete";
    graph: "absent" | "stale" | "current";
    impact: {
      source: "source-fallback" | "source-verified-graph";
      limitPerCategory: number;
      truncated: boolean;
      searchFileLimit: number;
      searchByteLimit: number;
      searches: ReviewImpactSearch[];
      callers: ReviewSourceReference[];
      dependents: ReviewSourceReference[];
      tests: ReviewSourceReference[];
    };
  };
  findings: Array<ReviewSourceReference & { severity: "critical" | "high" | "medium" | "low"; confidence: "high" | "medium" | "low" }>;
}

export const REVIEW_REPORT_INSTRUCTIONS = `Before the verdict, emit exactly one compact single-line JSON prefixed REVIEW_GATE_REPORT: with schemaVersion, context, coverage and findings. Copy ONLY the supplied base, head, mergeBase, changedFilesDigest and workingTree fields into context (do not include files inside context). context:null is legacy-only and cannot approve. Every finding requires file, line (integer >= 1), evidence (non-empty string), severity (critical|high|medium|low) and confidence (high|medium|low). APPROVE requires findings:[]; CHANGES_REQUIRED requires at least one finding. coverage.changedFiles must be "complete" only after reviewing the complete assigned file set. coverage.graph is "absent", "stale" or "current". Graph output is only a hint: for a current graph use impact.source "source-verified-graph" and verify callers, dependents and relevant tests against source. When the graph is absent or stale, a mandatory bounded source-fallback must inspect source for callers, dependents and relevant tests. Set impact.limitPerCategory to at most ${REVIEW_IMPACT_LIMIT}, populate callers, dependents and tests with exact source {file,line,evidence} excerpts, and set impact.truncated to true if a category reaches limitPerCategory. Every category (callers, dependents, tests) requires at least one impact.searches entry with {category, query, matches} where query is a literal substring and matches is a non-negative INTEGER count (never an array of file paths). An optional paths array of repository-relative files, directories or globs states where the search ran; it is then checked only there. Empty categories require an explicit matches:0 negative search, and nonempty categories require a matches>0 positive search. schemaVersion is 1. impact.searchFileLimit is an integer from 1 to ${REVIEW_SEARCH_FILE_LIMIT} and impact.searchByteLimit an integer from 1024 to ${REVIEW_SEARCH_BYTE_LIMIT}. Compact example shape: REVIEW_GATE_REPORT: {"schemaVersion":1,"context":{"base":"<base>","head":"<head>","mergeBase":"<mergeBase>","changedFilesDigest":"<digest>","workingTree":"included"},"coverage":{"changedFiles":"complete","graph":"absent","impact":{"source":"source-fallback","limitPerCategory":${REVIEW_IMPACT_LIMIT},"truncated":false,"searchFileLimit":${REVIEW_SEARCH_FILE_LIMIT},"searchByteLimit":${REVIEW_SEARCH_BYTE_LIMIT},"searches":[{"category":"callers","query":"mySymbol","matches":1},{"category":"dependents","query":"unusedDep","matches":0},{"category":"tests","query":"mySymbol","matches":1}],"callers":[{"file":"src/a.ts","line":10,"evidence":"mySymbol()"}],"dependents":[],"tests":[{"file":"src/a.test.ts","line":5,"evidence":"mySymbol()"}]}},"findings":[]}. The REVIEW_GATE_REPORT line must be the line immediately before the final REVIEW_GATE_VERDICT line (no markdown code fences or blank lines between them).`;

export function parseReviewScope(value: string | undefined): string {
  const name = value ?? DEFAULT_REVIEW_SCOPE;
  if (typeof name !== "string" || !SCOPE_NAME.test(name)) throw new Error("invalid_review_scope");
  return name;
}

export function parseReviewScopes(value: readonly string[] | undefined): string[] {
  if (value === undefined) return [DEFAULT_REVIEW_SCOPE];
  const names = value.map((name) => typeof name === "string" ? name.trim() : name);
  if (!names.length || names.length > MAX_SCOPES || names.some((name) => typeof name !== "string" || !SCOPE_NAME.test(name)) || new Set(names).size !== names.length) throw new Error("invalid_review_scopes");
  return names;
}

export function parseReviewTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_REVIEW_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_REVIEW_TIMEOUT_MS) throw new Error("invalid_review_timeout");
  return value;
}

export function trimTrailingReplacement(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0xfffd) end--;
  return text.slice(0, end);
}

function capBytes(text: string, limit: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.byteLength <= limit) return { text, truncated: false };
  const room = Math.max(0, limit - Buffer.byteLength(TRUNCATION_MARKER));
  const head = Math.floor(room * HEAD_SHARE);
  const tail = room - head;
  const first = trimTrailingReplacement(bytes.subarray(0, head).toString("utf8"));
  const last = tail ? bytes.subarray(bytes.byteLength - tail).toString("utf8").replace(/^�+/, "") : "";
  return { text: first + TRUNCATION_MARKER + last, truncated: true };
}

function capChars(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const head = Math.floor(limit * HEAD_SHARE);
  const tail = limit - head;
  const headCut = text.lastIndexOf("\n", head);
  const tailCut = text.indexOf("\n", text.length - tail);
  return {
    text: text.slice(0, headCut > 0 ? headCut : head) + TRUNCATION_MARKER + text.slice(tailCut >= 0 ? tailCut : text.length - tail),
    truncated: true,
  };
}

export function maskStoredReportText(text: string, cwd: string): string {
  return maskSecrets(text.split(`${resolve(cwd)}/`).join(""));
}

function redactStream(output: string, cwd: string, charLimit: number, byteLimit: number): { text: string; truncated: boolean } {
  const input = capChars(output.split(`${resolve(cwd)}/`).join(""), charLimit);
  const capped = capBytes(maskSecrets(input.text), byteLimit);
  return { text: capped.text, truncated: capped.truncated || input.truncated };
}

export function redactFindings(output: string | readonly string[], cwd: string): { text: string; truncated: boolean } {
  const streams = (typeof output === "string" ? [output] : [...output]).filter((stream) => stream.trim());
  if (!streams.length) return { text: "", truncated: false };
  const count = streams.length;
  const results = streams.map((stream) => redactStream(stream, cwd, Math.floor(REDACTION_INPUT_CHARS / count), Math.floor((MAX_FINDINGS_BYTES - (count - 1)) / count)));
  return { text: results.map((entry) => entry.text).join("\n"), truncated: results.some((entry) => entry.truncated) };
}

function writePrivate(path: string, content: string): void {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export function storeEvidence(evidence: Record<string, unknown>, findings: string | null): string {
  const directory = evidenceDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const digest = sha256(canonicalJson(evidence));
  if (findings !== null) writePrivate(join(directory, `${digest}.findings.txt`), findings);
  writePrivate(join(directory, `${digest}.json`), `${canonicalJson(evidence)}\n`);
  return digest;
}

export function readEvidence(digest: string): Record<string, unknown> {
  if (!DIGEST.test(digest)) throw new Error("review_evidence_invalid");
  let evidence: unknown;
  try { evidence = JSON.parse(readFileSync(join(evidenceDirectory(), `${digest}.json`), "utf8")); } catch { throw new Error("review_evidence_invalid"); }
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) || sha256(canonicalJson(evidence)) !== digest) throw new Error("review_evidence_invalid");
  return evidence as Record<string, unknown>;
}

export function readStoredFindings(digest: string): string {
  const evidence = readEvidence(digest);
  if (evidence.findingsDigest === undefined) return "";
  const text = readFileSync(join(evidenceDirectory(), `${digest}.findings.txt`), "utf8");
  if (sha256(text) !== evidence.findingsDigest) throw new Error("review_findings_invalid");
  return text;
}

export function findingsErrorCode(error: unknown): string {
  return error instanceof Error && error.message === "review_findings_invalid" ? "review_findings_invalid" : "review_findings_unreadable";
}

function unwrapMarkerLine(line: string): string {
  const trimmed = line.trim();
  if ((trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length > 2) || (trimmed.startsWith("**") && trimmed.endsWith("**") && trimmed.length > 4)) {
    const inner = trimmed.startsWith("**") ? trimmed.slice(2, -2).trim() : trimmed.slice(1, -1).trim();
    if (inner.startsWith(REVIEW_GATE_REPORT_PREFIX) || inner.startsWith("REVIEW_GATE_VERDICT:")) return inner;
  }
  return trimmed;
}

function markerLines(output: string): string[] {
  return output.trim().split(/\r?\n/).map(unwrapMarkerLine).filter((line) => line.length > 0 && line !== "```");
}

export function extractVerdictLine(output: string): string | undefined {
  return markerLines(output).at(-1);
}

function sourceReference(value: unknown): value is ReviewSourceReference {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const reference = value as Record<string, unknown>;
  return typeof reference.file === "string" && reference.file.length > 0 && !reference.file.includes("\0")
    && Number.isInteger(reference.line) && (reference.line as number) >= 1
    && typeof reference.evidence === "string" && reference.evidence.trim().length > 0;
}

function sourceReferences(value: unknown, limit: number): value is ReviewSourceReference[] {
  return Array.isArray(value) && value.length <= limit && value.every(sourceReference);
}

function pinsShape(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const context = value as Record<string, unknown>;
  return [context.base, context.head, context.mergeBase].every((entry) => typeof entry === "string" && OBJECT_ID.test(entry))
    && typeof context.changedFilesDigest === "string" && DIGEST.test(context.changedFilesDigest);
}

function withoutFiles(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("files" in (value as object))) return value;
  const { files: _files, ...rest } = value as Record<string, unknown>;
  return rest;
}

function searchPaths(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > REVIEW_IMPACT_LIMIT || value.some((entry) => typeof entry !== "string"
    || !entry.trim() || entry.length > REVIEW_SEARCH_PATH_LENGTH || entry.includes("\0"))) return null;
  return value.length ? value.map((entry: string) => entry.trim()) : undefined;
}

function matchCount(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.trim().length > 0)) return value.length;
  return null;
}

export function parseReviewJudgeReport(output: string, verdict: "APPROVE" | "CHANGES_REQUIRED", context?: ReviewContextPins): ReviewJudgeReport {
  const lines = markerLines(output);
  if (!lines.at(-2)?.startsWith(REVIEW_GATE_REPORT_PREFIX)
    || (verdict === "APPROVE" && lines.slice(0, -1).some((line) => line.startsWith("REVIEW_GATE_VERDICT:")
      || line.startsWith(REVIEW_GATE_REPORT_PREFIX) && line !== lines.at(-2)))) throw new Error("review_findings_schema:report_position");
  let value: unknown;
  try { value = JSON.parse(lines.at(-2)!.slice(REVIEW_GATE_REPORT_PREFIX.length)); }
  catch { throw new Error("review_findings_schema:json_parse"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("review_findings_schema:not_object");
  const report = value as Record<string, unknown>;
  const reported = context ? withoutFiles(report.context) : report.context;
  if (report.schemaVersion !== 1 || !Array.isArray(report.findings) || (context ? canonicalJson(reported) !== canonicalJson(context) : reported !== null)) {
    throw new Error("review_findings_schema:context_mismatch");
  }
  if (context && !pinsShape(reported)) throw new Error("review_findings_schema:context_pins");
  if (context) report.context = reported;
  const findings = report.findings as Array<Record<string, unknown>>;
  if (findings.some((finding) => !sourceReference(finding)
    || !["critical", "high", "medium", "low"].includes(finding.severity as string)
    || !["high", "medium", "low"].includes(finding.confidence as string))
    || (verdict === "APPROVE" ? findings.length !== 0 : findings.length === 0)) throw new Error("review_findings_schema:findings");
  const coverage = report.coverage as Record<string, unknown> | undefined;
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage) || coverage.changedFiles !== "complete" || !["absent", "stale", "current"].includes(coverage.graph as string)) {
    throw new Error("review_findings_schema:coverage");
  }
  const impact = coverage.impact as Record<string, unknown> | undefined;
  if (!impact || typeof impact !== "object" || Array.isArray(impact)
    || !Number.isInteger(impact.limitPerCategory) || (impact.limitPerCategory as number) < 1 || (impact.limitPerCategory as number) > REVIEW_IMPACT_LIMIT
    || !Number.isInteger(impact.searchFileLimit) || (impact.searchFileLimit as number) < 1 || (impact.searchFileLimit as number) > REVIEW_SEARCH_FILE_LIMIT
    || !Number.isInteger(impact.searchByteLimit) || (impact.searchByteLimit as number) < 1024 || (impact.searchByteLimit as number) > REVIEW_SEARCH_BYTE_LIMIT
    || typeof impact.truncated !== "boolean" || !Array.isArray(impact.searches) || impact.searches.length > REVIEW_IMPACT_LIMIT) {
    throw new Error("review_findings_schema:impact_bounds");
  }
  const limit = impact.limitPerCategory as number;
  if (!sourceReferences(impact.callers, limit) || !sourceReferences(impact.dependents, limit) || !sourceReferences(impact.tests, limit)
    || (coverage.graph === "current" ? impact.source !== "source-verified-graph" : impact.source !== "source-fallback")) throw new Error("review_findings_schema:impact_refs");
  if ([impact.callers, impact.dependents, impact.tests].some((entries) => entries.length === limit) && !impact.truncated) throw new Error("review_findings_schema:silent_cap");
  const searches: ReviewImpactSearch[] = [];
  for (const search of impact.searches as Array<Record<string, unknown>>) {
    if (!search || typeof search !== "object" || Array.isArray(search)) throw new Error("review_findings_schema:search_entry");
    const matches = matchCount(search.matches);
    const paths = search.files === undefined ? searchPaths(search.paths) : null;
    if (!["callers", "dependents", "tests"].includes(search.category as string) || typeof search.query !== "string" || !search.query.trim() || search.query.length > 200
      || search.query.includes("\0") || matches === null || paths === null) throw new Error("review_findings_schema:search_entry");
    searches.push({ category: search.category as ReviewImpactSearch["category"], query: search.query, matches, ...(paths ? { paths } : {}) });
  }
  impact.searches = searches;
  for (const category of ["callers", "dependents", "tests"] as const) {
    const declared = searches.filter((search) => search.category === category);
    const references = impact[category] as ReviewSourceReference[];
    if (!declared.length || (references.length === 0 && !declared.some((search) => search.matches === 0)) || (references.length > 0 && !declared.some((search) => search.matches > 0))) {
      throw new Error(`review_findings_schema:category_${category}`);
    }
  }
  return report as unknown as ReviewJudgeReport;
}

function sourceFile(cwd: string, path: string, allowed: ReadonlySet<string>): string {
  const absolute = resolve(cwd, path);
  const rel = relative(resolve(cwd), absolute);
  if (!allowed.has(path) || rel.startsWith("..") || isAbsolute(rel)) throw new Error("review_findings_schema");
  let stat;
  try { stat = lstatSync(absolute); } catch { throw new Error("review_findings_schema"); }
  if (!stat.isFile() || stat.size > REVIEW_SEARCH_BYTE_LIMIT) throw new Error("review_findings_schema");
  return absolute;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function checkReference(cwd: string, reference: ReviewSourceReference, allowed: ReadonlySet<string>): void {
  const lines = readFileSync(sourceFile(cwd, reference.file, allowed), "utf8").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (reference.line > lines.length) throw new Error("review_findings_schema");
  const evidence = collapseWhitespace(reference.evidence);
  const tolerance = evidence.length >= REVIEW_EVIDENCE_TOLERANCE_MIN_CHARS ? REVIEW_EVIDENCE_LINE_TOLERANCE : 0;
  const window = lines.slice(Math.max(0, reference.line - 1 - tolerance), reference.line + tolerance);
  if (!window.some((line) => collapseWhitespace(line).includes(evidence) || collapseWhitespace(maskStoredReportText(line, cwd)).includes(evidence))) throw new Error("review_findings_schema");
}

const PATTERN_PROBE = `const jobs = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(jobs.map(({ pattern, text }) => { try { return new RegExp(pattern, "m").test(text); } catch { return false; } })));`;

const LITERAL_QUERY = /^[\p{L}\p{N}_.]+$/u;

function inSearchScope(path: string, entry: string): boolean {
  const prefix = entry.replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (prefix === "" || prefix === "." || path === prefix || path.startsWith(`${prefix}/`)) return true;
  if (!/[*?[{]/.test(prefix)) return false;
  try { return new Bun.Glob(prefix).match(path); } catch { return false; }
}

function sourceText(cwd: string, path: string, allowed: ReadonlySet<string>): Buffer | null {
  let content: Buffer;
  try { content = readFileSync(sourceFile(cwd, path, allowed)); } catch { return null; }
  return content.includes(0) ? null : content;
}

function patternMatches(cwd: string, allowed: ReadonlySet<string>, pending: ReadonlyArray<{ query: string; paths: readonly string[] }>): boolean[] {
  const usable = pending.map(({ query }) => {
    if (query.length > REVIEW_SEARCH_PATTERN_LIMIT) return false;
    try { return !new RegExp(query, "m").test(""); } catch { return false; }
  });
  const count = usable.filter(Boolean).length;
  if (!count) return usable;
  const share = Math.floor(REVIEW_SEARCH_REGEX_TEXT_LIMIT / count);
  const scoped = pending.map(({ query, paths }, index) => {
    if (!usable[index]) return null;
    let text = "";
    for (const path of paths) {
      if (text.length >= share) break;
      const content = sourceText(cwd, path, allowed);
      if (content?.length) text += `${content.toString("utf8", 0, share - text.length)}\n`;
    }
    return text ? { pattern: query, text: text.slice(0, share) } : null;
  });
  const jobs = scoped.filter((job) => job !== null);
  if (!jobs.length) return scoped.map(() => false);
  let results: unknown = null;
  try {
    const probe = Bun.spawnSync({
      cmd: [process.execPath, "-e", PATTERN_PROBE], cwd: "/", env: {}, stdin: Buffer.from(JSON.stringify(jobs)),
      stdout: "pipe", stderr: "ignore", timeout: REVIEW_SEARCH_REGEX_TIMEOUT_MS,
    });
    if (probe.exitCode === 0) results = JSON.parse(probe.stdout.toString());
  } catch {}
  const matched = Array.isArray(results) && results.length === jobs.length ? results.map((value) => value === true) : jobs.map(() => false);
  let next = 0;
  return scoped.map((job) => job !== null && matched[next++]!);
}

function foundQueries(cwd: string, paths: readonly string[], allowed: ReadonlySet<string>, queries: ReadonlySet<string>): Set<string> {
  const masked = [...queries].filter((query) => MASK_MARKER.test(query));
  const found = new Set<string>();
  for (const path of paths) {
    if (found.size === queries.size) break;
    const content = sourceText(cwd, path, allowed);
    if (!content) continue;
    for (const query of queries) if (!found.has(query) && content.includes(query)) found.add(query);
    const unresolved = masked.filter((query) => !found.has(query));
    if (unresolved.length) {
      const view = maskStoredReportText(content.toString("utf8"), cwd);
      for (const query of unresolved) if (view.includes(query)) found.add(query);
    }
  }
  return found;
}

export function validateImpactEvidence(cwd: string, report: ReviewJudgeReport): void {
  const paths = reviewSourcePaths(cwd);
  const allowed = new Set(paths);
  const impact = report.coverage.impact;
  for (const category of ["callers", "dependents", "tests"] as const) {
    for (const reference of impact[category]) checkReference(cwd, reference, allowed);
  }
  const groups = new Map<string, { paths: string[]; searches: ReviewImpactSearch[] }>();
  for (const search of impact.searches) {
    const key = search.paths ? canonicalJson(search.paths) : "";
    const group = groups.get(key) ?? { paths: search.paths ? paths.filter((path) => search.paths!.some((entry) => inSearchScope(path, entry))) : paths, searches: [] };
    group.searches.push(search);
    groups.set(key, group);
  }
  const pending: Array<{ query: string; paths: readonly string[] }> = [];
  const absent: Array<{ query: string; paths: readonly string[] }> = [];
  for (const group of groups.values()) {
    const found = foundQueries(cwd, group.paths, allowed, new Set(group.searches.map((search) => search.query)));
    for (const search of group.searches) {
      if ((search.paths && !group.paths.length) || (search.matches === 0 && found.has(search.query))) throw new Error("review_findings_schema:impact_search_mismatch");
      if (found.has(search.query) || (search.matches === 0 && LITERAL_QUERY.test(search.query))) continue;
      (search.matches === 0 ? absent : pending).push({ query: search.query, paths: group.paths });
    }
  }
  if (pending.length && !patternMatches(cwd, allowed, pending).every(Boolean)) throw new Error("review_findings_schema:impact_search_mismatch");
  if (absent.length && patternMatches(cwd, allowed, absent).some(Boolean)) throw new Error("review_findings_schema:impact_search_mismatch");
}
