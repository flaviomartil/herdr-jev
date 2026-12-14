import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { checkpointStatePath, createCheckpoint, deleteCheckpoint, getCheckpoint, gitAvailable, listCheckpoints, makeCheckpointId, previewRollback, rollbackTo } from "../src/orchestration/checkpoints.js";

function git(dir: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function fixture(): { dir: string; state: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "checkpoint-repo-"));
  const state = mkdtempSync(join(tmpdir(), "checkpoint-state-"));
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  writeFileSync(join(dir, "tracked.txt"), "base\n");
  git(dir, "add", "tracked.txt");
  git(dir, "commit", "-qm", "initial");
  return { dir, state, cleanup: () => { rmSync(dir, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); } };
}

describe("checkpoints", () => {
  test("snapshots tracked working files without changing HEAD, branch, or index", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.dir, "tracked.txt"), "staged\n");
      git(f.dir, "add", "tracked.txt");
      writeFileSync(join(f.dir, "tracked.txt"), "working\n");
      writeFileSync(join(f.dir, "untracked.txt"), "untracked\n");
      const head = git(f.dir, "rev-parse", "HEAD");
      const branch = git(f.dir, "symbolic-ref", "HEAD");
      const index = readFileSync(join(f.dir, ".git", "index"));
      const cp = createCheckpoint({ id: "first", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      expect(git(f.dir, "rev-parse", "HEAD")).toBe(head);
      expect(git(f.dir, "symbolic-ref", "HEAD")).toBe(branch);
      expect(readFileSync(join(f.dir, ".git", "index"))).toEqual(index);
      expect(git(f.dir, "show", `${cp.commit}:tracked.txt`)).toBe("working");
      expect(git(f.dir, "ls-tree", "--name-only", cp.commit)).not.toContain("untracked.txt");
      expect(getCheckpoint(cp.id, f.state)).toEqual(cp);
      expect(listCheckpoints(f.state)).toHaveLength(1);
      const withUntracked = createCheckpoint({ id: "second", message: "all", includeUntracked: true }, { cwd: f.dir, stateDir: f.state });
      expect(git(f.dir, "show", `${withUntracked.commit}:untracked.txt`)).toBe("untracked");
      expect(deleteCheckpoint(withUntracked.id, { stateDir: f.state, deleteBranch: true })).toBe(true);
      expect(git(f.dir, "symbolic-ref", "HEAD")).toBe(branch);
    } finally { f.cleanup(); }
  });

  test("rollback restores files and deletions while preserving unrelated untracked files, HEAD and index", () => {
    const f = fixture();
    try {
      writeFileSync(join(f.dir, "tracked.txt"), "snapshot\n");
      writeFileSync(join(f.dir, "saved.txt"), "saved\n");
      const cp = createCheckpoint({ id: "rollback", message: "snapshot", includeUntracked: true }, { cwd: f.dir, stateDir: f.state });
      writeFileSync(join(f.dir, "tracked.txt"), "later\n");
      rmSync(join(f.dir, "saved.txt"));
      writeFileSync(join(f.dir, "other.txt"), "keep\n");
      const head = git(f.dir, "rev-parse", "HEAD");
      const index = readFileSync(join(f.dir, ".git", "index"));
      const preview = previewRollback(cp, { cwd: f.dir });
      expect(preview.files.sort()).toEqual(["saved.txt", "tracked.txt"]);
      expect(rollbackTo(cp, { cwd: f.dir }).ok).toBe(false);
      const result = rollbackTo(cp, { cwd: f.dir, confirm: true, expectedToken: preview.token });
      expect(result.ok).toBe(true);
      expect(git(f.dir, "show", `${result.recoveryRef}:tracked.txt`)).toBe("later");
      expect(readFileSync(join(f.dir, "tracked.txt"), "utf8")).toBe("snapshot\n");
      expect(readFileSync(join(f.dir, "saved.txt"), "utf8")).toBe("saved\n");
      expect(readFileSync(join(f.dir, "other.txt"), "utf8")).toBe("keep\n");
      expect(git(f.dir, "rev-parse", "HEAD")).toBe(head);
      expect(readFileSync(join(f.dir, ".git", "index"))).toEqual(index);
    } finally { f.cleanup(); }
  });

  test("rollback uses explicit prefixes with diff.noprefix and preserves unrelated untracked files", () => {
    const f = fixture();
    try {
      mkdirSync(join(f.dir, "nested"));
      writeFileSync(join(f.dir, "nested", "file.txt"), "snapshot\n");
      git(f.dir, "add", "nested/file.txt");
      const cp = createCheckpoint({ id: "prefix", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      writeFileSync(join(f.dir, "nested", "file.txt"), "later\n");
      writeFileSync(join(f.dir, "file.txt"), "keep\n");
      git(f.dir, "config", "diff.noprefix", "true");
      git(f.dir, "config", "color.ui", "always");
      const preview = previewRollback(cp, { cwd: f.dir });
      expect(preview.files).toEqual(["nested/file.txt"]);
      const result = rollbackTo(cp, { cwd: f.dir, confirm: true, expectedToken: preview.token });
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(readFileSync(join(f.dir, "nested", "file.txt"), "utf8")).toBe("snapshot\n");
      expect(readFileSync(join(f.dir, "file.txt"), "utf8")).toBe("keep\n");
    } finally { f.cleanup(); }
  });

  test("rollback preserves Latin-1 and binary bytes", () => {
    const f = fixture();
    try {
      const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
      const binary = Buffer.from([0x00, 0xff, 0x80, 0x01, 0x0a]);
      writeFileSync(join(f.dir, "latin.txt"), latin);
      writeFileSync(join(f.dir, "binary.dat"), binary);
      git(f.dir, "add", "latin.txt", "binary.dat");
      const cp = createCheckpoint({ id: "bytes", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      writeFileSync(join(f.dir, "latin.txt"), Buffer.from([0x6f, 0x6c, 0xe1, 0x0a]));
      writeFileSync(join(f.dir, "binary.dat"), Buffer.from([0x00, 0x01, 0xfe, 0x02]));
      const preview = previewRollback(cp, { cwd: f.dir });
      const result = rollbackTo(cp, { cwd: f.dir, confirm: true, expectedToken: preview.token });
      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(readFileSync(join(f.dir, "latin.txt"))).toEqual(latin);
      expect(readFileSync(join(f.dir, "binary.dat"))).toEqual(binary);
    } finally { f.cleanup(); }
  });

  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    test(`rejects ${flag} during checkpoint, preview, and rollback`, () => {
      const f = fixture();
      try {
        const cp = createCheckpoint({ id: flag, message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
        writeFileSync(join(f.dir, "tracked.txt"), "changed\n");
        const preview = previewRollback(cp, { cwd: f.dir });
        git(f.dir, "update-index", `--${flag}`, "tracked.txt");
        const index = readFileSync(join(f.dir, ".git", "index"));
        expect(() => createCheckpoint({ id: flag, message: "blocked" }, { cwd: f.dir, stateDir: f.state })).toThrow("assume-unchanged or skip-worktree");
        expect(() => previewRollback(cp, { cwd: f.dir })).toThrow("assume-unchanged or skip-worktree");
        const result = rollbackTo(cp, { cwd: f.dir, confirm: true, expectedToken: preview.token });
        expect(result.ok).toBe(false);
        expect(result.error).toContain("assume-unchanged or skip-worktree");
        expect(readFileSync(join(f.dir, "tracked.txt"), "utf8")).toBe("changed\n");
        expect(readFileSync(join(f.dir, ".git", "index"))).toEqual(index);
      } finally { f.cleanup(); }
    });
  }

  test("rejects stale preview and another repository", () => {
    const f = fixture();
    const other = fixture();
    try {
      const cp = createCheckpoint({ id: "guard", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      writeFileSync(join(f.dir, "tracked.txt"), "first edit\n");
      const preview = previewRollback(cp, { cwd: f.dir });
      writeFileSync(join(f.dir, "tracked.txt"), "concurrent edit\n");
      expect(rollbackTo(cp, { cwd: f.dir, confirm: true, expectedToken: preview.token }).error).toContain("changed since preview");
      expect(readFileSync(join(f.dir, "tracked.txt"), "utf8")).toBe("concurrent edit\n");
      expect(rollbackTo(cp, { cwd: other.dir, confirm: true, expectedToken: preview.token }).error).toContain("another repository");
    } finally { f.cleanup(); other.cleanup(); }
  });

  test("restores a deleted tracked file and removes a later tracked addition", () => {
    const f = fixture();
    try {
      const cp = createCheckpoint({ id: "deletions", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      rmSync(join(f.dir, "tracked.txt"));
      writeFileSync(join(f.dir, "added.txt"), "added\n");
      git(f.dir, "add", "-A");
      const index = readFileSync(join(f.dir, ".git", "index"));
      const preview = previewRollback(cp, { cwd: f.dir });
      expect(rollbackTo(cp, { cwd: f.dir, confirm: true, expectedToken: preview.token }).ok).toBe(true);
      expect(readFileSync(join(f.dir, "tracked.txt"), "utf8")).toBe("base\n");
      expect(() => readFileSync(join(f.dir, "added.txt"))).toThrow();
      expect(readFileSync(join(f.dir, ".git", "index"))).toEqual(index);
    } finally { f.cleanup(); }
  });

  test("supports detached HEAD and refuses a modified checkpoint reference", () => {
    const f = fixture();
    try {
      git(f.dir, "checkout", "--detach", "-q");
      const cp = createCheckpoint({ id: "detached", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      expect(cp.branch).toBe("HEAD");
      git(f.dir, "update-ref", cp.ref, git(f.dir, "rev-parse", "HEAD"));
      expect(() => previewRollback(cp, { cwd: f.dir })).toThrow("reference does not match");
    } finally { f.cleanup(); }
  });

  test("deletes index entries whose checkpoint reference was removed or moved", () => {
    const f = fixture();
    try {
      const moved = createCheckpoint({ id: "moved", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      const removed = createCheckpoint({ id: "removed", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      const divergent = git(f.dir, "rev-parse", "HEAD");
      git(f.dir, "update-ref", moved.ref, divergent);
      git(f.dir, "update-ref", "-d", removed.ref);
      expect(deleteCheckpoint(moved.id, { stateDir: f.state })).toBe(true);
      expect(deleteCheckpoint(removed.id, { stateDir: f.state })).toBe(true);
      expect(getCheckpoint(moved.id, f.state)).toBeNull();
      expect(getCheckpoint(removed.id, f.state)).toBeNull();
      expect(git(f.dir, "rev-parse", moved.ref)).toBe(divergent);
      expect(listCheckpoints(f.state)).toEqual([]);
    } finally { f.cleanup(); }
  });

  test("keeps the index entry when the checkpoint reference cannot be deleted", () => {
    const f = fixture();
    try {
      const cp = createCheckpoint({ id: "locked", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      writeFileSync(join(cp.gitDir, `${cp.ref}.lock`), "");
      expect(() => deleteCheckpoint(cp.id, { stateDir: f.state })).toThrow();
      expect(getCheckpoint(cp.id, f.state)).toEqual(cp);
      expect(git(f.dir, "rev-parse", cp.ref)).toBe(cp.commit);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps the index entry when the checkpoint reference is unreadable", () => {
    const f = fixture();
    let refPath: string | undefined;
    try {
      const cp = createCheckpoint({ id: "unreadable", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      refPath = join(cp.gitDir, cp.ref);
      if (!existsSync(refPath)) return;
      chmodSync(refPath, 0o000);
      expect(() => deleteCheckpoint(cp.id, { stateDir: f.state })).toThrow();
      expect(getCheckpoint(cp.id, f.state)).toEqual(cp);
    } finally {
      if (refPath && existsSync(refPath)) chmodSync(refPath, 0o644);
      f.cleanup();
    }
  });

  test("validates worktree and stable identifiers", () => {
    const dir = mkdtempSync(join(tmpdir(), "checkpoint-outside-"));
    try {
      expect(gitAvailable(dir)).toBe(false);
      expect(() => createCheckpoint({ id: "x", message: "x" }, { cwd: dir })).toThrow("not inside a git worktree");
      expect(makeCheckpointId({ id: "cp", n: 1 }, dir)).toBe(makeCheckpointId({ n: 1, id: "cp" }, dir));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("rejects a directory at a checkpoint file path without touching untracked files", () => {
    const f = fixture();
    try {
      const cp = createCheckpoint({ id: "directory", message: "snapshot" }, { cwd: f.dir, stateDir: f.state });
      rmSync(join(f.dir, "tracked.txt"));
      mkdirSync(join(f.dir, "tracked.txt"));
      writeFileSync(join(f.dir, "tracked.txt", "other.txt"), "keep\n");
      expect(() => previewRollback(cp, { cwd: f.dir })).toThrow("checkpoint path conflicts with directory: tracked.txt");
      expect(readFileSync(join(f.dir, "tracked.txt", "other.txt"), "utf8")).toBe("keep\n");
    } finally { f.cleanup(); }
  });

  test("serializes concurrent index updates and keeps readers on complete JSON", async () => {
    const state = mkdtempSync(join(tmpdir(), "checkpoint-concurrent-"));
    const modulePath = resolve(import.meta.dir, "../src/orchestration/checkpoints.ts");
    const script = `import { upsertCheckpoint, deleteCheckpoint } from ${JSON.stringify(modulePath)};
      const [state, worker] = process.argv.slice(1);
      for (let i = 0; i < 30; i++) {
        const id = worker + '-' + i;
        upsertCheckpoint({ id, message: id, branch: 'HEAD', commit: '', createdAt: i, files: 0, repo: '', gitDir: '', ref: '' }, state);
        if (i % 2 === 0) deleteCheckpoint(id, { stateDir: state });
      }`;
    let parseError: unknown;
    try {
      const children = Array.from({ length: 6 }, (_, worker) => new Promise<void>((resolveChild, reject) => {
        const child = spawn(process.execPath, ["-e", script, state, String(worker)], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (data) => { stderr += data; });
        child.on("error", reject);
        child.on("exit", (code) => code === 0 ? resolveChild() : reject(new Error(stderr || `child exited ${code}`)));
      }));
      const reader = setInterval(() => {
        try { JSON.parse(readFileSync(checkpointStatePath(state), "utf8")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") parseError = error; }
      }, 1);
      try { await Promise.all(children); } finally { clearInterval(reader); }
      expect(parseError).toBeUndefined();
      const ids = listCheckpoints(state).map((cp) => cp.id).sort();
      expect(ids).toEqual(Array.from({ length: 6 }, (_, worker) => Array.from({ length: 15 }, (_, i) => `${worker}-${i * 2 + 1}`)).flat().sort());
    } finally { rmSync(state, { recursive: true, force: true }); }
  }, 30_000);

  test("CLI creates, previews, and rolls back in a disposable repository", () => {
    const f = fixture();
    const home = mkdtempSync(join(tmpdir(), "checkpoint-home-"));
    const cli = resolve(import.meta.dir, "../src/cli.ts");
    const command = (...args: string[]) => {
      const result = spawnSync(process.execPath, [cli, "checkpoint", ...args], { cwd: f.dir, env: { ...process.env, HOME: home, HERDR_JEV_STATE_DIR: f.state }, encoding: "utf8", timeout: 30_000 });
      if (result.status !== 0) throw new Error(result.stderr || result.error?.message || `CLI exited ${result.status}`);
      return JSON.parse(result.stdout);
    };
    try {
      writeFileSync(join(f.dir, "tracked.txt"), "snapshot\n");
      const cp = command("create", "CLI snapshot");
      writeFileSync(join(f.dir, "tracked.txt"), "later\n");
      writeFileSync(join(f.dir, "unrelated.txt"), "keep\n");
      const preview = command("rollback", cp.id);
      expect(preview.files).toEqual(["tracked.txt"]);
      expect(command("rollback", cp.id, "--confirm", preview.token).ok).toBe(true);
      expect(readFileSync(join(f.dir, "tracked.txt"), "utf8")).toBe("snapshot\n");
      expect(readFileSync(join(f.dir, "unrelated.txt"), "utf8")).toBe("keep\n");
    } finally { f.cleanup(); rmSync(home, { recursive: true, force: true }); }
  }, 60_000);
});
