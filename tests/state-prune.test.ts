import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { withDatabase } from "../src/harness/backend/local/store.js";
import { PENDING_REVIEW_TTL_MS, beginReviewVerification, completeReview, currentReviewStatus, expireStaleReviews, judgeDecision, reviewScopes, storedReviewStatus } from "../src/harness/backend/local/review-store.js";
import { reviewKey } from "../src/harness/backend/local/store.js";
import { RUN_MIN_AGE_MS, assertPrunableStateDir, pruneState, runDailyStatePrune } from "../src/herdr/state-prune.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const prune = (options: Parameters<typeof pruneState>[0] = {}) => pruneState({ keepNewestRuns: 0, ...options });
const HASH = (n: number) => n.toString(16).padStart(64, "0");

let stateDir = "";
let saved: string | undefined;

function touch(path: string, ageMs: number) {
  const when = new Date(Date.now() - ageMs);
  utimesSync(path, when, when);
}

function makeRun(id: string, ageMs: number, events: Array<Record<string, unknown>>) {
  const dir = join(stateDir, "runs", id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "events.jsonl");
  writeFileSync(file, events.map((event) => JSON.stringify({ t: Date.now(), ...event })).join("\n") + "\n");
  touch(file, ageMs);
  touch(dir, ageMs);
  return dir;
}

const finished = (pid?: number) => [{ type: "start", cli: "claude", ...(pid ? { pid } : {}) }, { type: "exit", code: 0 }];
const unfinished = (pid?: number) => [{ type: "start", cli: "claude", ...(pid ? { pid } : {}) }, { type: "status", status: "working" }];

function deadPid(): number {
  return spawnSync("true").pid!;
}

function makeLock(name: string, ageMs: number, content = "") {
  const dir = join(stateDir, "peer-locks");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, content);
  touch(path, ageMs);
  return path;
}

function insertReview(key: string, status: string, updatedAt: string | null) {
  withDatabase("reviews", (db) => {
    db.query("INSERT INTO reviews(key, revision, status, verification_digest, review_digest, updated_at) VALUES (?,1,?,NULL,NULL,?)").run(key, status, updatedAt);
  });
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "herdr-jev-prune-"));
  mkdirSync(join(stateDir, "runs"));
  mkdirSync(join(stateDir, "peer-locks"));
  saved = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = stateDir;
});

