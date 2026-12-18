import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock, claimFence, releaseFence, withFileLock } from "../src/herdr/file-lock.js";
import { claimHerdrSpawn, releaseHerdrSpawn, reserveHerdrHandle } from "../src/herdr/reservation.js";
import { createTestStateDir } from "./helpers.js";

let sandbox = "";
let testState: { stateDir: string; cleanup: () => void };

beforeEach(() => {
  testState = createTestStateDir();
  sandbox = mkdtempSync(join(tmpdir(), "herdr-file-lock-"));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
  testState.cleanup();
});

describe("file-lock", () => {
  it("serializes wx contention and releases via nonce guard", async () => {
    const lockPath = join(sandbox, "registry.json.lock");
    const order: string[] = [];

    const first = withFileLock(lockPath, async () => {
      order.push("first-enter");
      await new Promise((r) => setTimeout(r, 60));
      order.push("first-exit");
    });

    await new Promise((r) => setTimeout(r, 15));
    const second = withFileLock(lockPath, async () => {
      order.push("second-enter");
      order.push("second-exit");
    }, { pollMs: 10, timeoutMs: 2000 });

    await Promise.all([first, second]);
    expect(order).toEqual(["first-enter", "first-exit", "second-enter", "second-exit"]);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("times out when held past timeoutMs", async () => {
    const lockPath = join(sandbox, "held.lock");
    const handle = await acquireFileLock(lockPath, { pid: 12345, hostname: "local-a", isPidAlive: () => "alive" });
    try {
      await expect(
        acquireFileLock(lockPath, {
          pid: 12346,
          hostname: "local-a",
          isPidAlive: () => "alive",
          timeoutMs: 60,
          pollMs: 15,
        }),
      ).rejects.toThrow("file lock timeout");
    } finally {
      handle.release();
    }
  });

  it("never unlinks a lock whose nonce was replaced by another owner", async () => {
    const lockPath = join(sandbox, "nonce.lock");
    await withFileLock(lockPath, () => {
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999, hostname: "host-a", nonce: "foreign-nonce", createdAt: Date.now() }),
      );
    });
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).nonce).toBe("foreign-nonce");
  });

  it("keeps a lock reacquired between the final check and unlink", () => {
    const lockPath = join(sandbox, "release-race.lock");
    const holder = claimFence(lockPath, { pid: 4200, hostname: "host-a", isPidAlive: () => "alive" });
    const competitor = { pid: 4300, hostname: "host-a", nonce: "competitor-nonce", createdAt: Date.now() };
    const realUnlink = fs.unlinkSync;
    let injected = false;
    const spy = spyOn(fs, "unlinkSync").mockImplementation(((target: string) => {
      if (!injected) {
        injected = true;
        try { realUnlink(lockPath); } catch {}
        writeFileSync(lockPath, JSON.stringify(competitor));
      }
      return realUnlink(target);
    }) as any);
    try {
      expect(releaseFence(lockPath, holder.nonce, holder.ino)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(injected).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).nonce).toBe("competitor-nonce");
  });

  it("a stale handle release never moves the current holder's lock", () => {
    const lockPath = join(sandbox, "stale-handle.lock");
    const holderA = claimFence(lockPath, { pid: 4200, hostname: "host-a", isPidAlive: () => "alive" });
    const holderB = claimFence(lockPath, { pid: 4300, hostname: "host-a", isPidAlive: (pid) => (pid === 4200 ? "esrch" : "alive") });
    expect(JSON.parse(readFileSync(lockPath, "utf8")).nonce).toBe(holderB.nonce);

    const realReadFileSync = fs.readFileSync;
    let third: ReturnType<typeof claimFence> | undefined;
    const seen: boolean[] = [];
    let injected = false;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((target: any, ...args: any[]) => {
      if (!injected) {
        injected = true;
        seen.push(existsSync(lockPath));
        try {
          third = claimFence(lockPath, { pid: 4400, hostname: "host-a", isPidAlive: () => "alive" });
        } catch {}
      }
      return (realReadFileSync as any)(target, ...args);
    }) as any);
    try {
      expect(releaseFence(lockPath, holderA.nonce)).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([true]);
    expect(third).toBeUndefined();
    expect(releaseFence(lockPath, holderA.nonce, holderA.ino)).toBe(false);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).nonce).toBe(holderB.nonce);
  });

  it("reclaims stale lock ONLY on same hostname and ESRCH", async () => {
    const lockPath = join(sandbox, "esrch.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 44444, hostname: "host-a", nonce: "dead-nonce", createdAt: 1 }),
    );
    const handle = await acquireFileLock(lockPath, {
      pid: 55555,
      hostname: "host-a",
      isPidAlive: (pid) => (pid === 44444 ? "esrch" : "alive"),
      timeoutMs: 200,
    });
    try {
      expect(handle.pid).toBe(55555);
      const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
      expect(parsed.pid).toBe(55555);
      expect(parsed.nonce).toBe(handle.nonce);
    } finally {
      handle.release();
    }
    expect(existsSync(lockPath)).toBe(false);
  });

  it("refuses reclaim on EPERM or remote hostname even if lock is old", async () => {
    const epermLock = join(sandbox, "eperm.lock");
    writeFileSync(
      epermLock,
      JSON.stringify({ pid: 1111, hostname: "host-a", nonce: "root-owned", createdAt: 1 }),
    );
    await expect(
      acquireFileLock(epermLock, {
        pid: 2222,
        hostname: "host-a",
        isPidAlive: () => "eperm",
        timeoutMs: 60,
        pollMs: 15,
      }),
    ).rejects.toThrow("file lock timeout");
    expect(JSON.parse(readFileSync(epermLock, "utf8")).nonce).toBe("root-owned");

    const remoteLock = join(sandbox, "remote.lock");
    writeFileSync(
      remoteLock,
      JSON.stringify({ pid: 1111, hostname: "remote-box", nonce: "remote-nonce", createdAt: 1 }),
    );
    await expect(
      acquireFileLock(remoteLock, {
        pid: 2222,
        hostname: "host-a",
        isPidAlive: () => "esrch",
        timeoutMs: 60,
        pollMs: 15,
      }),
    ).rejects.toThrow("file lock timeout");
    expect(JSON.parse(readFileSync(remoteLock, "utf8")).nonce).toBe("remote-nonce");
  });

  it("supports single-shot claimFence / releaseFence and claimHerdrSpawn / releaseHerdrSpawn", () => {
    const fencePath = join(sandbox, "spawn.fence");
    const first = claimFence(fencePath, { pid: 100, hostname: "h1", isPidAlive: () => "alive" });
    expect(() => claimFence(fencePath, { pid: 101, hostname: "h1", isPidAlive: () => "alive" })).toThrow();
    expect(releaseFence(fencePath, "wrong-nonce")).toBe(false);
    expect(existsSync(fencePath)).toBe(true);
    expect(releaseFence(fencePath, first.nonce)).toBe(true);
    expect(existsSync(fencePath)).toBe(false);

    claimHerdrSpawn("spawn:peer-a");
    expect(() => claimHerdrSpawn("spawn:peer-a")).toThrow();
    releaseHerdrSpawn("spawn:peer-a");
    claimHerdrSpawn("spawn:peer-a");
    releaseHerdrSpawn("spawn:peer-a");
  });

  it("reserves peer turns with the portable fence when flock is unavailable", async () => {
    const originalWhich = Bun.which;
    Bun.which = ((bin: string) => (bin === "flock" ? null : originalWhich(bin))) as typeof Bun.which;
    try {
      const release = await reserveHerdrHandle("pane:reservation-test");
      try {
        await expect(reserveHerdrHandle("pane:reservation-test")).rejects.toThrow(
          "Peer turn already reserved; inspect the existing peer before retrying",
        );
      } finally {
        await release();
      }
      const next = await reserveHerdrHandle("pane:reservation-test");
      await next();

      const releaseState = await reserveHerdrHandle("github-pr:reservation-test", "state");
      try {
        await expect(reserveHerdrHandle("github-pr:reservation-test", "state")).rejects.toThrow(
          "Pull request watch is already reserved in this state directory",
        );
      } finally {
        await releaseState();
      }
    } finally {
      Bun.which = originalWhich;
    }
  });

  it.skipIf(!Bun.which("flock"))("keeps honoring an older flock holder of the same reservation", async () => {
    const identity = `${process.env.HERDR_SOCKET_PATH ?? "default"}:pane:legacy-flock-holder`;
    const lockPath = join(testState.stateDir, "peer-locks", createHash("sha256").update(identity).digest("hex"));
    mkdirSync(join(testState.stateDir, "peer-locks"), { recursive: true });
    const oldHolder = Bun.spawn(["flock", "--nonblock", lockPath, "sh", "-c", "printf ready; cat >/dev/null"], {
      stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    try {
      expect((await oldHolder.stdout.getReader().read()).done).toBe(false);
      await expect(reserveHerdrHandle("pane:legacy-flock-holder")).rejects.toThrow("Peer turn already reserved");
    } finally {
      oldHolder.stdin.end();
      await oldHolder.exited;
    }
    const release = await reserveHerdrHandle("pane:legacy-flock-holder");
    await release();
  });

  it("serializes concurrent stale-lock reclaim so second waiter never unlinks first waiter's live lock", async () => {
    const lockPath = join(sandbox, "race.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 90001, hostname: "host-a", nonce: "dead-race", createdAt: 1 }),
    );
    const alivePids = new Set<number>([1001, 1002]);
    let insideFirst = false;
    let overlapObserved = false;

    const first = withFileLock(
      lockPath,
      async () => {
        insideFirst = true;
        await new Promise((r) => setTimeout(r, 80));
        expect(existsSync(lockPath)).toBe(true);
        expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(1001);
        insideFirst = false;
      },
      { pid: 1001, hostname: "host-a", isPidAlive: (p) => (alivePids.has(p) ? "alive" : "esrch"), pollMs: 10 },
    );

    const second = withFileLock(
      lockPath,
      async () => {
        if (insideFirst) overlapObserved = true;
      },
      { pid: 1002, hostname: "host-a", isPidAlive: (p) => (alivePids.has(p) ? "alive" : "esrch"), pollMs: 10 },
    );

    await Promise.all([first, second]);
    expect(overlapObserved).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it("recovers 0-byte and corrupt lock files after corruptGraceMs", async () => {
    const emptyLock = join(sandbox, "empty.lock");
    writeFileSync(emptyLock, "");
    await expect(
      acquireFileLock(emptyLock, {
        pid: 7001,
        hostname: "host-a",
        corruptGraceMs: 5000,
        timeoutMs: 60,
        pollMs: 15,
      }),
    ).rejects.toThrow("file lock timeout");

    const old = new Date(Date.now() - 200);
    utimesSync(emptyLock, old, old);
    const recoveredEmpty = await acquireFileLock(emptyLock, {
      pid: 7002,
      hostname: "host-a",
      corruptGraceMs: 50,
      timeoutMs: 200,
    });
    recoveredEmpty.release();
    expect(existsSync(emptyLock)).toBe(false);

    const corruptLock = join(sandbox, "corrupt.lock");
    writeFileSync(corruptLock, "{truncated");
    utimesSync(corruptLock, old, old);
    const recoveredCorrupt = await acquireFileLock(corruptLock, {
      pid: 7003,
      hostname: "host-a",
      corruptGraceMs: 50,
      timeoutMs: 200,
    });
    recoveredCorrupt.release();
    expect(existsSync(corruptLock)).toBe(false);
  });
});
