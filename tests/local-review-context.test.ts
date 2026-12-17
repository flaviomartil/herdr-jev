import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertBaseOnHeadHistory, bindWorkspaceReviewContext, gitEnvironment, gitExecutable, headCommit, repositorySnapshot, reviewSourcePaths, validateReviewBinding, workspaceReviewContext } from "../src/harness/backend/local/review-context.js";
import { POSIX_MODES, createTestStateDir } from "./helpers.js";
import { localBackend } from "../src/harness/backend/local/index.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";

const GIT = existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";
const MKFIFO = "/usr/bin/mkfifo";
const CHILD = resolve(import.meta.dir, "fixtures/local-snapshot-child.ts");

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;

beforeEach(() => {
  state = createTestStateDir();
  fixture = createLocalFixture();
});

afterEach(() => {
  fixture.cleanup();
  state.cleanup();
});

async function snapshotInChild(budgetMs: number, killAfterMs: number): Promise<{ result?: { ok: boolean; value?: string; error?: string }; elapsed: number; killed: boolean }> {
  const started = Date.now();
  const child = Bun.spawn([process.execPath, CHILD, fixture.repo, String(budgetMs)], { stdout: "pipe", stderr: "ignore", env: process.env });
  let killed = false;
  const timer = setTimeout(() => { killed = true; child.kill("SIGKILL"); }, killAfterMs);
  const text = await new Response(child.stdout).text();
  await child.exited;
  clearTimeout(timer);
  return { result: killed ? undefined : JSON.parse(text), elapsed: Date.now() - started, killed };
}

const IDENTITY = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(GIT, ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

const RECORDED = { baseOnHistory: true };
const onHistory = (repo: string, base: string) => workspaceReviewContext(repo, base, "HEAD", RECORDED);

function guardedRepository(): { repo: string; base: string } {
  fixture.commit("guard.ts", "export function check() { return true; }\n");
  return { repo: fixture.repo, base: headCommit(fixture.repo) };
}

describe("recorded review base", () => {
  it("accepts a base the head still descends from, with or without uncommitted work", () => {
    const { repo, base } = guardedRepository();
    expect(() => onHistory(repo, base)).not.toThrow();
    writeFileSync(join(repo, "a.txt"), "uncommitted\n");
    expect(() => onHistory(repo, base)).not.toThrow();
    fixture.commit("b.ts", "export const b = 1;\n");
    expect(() => onHistory(repo, base)).not.toThrow();
    expect(workspaceReviewContext(repo, base).files.map((file) => file.path)).toEqual(["a.txt", "b.ts"]);
  });

  it("refuses a base the head no longer descends from after a reset", () => {
    const { repo, base } = guardedRepository();
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(repo, "a.txt"), "edited\n");
    expect(existsSync(join(repo, "guard.ts"))).toBe(false);
    expect(() => onHistory(repo, base)).toThrow("review_base_rewritten");
  });

  it("refuses a base that was amended away, which would otherwise show the weakened rule as an addition", () => {
    const { repo, base } = guardedRepository();
    writeFileSync(join(repo, "guard.ts"), "export function check() { return false; }\n");
    git(repo, "commit", "-qa", "--amend", "-m", "security fix");
    expect(workspaceReviewContext(repo, base).files).toEqual([{ status: "A", path: "guard.ts" }]);
    expect(() => onHistory(repo, base)).toThrow("review_base_rewritten");
  });

  it("refuses a base removed by a rebase and a base on another root", () => {
    const { repo, base } = guardedRepository();
    fixture.commit("b.ts", "export const b = 1;\n");
    git(repo, "rebase", "-q", "--onto", "HEAD~2", "HEAD~1");
    expect(() => onHistory(repo, base)).toThrow("review_base_rewritten");
    git(repo, "checkout", "-q", "--orphan", "other");
    git(repo, "commit", "-qm", "other root");
    expect(() => onHistory(repo, base)).toThrow("review_base_rewritten");
  });

  it("fails closed when the base no longer exists", () => {
    const { repo } = guardedRepository();
    expect(() => onHistory(repo, "0".repeat(40))).toThrow("review_context_git_failed");
  });

  it("checks the base against the head that goes into the context, not against a head read earlier", () => {
    const { repo, base } = guardedRepository();
    writeFileSync(join(repo, "guard.ts"), "export function check() { return false; }\n");
    git(repo, "commit", "-qa", "--amend", "-m", "security fix");
    const amended = headCommit(repo);
    git(repo, "reset", "-q", "--hard", base);
    expect(onHistory(repo, base).head).toBe(base);
    expect(() => workspaceReviewContext(repo, base, amended, RECORDED)).toThrow("review_base_rewritten");
    expect(() => bindWorkspaceReviewContext(repo, base, amended, RECORDED)).toThrow("review_base_rewritten");
    expect(workspaceReviewContext(repo, base, amended).files).toEqual([{ status: "A", path: "guard.ts" }]);
  });

  it("keeps the standalone check consistent with the one inside the context", () => {
    const { repo, base } = guardedRepository();
    expect(() => assertBaseOnHeadHistory(repo, base)).not.toThrow();
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    expect(() => assertBaseOnHeadHistory(repo, base)).toThrow("review_base_rewritten");
  });

  it("refuses to validate a binding whose head left the history of its base", () => {
    const { repo, base } = guardedRepository();
    fixture.commit("b.ts", "export const b = 1;\n");
    const bound = bindWorkspaceReviewContext(repo, base, "HEAD", RECORDED);
    expect(() => validateReviewBinding(repo, bound, true, RECORDED)).not.toThrow();
    const rewritten = { ...bound, base: headCommit(repo) };
    expect(() => validateReviewBinding(repo, rewritten, true, RECORDED)).toThrow("review_context_stale");
  });

  it("has no base to record in a repository without commits", () => {
    const empty = mkdtempSync(join(tmpdir(), "local-empty-"));
    git(empty, "init", "-q");
    expect(() => headCommit(empty)).toThrow("review_context_git_failed");
  });
});