afterEach(() => {
  if (saved === undefined) delete process.env.HERDR_JEV_STATE_DIR;
  else process.env.HERDR_JEV_STATE_DIR = saved;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("runs", () => {
  test("old finished run is listed in dry run and removed on apply", () => {
    const dir = makeRun("old-finished", 8 * DAY, finished(deadPid()));
    const dry = prune();
    expect(dry.apply).toBe(false);
    expect(dry.runs.map((item) => item.path)).toEqual([dir]);
    expect(existsSync(dir)).toBe(true);
    const applied = prune({ apply: true });
    expect(applied.runs.map((item) => item.path)).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
  });

  test("recent finished run is kept", () => {
    const dir = makeRun("recent", 2 * DAY, finished());
    expect(prune({ apply: true }).runs).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  test("old run whose process is alive is kept even when finished or not", () => {
    const a = makeRun("alive-unfinished", 9 * DAY, unfinished(process.pid));
    const b = makeRun("alive-finished", 9 * DAY, finished(process.pid));
    expect(prune({ apply: true }).runs).toEqual([]);
    expect(existsSync(a) && existsSync(b)).toBe(true);
  });

  test("old unfinished run with a dead pid is removed", () => {
    const dir = makeRun("dead-unfinished", 9 * DAY, unfinished(deadPid()));
    expect(prune({ apply: true }).runs.map((item) => item.path)).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
  });

  test("an old unfinished run with a dead pid but a live wrapperPid is kept", () => {
    const dir = makeRun("wrapper-alive", 9 * DAY, [{ type: "start", cli: "claude", pid: deadPid(), wrapperPid: process.pid }, { type: "status", status: "working" }]);
    expect(prune({ apply: true }).runs).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  test("an old unfinished run with both pid and wrapperPid dead is removed", () => {
    const dir = makeRun("wrapper-dead", 9 * DAY, [{ type: "start", cli: "claude", pid: deadPid(), wrapperPid: deadPid() }, { type: "status", status: "working" }]);
    expect(prune({ apply: true }).runs.map((item) => item.path)).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
  });

  test("old unfinished run without a pid is kept", () => {
    const dir = makeRun("no-pid", 9 * DAY, unfinished());
    expect(prune({ apply: true }).runs).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  test("the newest 200 runs are kept even when old", () => {
    const dirs: string[] = [];
    for (let i = 0; i < 205; i += 1) dirs.push(makeRun(`bulk-${String(i).padStart(3, "0")}`, 10 * DAY + i * 1000, finished()));
    const report = pruneState({ apply: true });
    expect(report.runs).toHaveLength(5);
    expect(new Set(report.runs.map((item) => item.path))).toEqual(new Set(dirs.slice(200)));
    expect(dirs.slice(0, 200).every((dir) => existsSync(dir))).toBe(true);
    expect(dirs.slice(200).some((dir) => existsSync(dir))).toBe(false);
  });

  test("age uses the newest file in the run, not the directory", () => {
    const dir = makeRun("fresh-file", 20 * DAY, finished());
    writeFileSync(join(dir, "result.txt"), "x");
    expect(prune({ apply: true }).runs).toEqual([]);
    expect(existsSync(dir)).toBe(true);
  });

  test("a run that becomes active between planning and removal is skipped", () => {
    const dir = makeRun("revived", 9 * DAY, finished(deadPid()));
    const report = prune({ apply: true, beforeRemove: () => appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ t: Date.now(), type: "start", pid: process.pid }) + "\n") });
    expect(report.runs).toEqual([]);
    expect(report.skipped).toEqual([`runs_changed: ${dir}`]);
    expect(report.totals.items).toBe(0);
    expect(existsSync(join(dir, "events.jsonl"))).toBe(true);
  });

  test("a run whose log is touched between planning and removal is skipped", () => {
    const dir = makeRun("touched", 9 * DAY, finished(deadPid()));
    const report = prune({ apply: true, beforeRemove: () => touch(join(dir, "events.jsonl"), 0) });
    expect(report.runs).toEqual([]);
    expect(report.skipped).toEqual([`runs_changed: ${dir}`]);
    expect(existsSync(dir)).toBe(true);
  });

  test("a symlink inside runs pointing outside is not followed", () => {
    const outside = mkdtempSync(join(tmpdir(), "herdr-jev-outside-"));
    try {
      const target = join(outside, "victim");
      mkdirSync(target);
      writeFileSync(join(target, "events.jsonl"), JSON.stringify({ t: 1, type: "exit", code: 0 }) + "\n");
      touch(join(target, "events.jsonl"), 30 * DAY);
      touch(target, 30 * DAY);
      symlinkSync(target, join(stateDir, "runs", "escape"));
      const report = prune({ apply: true });
      expect(report.runs).toEqual([]);
      expect(existsSync(join(target, "events.jsonl"))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("a runs directory that is itself a symlink is not followed", () => {
    const outside = mkdtempSync(join(tmpdir(), "herdr-jev-outside-"));
    try {
      const victim = join(outside, "old-run");
      mkdirSync(victim);
      writeFileSync(join(victim, "events.jsonl"), JSON.stringify({ t: 1, type: "exit", code: 0 }) + "\n");
      touch(join(victim, "events.jsonl"), 30 * DAY);
      rmSync(join(stateDir, "runs"), { recursive: true });
      symlinkSync(outside, join(stateDir, "runs"));
      expect(prune({ apply: true }).runs).toEqual([]);
      expect(existsSync(victim)).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

const flockTest = Bun.which("flock") ? test : test.skip;

describe("peer locks", () => {
  flockTest("an empty old lock is removed on apply and listed on dry run", () => {
    const path = makeLock(HASH(1), 2 * DAY);
    const dry = prune();
    expect(dry.emptyLocks.map((item) => item.path)).toEqual([path]);
    expect(existsSync(path)).toBe(true);
    expect(prune({ apply: true }).emptyLocks.map((item) => item.path)).toEqual([path]);
    expect(existsSync(path)).toBe(false);
  });

  flockTest("a recent empty lock is kept", () => {
    const path = makeLock(HASH(2), 2 * HOUR);
    expect(prune({ apply: true }).emptyLocks).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  flockTest("an empty old lock currently held by another process is kept", async () => {
    const path = makeLock(HASH(3), 3 * DAY);
    const holder = spawn("flock", ["--nonblock", path, "sleep", "30"], { stdio: "ignore" });
    try {
      const deadline = Date.now() + 5000;
      while (spawnSync("flock", ["--nonblock", path, "true"]).status === 0) {
        if (Date.now() > deadline) throw new Error("holder never took the lock");
        await Bun.sleep(20);
      }
      expect(prune().emptyLocks).toEqual([]);
      expect(prune({ apply: true }).emptyLocks).toEqual([]);
      expect(existsSync(path)).toBe(true);
    } finally {
      holder.kill("SIGKILL");
    }
  });

  flockTest("an empty old .dispatch is removed like an empty lock", () => {
    const path = makeLock(`${HASH(4)}.dispatch`, 2 * DAY);
    expect(prune({ apply: true }).emptyLocks.map((item) => item.path)).toEqual([path]);
    expect(existsSync(path)).toBe(false);
  });

  test("a non-empty .dispatch older than 7 days with a dead holder is removed", () => {
    const payload = JSON.stringify({ pid: deadPid(), hostname: hostname(), nonce: "n", createdAt: 1 });
    const path = makeLock(`${HASH(5)}.dispatch`, 8 * DAY, payload);
    const dry = prune();
    expect(dry.deadDispatch.map((item) => item.path)).toEqual([path]);
    expect(existsSync(path)).toBe(true);
    prune({ apply: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a dead .dispatch is kept while a launcher holds its reclaim guard, and no guard is left behind after removal", () => {
    const payload = JSON.stringify({ pid: deadPid(), hostname: hostname(), nonce: "n", createdAt: 1 });
    const held = makeLock(`${HASH(40)}.dispatch`, 8 * DAY, payload);
    const guard = `${held}.reclaim`;
    writeFileSync(guard, JSON.stringify({ pid: process.pid, hostname: hostname(), nonce: "guard-nonce", createdAt: Date.now() }));
    const blocked = prune({ apply: true });
    expect(blocked.deadDispatch).toEqual([]);
    expect(blocked.failures.map((failure) => [failure.kind, failure.target, failure.error])).toEqual([["deadDispatch", held, "dispatch_changed"]]);
    expect(existsSync(held)).toBe(true);
    expect(existsSync(guard)).toBe(true);
    rmSync(guard);
    expect(prune({ apply: true }).deadDispatch.map((item) => item.path)).toEqual([held]);
    expect(existsSync(held)).toBe(false);
    expect(existsSync(guard)).toBe(false);
  });

  test("a non-empty .dispatch with a live holder is kept", () => {
    const payload = JSON.stringify({ pid: process.pid, hostname: hostname(), nonce: "n", createdAt: 1 });
    const path = makeLock(`${HASH(6)}.dispatch`, 30 * DAY, payload);
    expect(prune({ apply: true }).deadDispatch).toEqual([]);
    expect(existsSync(path)).toBe(true);
  });

  test("a non-empty .dispatch that is too recent, foreign or unreadable is kept", () => {
    const dead = deadPid();
    const recent = makeLock(`${HASH(7)}.dispatch`, 2 * DAY, JSON.stringify({ pid: dead, hostname: hostname(), nonce: "n", createdAt: 1 }));
    const foreign = makeLock(`${HASH(8)}.dispatch`, 30 * DAY, JSON.stringify({ pid: dead, hostname: "another-host", nonce: "n", createdAt: 1 }));
    const garbage = makeLock(`${HASH(9)}.dispatch`, 30 * DAY, "not json");
    expect(prune({ apply: true }).deadDispatch).toEqual([]);
    expect([recent, foreign, garbage].every((path) => existsSync(path))).toBe(true);
  });

  test("files that are not reservation locks are left alone", () => {
    const other = makeLock("notes.txt", 30 * DAY);
    const link = join(stateDir, "peer-locks", HASH(10));
    const outside = mkdtempSync(join(tmpdir(), "herdr-jev-outside-"));
    try {
      const target = join(outside, "target");
      writeFileSync(target, "");
      touch(target, 30 * DAY);
      symlinkSync(target, link);
      prune({ apply: true });
      expect(existsSync(other)).toBe(true);
      expect(existsSync(target)).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("dry run", () => {
  flockTest("removes nothing and reports exactly what apply then removes", () => {
    makeRun("a", 9 * DAY, finished());
    makeRun("b", 9 * DAY, unfinished(deadPid()));
    makeRun("c", 9 * DAY, unfinished());
    makeLock(HASH(20), 3 * DAY);
    makeLock(`${HASH(21)}.dispatch`, 3 * DAY);
    makeLock(`${HASH(22)}.dispatch`, 9 * DAY, JSON.stringify({ pid: deadPid(), hostname: hostname(), nonce: "n", createdAt: 1 }));
    insertReview(HASH(23), "pending_review", new Date(Date.now() - 8 * DAY).toISOString());
    const before = spawnSync("find", [stateDir]).stdout.toString();
    const dry = prune();
    expect(spawnSync("find", [stateDir]).stdout.toString()).toBe(before);
    expect(dry.totals.items).toBe(6);
    const applied = prune({ apply: true });
    expect(applied.totals).toEqual(dry.totals);
    expect(applied.runs.map((item) => item.path)).toEqual(dry.runs.map((item) => item.path));
    expect(applied.emptyLocks.map((item) => item.path)).toEqual(dry.emptyLocks.map((item) => item.path));
    expect(applied.deadDispatch.map((item) => item.path)).toEqual(dry.deadDispatch.map((item) => item.path));
    expect(applied.reviews).toEqual(dry.reviews);
    expect(prune().totals.items).toBe(0);
  });
});

describe("review expiry", () => {
  test("a pending_review older than 7 days becomes stale and a 6 day old one does not", () => {
    const old = HASH(30);
    const fresh = HASH(31);
    insertReview(old, "pending_review", new Date(Date.now() - 7 * DAY - HOUR).toISOString());
    insertReview(fresh, "pending_review", new Date(Date.now() - 6 * DAY).toISOString());
    const dry = prune();
    expect(dry.reviews.map((review) => review.key)).toEqual([old]);
    const statusOf = (key: string) => withDatabase("reviews", (db) => (db.query("SELECT status FROM reviews WHERE key=?").get(key) as { status: string }).status);
    expect(statusOf(old)).toBe("pending_review");
    prune({ apply: true });
    expect(statusOf(old)).toBe("stale");
    expect(statusOf(fresh)).toBe("pending_review");
  });

  test("the pending review lifetime matches the run retention", () => {
    expect(PENDING_REVIEW_TTL_MS).toBe(7 * DAY);
    expect(PENDING_REVIEW_TTL_MS).toBe(RUN_MIN_AGE_MS);
  });

  test("only pending_review rows expire and rows are never deleted", () => {
    const stamp = new Date(Date.now() - 48 * HOUR).toISOString();
    for (const [index, status] of ["ready", "changes_required", "pending_verification", "stale"].entries()) insertReview(HASH(40 + index), status, stamp);
    insertReview(HASH(45), "pending_review", null);
    expect(expireStaleReviews({ apply: true })).toEqual([]);
    const rows = withDatabase("reviews", (db) => db.query("SELECT status FROM reviews ORDER BY key").all() as Array<{ status: string }>);
    expect(rows.map((row) => row.status)).toEqual(["ready", "changes_required", "pending_verification", "stale", "pending_review"]);
  });

  test("a stale review is not read as ready or pending and can be re-verified", () => {
    const identity = { client: "claude", session: "stale-session", cwd: stateDir };
    const key = reviewKey(identity);
    insertReview(key, "pending_review", new Date(Date.now() - 8 * DAY).toISOString());
    expireStaleReviews({ apply: true });
    expect(currentReviewStatus(identity)?.status).toBe("stale");
    const restarted = beginReviewVerification(identity);
    expect(restarted.status).toBe("pending_verification");
    expect(restarted.revision).toBe(2);
  });
});

describe("a judge result that arrives after the prune", () => {
  const identity = { client: "claude", session: "late-judge", cwd: "" };
  const staleRow = (revision = 1) => {
    const subject = { ...identity, cwd: stateDir };
    const key = reviewKey(subject);
    insertReview(key, "pending_review", new Date(Date.now() - 8 * DAY).toISOString());
    withDatabase("reviews", (db) => {
      db.query("UPDATE reviews SET revision=? WHERE key=?").run(revision, key);
      db.query("INSERT INTO review_scopes(key, name, position, verdict, digest, reason) VALUES (?,?,0,'pending',NULL,NULL)").run(key, "default");
    });
    expireStaleReviews({ apply: true });
    expect(currentReviewStatus(subject)?.status).toBe("stale");
    return subject;
  };

  test("a settled result for the same revision is stored", () => {
    const subject = staleRow();
    expect(completeReview(subject, 1, "judge", HASH(70), false, { scope: "default", reason: "invalid_findings", blocking: true })).toBe(true);
    expect(reviewScopes(subject)).toEqual([{ name: "default", verdict: "CHANGES_REQUIRED", digest: HASH(70), reason: "invalid_findings" }]);
    expect(currentReviewStatus(subject)?.status).toBe("changes_required");
  });

  test("an unsettled result for the same revision is stored and the review is pending again", () => {
    const subject = staleRow();
    expect(completeReview(subject, 1, "judge", HASH(71), false, { scope: "default", reason: "timeout", blocking: false })).toBe(true);
    expect(storedReviewStatus(subject)?.status).toBe("pending_review");
    expect(judgeDecision(subject, "default")).toBe("run");
  });

  test("a result for another revision is still refused and the row stays stale", () => {
    const subject = staleRow(2);
    expect(completeReview(subject, 1, "judge", HASH(72), false, { scope: "default", reason: "invalid_findings", blocking: true })).toBe(false);
    expect(reviewScopes(subject)[0]?.verdict).toBe("pending");
    expect(currentReviewStatus(subject)?.status).toBe("stale");
  });

  test("an approval without valid evidence for the workspace is still refused", () => {
    const subject = staleRow();
    expect(completeReview(subject, 1, "judge", HASH(73), true, { scope: "default" })).toBe(false);
    expect(reviewScopes(subject)[0]?.verdict).toBe("pending");
    expect(currentReviewStatus(subject)?.status).toBe("stale");
  });

  test("a new judge is still not started on a stale review", () => {
    const subject = staleRow();
    expect(() => judgeDecision(subject, "default")).toThrow("review_verification_required");
  });
});

describe("guard", () => {
  test("refuses the filesystem root", () => {
    expect(() => assertPrunableStateDir("/")).toThrow("state_dir_unsafe");
    process.env.HERDR_JEV_STATE_DIR = "/";
    expect(() => prune()).toThrow("state_dir_unsafe");
  });

  test("refuses the home directory and its ancestors", () => {
    expect(() => assertPrunableStateDir(homedir())).toThrow("state_dir_unsafe");
    expect(() => assertPrunableStateDir(join(homedir(), ".."))).toThrow("state_dir_unsafe");
    process.env.HERDR_JEV_STATE_DIR = homedir();
    expect(() => prune({ apply: true })).toThrow("state_dir_unsafe");
  });

  test("refuses a directory that does not look like a herdr-jev state dir", () => {
    const stray = mkdtempSync(join(tmpdir(), "herdr-jev-stray-"));
    try {
      writeFileSync(join(stray, "keep.txt"), "x");
      expect(() => assertPrunableStateDir(stray)).toThrow("state_dir_not_herdr_jev");
      expect(() => assertPrunableStateDir(join(stray, "missing"))).toThrow("state_dir_not_herdr_jev");
    } finally {
      rmSync(stray, { recursive: true, force: true });
    }
  });

  test("accepts a directory with a runs, peer-locks or local-harness subdirectory", () => {
    expect(assertPrunableStateDir(stateDir)).toBeTruthy();
  });

  test("refuses a state directory that is itself a symlink, with or without a trailing slash", () => {
    const holder = mkdtempSync(join(tmpdir(), "herdr-jev-linkdir-"));
    try {
      const link = join(holder, "state-link");
      symlinkSync(stateDir, link);
      expect(() => assertPrunableStateDir(link)).toThrow("state_dir_unsafe");
      expect(() => assertPrunableStateDir(`${link}/`)).toThrow("state_dir_unsafe");
      expect(() => assertPrunableStateDir(`${link}//`)).toThrow("state_dir_unsafe");
      process.env.HERDR_JEV_STATE_DIR = link;
      expect(() => prune({ apply: true })).toThrow("state_dir_unsafe");
    } finally {
      rmSync(holder, { recursive: true, force: true });
    }
  });

  test("accepts the real directory with a trailing slash", () => {
    expect(assertPrunableStateDir(`${stateDir}/`)).toBe(stateDir);
  });
});

describe("daily run", () => {
  test("prunes once per interval and skips a state dir that is not herdr-jev", () => {
    const dir = makeRun("daily-old", 9 * DAY, finished());
    const first = runDailyStatePrune(Date.now(), { keepNewestRuns: 0 });
    expect(first?.runs.map((item) => item.path)).toEqual([dir]);
    expect(existsSync(dir)).toBe(false);
    expect(runDailyStatePrune()).toBeNull();
    rmSync(join(stateDir, "runs"), { recursive: true });
    rmSync(join(stateDir, "peer-locks"), { recursive: true });
    rmSync(join(stateDir, "state-prune.json"));
    expect(runDailyStatePrune()).toBeNull();
  });
});

describe("cli", () => {
  const cli = (...args: string[]) => {
    const env = { ...process.env, HERDR_JEV_STATE_DIR: stateDir, HERDR_JEV_CONFIG_DIR: join(stateDir, "config") };
    return spawnSync("bun", [join(import.meta.dir, "..", "src", "cli.ts"), "state", "prune", ...args], { env, encoding: "utf8" });
  };

  test("state prune is a dry run by default and --apply removes", () => {
    let oldest = "";
    for (let i = 0; i < 201; i += 1) oldest = makeRun(`cli-${String(i).padStart(3, "0")}`, 10 * DAY + i * 1000, finished());
    const dry = cli("--json");
    expect(dry.status).toBe(0);
    const report = JSON.parse(dry.stdout);
    expect(report.apply).toBe(false);
    expect(report.runs.map((item: { path: string }) => item.path)).toEqual([oldest]);
    expect(existsSync(oldest)).toBe(true);
    expect(cli("--apply", "--dry-run").status).toBe(2);
    expect(existsSync(oldest)).toBe(true);
    const applied = cli("--apply");
    expect(applied.status).toBe(0);
    expect(applied.stdout).toContain("Removed 1 run directories");
    expect(existsSync(oldest)).toBe(false);
  });
});
