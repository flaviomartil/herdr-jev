import { spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { resolve } from "node:path";
import { resolveStateDir } from "../../../herdr/state-dir.js";
import { canonicalJson, sha256 } from "./store.js";

const MAX_OUTPUT = 1024 * 1024;
const SNAPSHOT_MAX_OUTPUT = 256 * 1024 * 1024;
const SNAPSHOT_BUDGET_MS = 120_000;
const MAX_FILES = 5000;
const MAX_SUBMODULE_DEPTH = 8;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function gitExecutable(platform: NodeJS.Platform = process.platform, probe: { exists: (path: string) => boolean; which: (name: string) => string | null } = { exists: existsSync, which: (name) => Bun.which(name) }): string {
  if (platform === "win32") return probe.which("git") ?? "git";
  return probe.exists("/usr/bin/git") ? "/usr/bin/git" : "git";
}

const GIT = gitExecutable();

export interface ReviewChangedFile { status: string; path: string; previousPath?: string }

export interface ReviewContextPins {
  base: string;
  head: string;
  mergeBase: string;
  changedFilesDigest: string;
  workingTree?: "included";
}

export interface ReviewContext extends ReviewContextPins {
  schemaVersion: 1;
  files: ReviewChangedFile[];
  coverage: { changedFiles: "complete"; patches: "not_included"; workingTree: "not_included" | "included"; graph: "unknown"; impact: "source_fallback_required" };
  graph: { status: "unknown"; reason: "not_computed"; dependents: [] };
}

export interface ReviewContextOptions { baseOnHistory?: boolean }

export type ReviewSnapshotBinding = ReviewContextPins & { snapshot: string };
export type BoundReviewContext = ReviewContext & { snapshot: string };

export function gitEnvironment(platform: NodeJS.Platform = process.platform, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
  };
  if (platform === "win32") {
    env.PATH = base.PATH ?? base.Path ?? "";
    for (const name of ["SystemRoot", "TEMP", "TMP"]) {
      const value = base[name] ?? base[name.toUpperCase()];
      if (value) env[name] = value;
    }
  }
  return env;
}

const FILTER_DRIVER_KEY = "^filter\\..+\\.(clean|smudge|process|required)$";

function spawnGit(cwd: string, args: string[], env: Record<string, string>, limits: { maxBuffer?: number; timeout?: number }) {
  const result = spawnSync(GIT, ["--no-pager", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "diff.external=", ...args], {
    cwd, env, encoding: "buffer", maxBuffer: limits.maxBuffer ?? MAX_OUTPUT, timeout: limits.timeout ?? 15_000,
  });
  if (result.error) throw new Error("review_context_git_failed");
  return { status: result.status, stdout: result.stdout };
}

function disabledFilterDrivers(cwd: string, env: Record<string, string>): Record<string, string> {
  const found = spawnGit(cwd, ["config", "--name-only", "--get-regexp", "-z", FILTER_DRIVER_KEY], env, {});
  if (found.status === 1) return {};
  if (found.status !== 0) throw new Error("review_context_git_failed");
  const names = found.stdout.toString("utf8").split("\0").filter(Boolean);
  const overrides: Record<string, string> = { GIT_CONFIG_COUNT: String(names.length) };
  names.forEach((name, index) => {
    overrides[`GIT_CONFIG_KEY_${index}`] = name;
    overrides[`GIT_CONFIG_VALUE_${index}`] = name.endsWith(".required") ? "false" : "";
  });
  return overrides;
}

function runGit(cwd: string, args: string[], limits: { maxBuffer?: number; timeout?: number; filters?: "disabled" | "unused" } = {}): { status: number | null; stdout: Buffer } {
  const env = gitEnvironment();
  return spawnGit(cwd, args, limits.filters === "unused" ? env : { ...env, ...disabledFilterDrivers(cwd, env) }, limits);
}

function git(cwd: string, args: string[], limits: { maxBuffer?: number; timeout?: number; filters?: "disabled" | "unused" } = {}): Buffer {
  const result = runGit(cwd, args, limits);
  if (result.status !== 0) throw new Error("review_context_git_failed");
  return result.stdout;
}

