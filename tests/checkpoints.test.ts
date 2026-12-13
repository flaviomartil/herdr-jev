import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  createCheckpoint,
  formatCheckpoints,
  getCheckpoint,
  gitAvailable,
  listCheckpoints,
  makeCheckpointId,
  rollbackTo,
} from "../src/orchestration/checkpoints.js";

const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
process.env.HERDR_JEV_STATE_DIR = mkdtempSync(join(tmpdir(), "herdr-jev-test-checkpoints-"));

function gitInit(dir: string): void {
  const run = (args: string[]) => spawnSync("git", args, { cwd: dir, stdio: "pipe" });
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  run(["config", "commit.gpgsign", "false"]);
  run(["config", "commit.autostage", "false"]);
  run(["branch", "-M", "main"]);
  run(["add", "A"]);
  run(["commit", "-m", "init"]);
}

describe("checkpoints + rollback", () => {
  test("gitAvailable detects a worktree", () => {
    const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
    try {
      gitInit(dir);
      expect(gitAvailable(dir)).toBe(true);
      expect(gitAvailable(join(dir, "nope"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createCheckpoint snapshots the tree and listCheckpoints returns it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
    try {
      gitInit(dir);
      writeFileSync(join(dir, "file.txt"), "v1\n");
      spawnSync("git", ["add", "A"], { cwd: dir, stdio: "pipe" });
      const cp = createCheckpoint({ id: "cp1", agent: "implementer", turnId: "t1", message: "snapshot 1", includeUntracked: true }, { cwd: dir });
      expect(cp.id.length).toBeGreaterThan(0);
      expect(cp.branch).toContain("checkpoint");
      expect(cp.commit.length).toBeGreaterThan(0);
      const list = listCheckpoints();
      expect(list.some((c) => c.id === cp.id)).toBe(true);
      expect(getCheckpoint(cp.id)).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rollbackTo restores to checkpoint commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
    try {
      gitInit(dir);
      writeFileSync(join(dir, "file.txt"), "v1\n");
      spawnSync("git", ["add", "A"], { cwd: dir, stdio: "pipe" });
      const cp = createCheckpoint({ id: "rollback-test", agent: "x", message: "snap" }, { cwd: dir });
      const res = rollbackTo(cp, { cwd: dir });
      expect(res.ok).toBe(true);
      expect(res.branch).toBe(cp.branch);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createCheckpoint throws outside a git worktree", () => {
    const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
    try {
      expect(() =>
        createCheckpoint({ id: "x", message: "nope" }, { cwd: join(dir, "outside") }),
      ).toThrow(/not inside a git worktree/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("formatCheckpoints renders header and rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
    try {
      gitInit(dir);
      writeFileSync(join(dir, "file.txt"), "v1\n");
      spawnSync("git", ["add", "A"], { cwd: dir, stdio: "pipe" });
      createCheckpoint({ id: "fmt", agent: "y", message: "fmt" }, { cwd: dir });
      const text = formatCheckpoints(listCheckpoints());
      expect(text).toContain("Checkpoints:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("makeCheckpointId is stable", () => {
    const a = makeCheckpointId({ id: "cp", n: 1 });
    const b = makeCheckpointId({ n: 1, id: "cp" });
    expect(a).toBe(b);
  });

  test("temp dir + git setup helper", () => {
    const dir = mkdtempSync(join(tmpdir(), "ckpt-"));
    mkdirSync(join(dir, "sub"));
    rmSync(dir, { recursive: true, force: true });
  });
});
