import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gitEnvironment, gitExecutable, repositorySnapshot, reviewSourcePaths } from "../src/harness/backend/local/review-context.js";
import { POSIX_MODES, createTestStateDir } from "./helpers.js";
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