function commit(cwd: string, ref: string): string {
  if (!ref || ref.startsWith("-") || ref.includes("\0")) throw new Error("review_context_invalid_ref");
  const value = git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).toString("ascii").trim();
  if (!OBJECT_ID.test(value)) throw new Error("review_context_invalid_commit");
  return value;
}

export function headCommit(cwd: string): string {
  return commit(cwd, "HEAD");
}

export function assertBaseOnHeadHistory(cwd: string, baseRef: string): void {
  reviewContext(cwd, baseRef, "HEAD", { baseOnHistory: true });
}

export function reviewContextPins(context: ReviewContextPins): ReviewContextPins {
  return {
    base: context.base, head: context.head, mergeBase: context.mergeBase, changedFilesDigest: context.changedFilesDigest,
    ...(context.workingTree === "included" ? { workingTree: "included" } : {}),
  };
}

function filesDigest(files: readonly ReviewChangedFile[]): string {
  return sha256(JSON.stringify(files));
}

function decode(output: Buffer): string[] {
  let decoded: string;
  try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(output); }
  catch { throw new Error("review_context_invalid_path_encoding"); }
  const fields = decoded.split("\0");
  if (fields.pop() !== "") throw new Error("review_context_invalid_diff");
  return fields;
}

function changedFiles(output: Buffer): ReviewChangedFile[] {
  const fields = decode(output);
  const files: ReviewChangedFile[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    const path = fields[i++];
    if (!status || !path || !/^(?:[AMDTUXB]|[RC]\d{1,3})$/.test(status)) throw new Error("review_context_invalid_diff");
    if (status.startsWith("R") || status.startsWith("C")) {
      const destination = fields[i++];
      if (!destination) throw new Error("review_context_invalid_diff");
      files.push({ status, path: destination, previousPath: path });
    } else files.push({ status, path });
    if (files.length > MAX_FILES) throw new Error("review_context_file_limit");
  }
  return files;
}

function diff(cwd: string, mergeBase: string, head?: string): ReviewChangedFile[] {
  return changedFiles(git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-relative", "--ignore-submodules=dirty", "-O/dev/null",
    "--name-status", "-z", "--find-renames", "-l1000", mergeBase, ...(head ? [head] : []), "--"]));
}

export function reviewContext(cwd: string, baseRef: string, headRef = "HEAD", options: ReviewContextOptions = {}): ReviewContext {
  const base = commit(cwd, baseRef);
  const head = commit(cwd, headRef);
  const found = runGit(cwd, ["merge-base", "--all", base, head]);
  if (options.baseOnHistory && found.status === 1) throw new Error("review_base_rewritten");
  if (found.status !== 0) throw new Error("review_context_git_failed");
  const mergeBase = found.stdout.toString("ascii").trim();
  if (options.baseOnHistory && mergeBase !== base) throw new Error("review_base_rewritten");
  if (!OBJECT_ID.test(mergeBase)) throw new Error("review_context_invalid_merge_base");
  const files = diff(cwd, mergeBase, head);
  return {
    schemaVersion: 1, base, head, mergeBase, files, changedFilesDigest: filesDigest(files),
    coverage: { changedFiles: "complete", patches: "not_included", workingTree: "not_included", graph: "unknown", impact: "source_fallback_required" },
    graph: { status: "unknown", reason: "not_computed", dependents: [] },
  };
}

export function workspaceReviewContext(cwd: string, baseRef: string, headRef = "HEAD", options: ReviewContextOptions = {}): ReviewContext {
  const committed = reviewContext(cwd, baseRef, headRef, options);
  const files = diff(cwd, committed.mergeBase);
  for (const path of decode(git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]))) {
    if (!path) throw new Error("review_context_invalid_diff");
    const deleted = files.find((entry) => entry.path === path && entry.status === "D");
    if (deleted) deleted.status = "M";
    else files.push({ status: "A", path });
    if (files.length > MAX_FILES) throw new Error("review_context_file_limit");
  }
  return {
    ...committed, files, changedFilesDigest: filesDigest(files), workingTree: "included",
    coverage: { ...committed.coverage, workingTree: "included" },
  };
}

