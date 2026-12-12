import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stateDirInsideRepo } from "../src/council/state-guard.js";

const sandboxes: string[] = [];

function createRepo(): { root: string; parent: string } {
  const parent = mkdtempSync(join(tmpdir(), "herdr-state-guard-"));
  sandboxes.push(parent);
  const root = join(parent, "repo");
  mkdirSync(root);
  const result = spawnSync("git", ["init", "-q"], { cwd: root });
  if (result.status !== 0) throw new Error(`git init failed: ${result.stderr?.toString() ?? "unknown error"}`);
  return { root, parent };
}

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) rmSync(sandbox, { recursive: true, force: true });
});

describe("stateDirInsideRepo", () => {
  it("returns false for a state directory outside the repository", () => {
    const { root, parent } = createRepo();
    const stateDir = join(parent, "state");
    mkdirSync(stateDir);

    expect(stateDirInsideRepo(stateDir, root)).toBe(false);
  });

  it("returns false for a sibling whose name starts with the repository name", () => {
    const { root, parent } = createRepo();
    const stateDir = join(parent, "repo-other");
    mkdirSync(stateDir);

    expect(stateDirInsideRepo(stateDir, root)).toBe(false);
  });

  it("returns true for a state directory inside the repository that is not ignored", () => {
    const { root } = createRepo();
    const stateDir = join(root, "state");
    mkdirSync(stateDir);

    expect(stateDirInsideRepo(stateDir, root)).toBe(true);
  });

  it("returns false for a state directory inside the repository after adding it to .gitignore", () => {
    const { root } = createRepo();
    const stateDir = join(root, "state");
    mkdirSync(stateDir);
    writeFileSync(join(root, ".gitignore"), "state/\n");

    expect(stateDirInsideRepo(stateDir, root)).toBe(false);
  });

  it("returns true when the repository root itself is the state directory", () => {
    const { root } = createRepo();

    expect(stateDirInsideRepo(root, root)).toBe(true);
  });
});