describe("review commands with a recorded base", () => {
  let clients: FakeClients;
  const request = (name: string, reviewBase?: string) => ({ client: "claude", session: `base-${name}`, cwd: fixture.repo, commandJson: fixture.command("verify-pass"), scopes: ["default"], ...(reviewBase ? { reviewBase } : {}) });

  beforeEach(() => {
    clients = installFakeClients(["claude", "codex"]);
  });

  afterEach(() => {
    clients.restore();
  });

  it("verifies after the work was committed forward and after a resume", async () => {
    const { base } = guardedRepository();
    fixture.commit("b.ts", "export const b = 1;\n");
    expect(await localBackend.reviewVerify(request("forward", base))).toMatchObject({ ok: true, value: { status: "pending_review" } });
    expect(await localBackend.reviewVerify(request("forward", base))).toMatchObject({ ok: true, value: { status: "pending_review" } });
  });

  it("verifies without a recorded base, as a run created before the base was recorded", async () => {
    guardedRepository();
    expect(await localBackend.reviewVerify(request("none"))).toMatchObject({ ok: true, value: { status: "pending_review" } });
  });

  it.each(["reset", "amend"])("refuses to verify after history was rewritten by %s and leaves no verification behind", async (kind) => {
    const { repo, base } = guardedRepository();
    if (kind === "reset") git(repo, "reset", "-q", "--hard", "HEAD~1");
    else {
      writeFileSync(join(repo, "guard.ts"), "export function check() { return false; }\n");
      git(repo, "commit", "-qa", "--amend", "-m", "security fix");
    }
    expect(await localBackend.reviewVerify(request(kind, base))).toMatchObject({ ok: false, error: "review_base_rewritten" });
    expect(await localBackend.reviewStatus({ client: "claude", session: `base-${kind}`, cwd: repo })).toMatchObject({ ok: true, value: null });
  });
});

describe("review source paths", () => {
  it("lists tracked and untracked files in code unit order", () => {
    for (const name of ["b.txt", "B.txt", "_x.txt", "Z.txt", "\u00e9.txt"]) writeFileSync(join(fixture.repo, name), "x\n");
    expect(reviewSourcePaths(fixture.repo)).toEqual(["B.txt", "Z.txt", "_x.txt", "a.txt", "b.txt", "\u00e9.txt"]);
  });
});