export function reviewSourcePaths(cwd: string): string[] {
  return decode(git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

function assertSubmodulesClean(dir: string, run: (dir: string, args: string[]) => string, depth = 0): void {
  if (depth > MAX_SUBMODULE_DEPTH) throw new Error("review_git_snapshot_failed");
  const entries = run(dir, ["ls-files", "--stage", "-z"]).split("\0");
  for (const entry of entries) {
    if (!entry.startsWith("160000 ")) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    const submodule = resolve(dir, path);
    let stat;
    try { stat = lstatSync(submodule); } catch { continue; }
    if (!stat.isDirectory() || !existsSync(resolve(submodule, ".git"))) continue;
    if (run(submodule, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=all"]).length > 0) throw new Error("review_submodule_dirty");
    assertSubmodulesClean(submodule, run, depth + 1);
  }
}

export function repositorySnapshot(cwd: string, budgetMs = SNAPSHOT_BUDGET_MS): string {
  const deadline = Date.now() + budgetMs;
  const runIn = (dir: string, args: string[]): string => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("review_git_snapshot_failed");
    try { return git(dir, args, { maxBuffer: SNAPSHOT_MAX_OUTPUT, timeout: remaining, ...(args[0] === "hash-object" ? { filters: "unused" as const } : {}) }).toString("utf8"); }
    catch { throw new Error("review_git_snapshot_failed"); }
  };
  const run = (args: string[]): string => runIn(cwd, args);
  const head = run(["rev-parse", "HEAD"]);
  assertSubmodulesClean(cwd, runIn);
  const patch = run(["diff", "--no-ext-diff", "--no-textconv", "--binary", "--ignore-submodules=dirty", "HEAD"]);
  const root = resolve(cwd);
  const state = resolveStateDir();
  const untracked = run(["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean)
    .filter((path) => !resolve(root, path).startsWith(`${state}/`));
  const hashes = untracked.map((path) => run(["hash-object", "--no-filters", "--", path]));
  return sha256(canonicalJson([head, patch, untracked, hashes]));
}

export function validateReviewBinding(cwd: string, binding: ReviewSnapshotBinding, enforceCurrentHead = true, options: ReviewContextOptions = {}): ReviewContext {
  if (!binding || typeof binding.snapshot !== "string" || !/^[0-9a-f]{64}$/.test(binding.snapshot)) throw new Error("review_context_invalid");
  let current: ReviewContext;
  try {
    current = binding.workingTree === "included"
      ? workspaceReviewContext(cwd, binding.base, binding.head, options)
      : reviewContext(cwd, binding.base, binding.head, options);
    if (enforceCurrentHead && reviewContext(cwd, "HEAD", "HEAD").head !== binding.head) throw new Error("review_context_stale");
  } catch (error) {
    if (error instanceof Error && (error.message === "review_context_stale" || error.message === "review_base_rewritten")) throw error;
    throw new Error("review_context_stale");
  }
  if (canonicalJson(reviewContextPins(binding)) !== canonicalJson(reviewContextPins(current))) throw new Error("review_context_stale");
  if (binding.snapshot !== repositorySnapshot(cwd)) throw new Error("review_context_workspace_mismatch");
  return current;
}

export function bindReviewContext(cwd: string, baseRef: string, headRef = "HEAD", options: ReviewContextOptions = {}): BoundReviewContext {
  const context = reviewContext(cwd, baseRef, headRef, options);
  const binding = { ...context, snapshot: repositorySnapshot(cwd) };
  validateReviewBinding(cwd, binding, false, options);
  return binding;
}

export function bindWorkspaceReviewContext(cwd: string, baseRef: string, headRef = "HEAD", options: ReviewContextOptions = {}): BoundReviewContext {
  const context = workspaceReviewContext(cwd, baseRef, headRef, options);
  const binding = { ...context, snapshot: repositorySnapshot(cwd) };
  validateReviewBinding(cwd, binding, true, options);
  return binding;
}