describe("git invocation", () => {
  it("fixes the search path on POSIX and passes nothing else from the caller", () => {
    const env = gitEnvironment("linux", { PATH: "/opt/other", TEMP: "/opt/temp", SystemRoot: "/opt/root" });
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.TEMP).toBeUndefined();
    expect(env.SystemRoot).toBeUndefined();
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
  });

  it("keeps the search path and system variables Git for Windows needs on Windows", () => {
    const env = gitEnvironment("win32", { Path: "C:\\Git\\cmd", SYSTEMROOT: "C:\\Windows", TEMP: "C:\\Temp", HOME: "C:\\Users\\someone" });
    expect(env).toMatchObject({ PATH: "C:\\Git\\cmd", SystemRoot: "C:\\Windows", TEMP: "C:\\Temp", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" });
    expect(env.HOME).toBeUndefined();
    expect(env.TMP).toBeUndefined();
  });

  it("resolves the executable to an absolute path instead of a name searched from the repository", () => {
    expect(gitExecutable("win32", { exists: () => false, which: () => "C:\\Git\\cmd\\git.exe" })).toBe("C:\\Git\\cmd\\git.exe");
    expect(gitExecutable("win32", { exists: () => false, which: () => null })).toBe("git");
    expect(gitExecutable("linux", { exists: (path) => path === "/usr/bin/git", which: () => "/opt/other/git" })).toBe("/usr/bin/git");
    expect(gitExecutable("linux", { exists: () => false, which: () => "/opt/other/git" })).toBe("git");
  });
});

describe("repository filters", () => {
  function filteredRepository(): { repo: string; marker: string } {
    const marker = join(fixture.dir, "filter-ran");
    const filter = fixture.script("clean-filter", `const { readFileSync, writeFileSync } = require("node:fs"); writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdout.write(readFileSync(0));`);
    const repo = fixture.repo;
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=probe\n");
    git(repo, "config", "filter.probe.clean", filter);
    git(repo, "config", "filter.probe.smudge", filter);
    git(repo, "config", "filter.a.b.process", filter);
    writeFileSync(join(repo, "a.txt"), "two\n");
    writeFileSync(join(repo, "fresh.txt"), "fresh\n");
    return { repo, marker };
  }

  it("is a real filter hazard, so the checks below prove something", () => {
    const { repo, marker } = filteredRepository();
    git(repo, "diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD");
    git(repo, "hash-object", "--", "fresh.txt");
    expect(existsSync(marker)).toBe(true);
  });

  it("never runs a clean filter configured in the repository while snapshotting or building the review context", () => {
    const { repo, marker } = filteredRepository();
    const base = headCommit(repo);
    const checks: Array<[string, () => unknown]> = [
      ["snapshot", () => repositorySnapshot(repo)],
      ["workspace context", () => workspaceReviewContext(repo, base)],
      ["bound context", () => bindWorkspaceReviewContext(repo, base)],
      ["source paths", () => reviewSourcePaths(repo)],
      ["base history", () => assertBaseOnHeadHistory(repo, base)],
    ];
    const ran: Record<string, boolean> = {};
    for (const [name, check] of checks) {
      rmSync(marker, { force: true });
      check();
      ran[name] = existsSync(marker);
    }
    expect(ran).toEqual({ snapshot: false, "workspace context": false, "bound context": false, "source paths": false, "base history": false });
    expect(workspaceReviewContext(repo, base).files.map((file) => file.path)).toEqual(["a.txt", "fresh.txt"]);
  });

  it("still notices a change to a file the filter would have rewritten", () => {
    const { repo } = filteredRepository();
    const before = repositorySnapshot(repo);
    writeFileSync(join(repo, "fresh.txt"), "fresher\n");
    const edited = repositorySnapshot(repo);
    writeFileSync(join(repo, "a.txt"), "tree\n");
    expect(new Set([before, edited, repositorySnapshot(repo)]).size).toBe(3);
  });
});

describe("required repository filters", () => {
  function requiredFilterRepository(): { repo: string; marker: string; base: string } {
    const marker = join(fixture.dir, "required-filter-ran");
    const filter = fixture.script("required-filter", `const { readFileSync, writeFileSync } = require("node:fs"); writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdout.write(readFileSync(0));`);
    const repo = fixture.repo;
    git(repo, "config", "filter.crypt.clean", filter);
    git(repo, "config", "filter.crypt.smudge", filter);
    git(repo, "config", "filter.crypt.required", "true");
    writeFileSync(join(repo, ".gitattributes"), "secret.env filter=crypt\n");
    writeFileSync(join(repo, "secret.env"), "K=1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "filtered");
    rmSync(marker, { force: true });
    return { repo, marker, base: headCommit(repo) };
  }

  it("is a real hazard: without neutralizing it a required filter fails the plain diff", () => {
    const { repo } = requiredFilterRepository();
    git(repo, "config", "filter.crypt.clean", "");
    writeFileSync(join(repo, "a.txt"), "two\n");
    spawnSync("touch", ["-d", "2001-01-01", join(repo, "secret.env")]);
    expect(() => git(repo, "diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD")).toThrow("failed");
  });

  it("snapshots and builds the context without running the filter, whatever file changed", () => {
    const { repo, marker, base } = requiredFilterRepository();
    for (const change of [() => writeFileSync(join(repo, "a.txt"), "two\n"), () => writeFileSync(join(repo, "secret.env"), "K=2\n"), () => spawnSync("touch", ["-d", "2001-01-01", join(repo, "secret.env")])]) {
      change();
      expect(repositorySnapshot(repo)).toMatch(/^[0-9a-f]{64}$/);
      expect(workspaceReviewContext(repo, base).files.length).toBeGreaterThan(0);
      expect(bindWorkspaceReviewContext(repo, base).snapshot).toMatch(/^[0-9a-f]{64}$/);
      expect(reviewSourcePaths(repo)).toContain("secret.env");
      expect(existsSync(marker)).toBe(false);
    }
  });

  it("covers the unfiltered working tree content of a filtered file and repeats the same value", () => {
    const { repo } = requiredFilterRepository();
    const first = repositorySnapshot(repo);
    expect(repositorySnapshot(repo)).toBe(first);
    writeFileSync(join(repo, "secret.env"), "K=2\n");
    const edited = repositorySnapshot(repo);
    expect(edited).not.toBe(first);
    expect(repositorySnapshot(repo)).toBe(edited);
    writeFileSync(join(repo, "secret.env"), "K=1\n");
    expect(repositorySnapshot(repo)).toBe(first);
  });

  it("lets verify and judge agree on a repository with a required filter and stales the verification when the filtered file changes", async () => {
    const { repo } = requiredFilterRepository();
    const identity = { client: "claude", session: "required-filter", cwd: repo };
    const clients = installFakeClients(["claude", "codex"]);
    try {
      expect(await localBackend.reviewVerify({ ...identity, commandJson: fixture.command("verify-pass"), scopes: ["default"] })).toMatchObject({ ok: true });
      expect(await localBackend.reviewJudge({ ...identity, commandJson: fixture.command("reviewer-approve"), scope: "default" })).toMatchObject({ ok: true, value: { status: "ready" } });
      const stale = { ...identity, session: "required-filter-stale" };
      await localBackend.reviewVerify({ ...stale, commandJson: fixture.command("verify-pass"), scopes: ["default"] });
      writeFileSync(join(repo, "secret.env"), "K=changed after verify\n");
      expect(await localBackend.reviewJudge({ ...stale, commandJson: fixture.command("reviewer-approve"), scope: "default" })).toMatchObject({ ok: false, error: "review_verification_stale" });
    } finally { clients.restore(); }
  }, 60_000);
});

describe("submodules", () => {
  function plainRepository(name: string): string {
    const path = join(fixture.dir, name);
    mkdirSync(path);
    git(path, "init", "-q", "-b", "main");
    writeFileSync(join(path, "a.txt"), "1\n");
    git(path, "add", "-A");
    git(path, "commit", "-q", "-m", "x");
    return path;
  }

  function withSubmodule(): { repo: string; sub: string; base: string } {
    const source = plainRepository("sub-source");
    const repo = fixture.repo;
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sm");
    git(repo, "commit", "-q", "-m", "add submodule");
    return { repo, sub: join(repo, "sm"), base: headCommit(repo) };
  }

  function filterInSubmodule(sub: string): string {
    const marker = join(fixture.dir, "submodule-filter-ran");
    const filter = fixture.script("submodule-filter", `const { readFileSync, writeFileSync } = require("node:fs"); writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdout.write(readFileSync(0));`);
    writeFileSync(join(sub, ".gitattributes"), "* filter=s\n");
    git(sub, "config", "filter.s.clean", filter);
    return marker;
  }

  it("is a real hazard: the plain diff runs a filter configured inside the submodule", () => {
    const { repo, sub } = withSubmodule();
    const marker = filterInSubmodule(sub);
    writeFileSync(join(sub, "a.txt"), "9\n");
    git(repo, "diff", "--no-ext-diff", "--no-textconv", "--binary", "HEAD");
    expect(existsSync(marker)).toBe(true);
  });

  it("never runs a filter configured inside a submodule and refuses the review while the submodule has uncommitted work", () => {
    const { repo, sub, base } = withSubmodule();
    const marker = filterInSubmodule(sub);
    writeFileSync(join(sub, "a.txt"), "9\n");
    const checks: Array<[string, () => unknown]> = [
      ["snapshot", () => repositorySnapshot(repo)],
      ["workspace context", () => workspaceReviewContext(repo, base)],
      ["bound context", () => bindWorkspaceReviewContext(repo, base)],
      ["source paths", () => reviewSourcePaths(repo)],
    ];
    const outcome: Record<string, [boolean, string]> = {};
    for (const [name, check] of checks) {
      rmSync(marker, { force: true });
      let error = "";
      try { check(); } catch (caught) { error = (caught as Error).message; }
      outcome[name] = [existsSync(marker), error];
    }
    expect(outcome).toEqual({ snapshot: [false, "review_submodule_dirty"], "workspace context": [false, ""], "bound context": [false, "review_submodule_dirty"], "source paths": [false, ""] });
  });

  it("refuses an untracked file inside a submodule and a dirty nested submodule", () => {
    const { repo, sub } = withSubmodule();
    expect(repositorySnapshot(repo)).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(sub, "new.txt"), "fresh\n");
    expect(() => repositorySnapshot(repo)).toThrow("review_submodule_dirty");
    rmSync(join(sub, "new.txt"));
    const inner = plainRepository("inner-source");
    git(sub, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "inner");
    git(sub, "commit", "-q", "-m", "add inner");
    expect(repositorySnapshot(repo)).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(sub, "inner", "a.txt"), "changed\n");
    expect(() => repositorySnapshot(repo)).toThrow("review_submodule_dirty");
  });

  it("keeps a repository with a clean submodule reviewable and still shows a moved submodule pointer", () => {
    const { repo, sub, base } = withSubmodule();
    const clean = repositorySnapshot(repo);
    writeFileSync(join(repo, "a.txt"), "two\n");
    const edited = repositorySnapshot(repo);
    expect(edited).not.toBe(clean);
    expect(workspaceReviewContext(repo, base).files).toEqual([{ status: "M", path: "a.txt" }]);
    expect(bindWorkspaceReviewContext(repo, base).snapshot).toBe(edited);
    writeFileSync(join(sub, "a.txt"), "moved\n");
    git(sub, "commit", "-q", "-am", "move");
    expect(workspaceReviewContext(repo, base).files).toEqual([{ status: "M", path: "a.txt" }, { status: "M", path: "sm" }]);
    expect(repositorySnapshot(repo)).not.toBe(edited);
  });

  it("does not look for a submodule that was never initialized", () => {
    const { repo, sub } = withSubmodule();
    rmSync(sub, { recursive: true, force: true });
    mkdirSync(sub);
    expect(repositorySnapshot(repo)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("repository snapshot", () => {
  it("never runs a filesystem monitor configured in the repository", () => {
    const marker = join(fixture.dir, "fsmonitor-ran");
    const hook = fixture.script("fsmonitor-hook", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdout.write("\\0");`);
    spawnSync(GIT, ["-C", fixture.repo, "config", "core.fsmonitor", hook], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    writeFileSync(join(fixture.repo, "a.txt"), "two\n");
    expect(repositorySnapshot(fixture.repo)).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(!POSIX_MODES || !existsSync(MKFIFO))("fails within its budget when an untracked path never finishes reading", async () => {
    const fifo = join(fixture.dir, "never-ends");
    expect(spawnSync(MKFIFO, [fifo]).status).toBe(0);
    symlinkSync(fifo, join(fixture.repo, "link"));
    const outcome = await snapshotInChild(1_000, 20_000);
    expect(outcome.killed).toBe(false);
    expect(outcome.result).toEqual({ ok: false, error: "review_git_snapshot_failed" });
    expect(outcome.elapsed).toBeLessThan(15_000);
  }, 40_000);

  it("still covers committed, modified and untracked content", () => {
    const clean = repositorySnapshot(fixture.repo);
    writeFileSync(join(fixture.repo, "a.txt"), "two\n");
    const modified = repositorySnapshot(fixture.repo);
    writeFileSync(join(fixture.repo, "new.txt"), "fresh\n");
    const withUntracked = repositorySnapshot(fixture.repo);
    writeFileSync(join(fixture.repo, "new.txt"), "fresh again\n");
    const edited = repositorySnapshot(fixture.repo);
    expect(new Set([clean, modified, withUntracked, edited]).size).toBe(4);
    expect(repositorySnapshot(fixture.repo)).toBe(edited);
  });
});
