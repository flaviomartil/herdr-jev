import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { claimFence, releaseFence } from "./file-lock.js";
import { resolveStateDir } from "./state-dir.js";

const claimedSpawnNonces = new Map<string, { nonce: string; ino: number }>();

function reservationPath(key: string, scope: "pane" | "state" = "pane") {
  const root = join(resolveStateDir(), "peer-locks");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const identity = scope === "state" ? JSON.stringify([scope, key]) : `${process.env.HERDR_SOCKET_PATH ?? "default"}:${key}`;
  return join(root, createHash("sha256").update(identity).digest("hex"));
}

export function claimHerdrSpawn(key: string) {
  const lockPath = `${reservationPath(key)}.dispatch`;
  const handle = claimFence(lockPath);
  claimedSpawnNonces.set(lockPath, { nonce: handle.nonce, ino: handle.ino });
}

export function releaseHerdrSpawn(key: string) {
  const lockPath = `${reservationPath(key)}.dispatch`;
  const entry = claimedSpawnNonces.get(lockPath);
  if (!entry) return;
  releaseFence(lockPath, entry.nonce, entry.ino);
  claimedSpawnNonces.delete(lockPath);
}

function alreadyReserved(scope: "pane" | "state"): string {
  return scope === "state"
    ? "Pull request watch is already reserved in this state directory"
    : "Peer turn already reserved; inspect the existing peer before retrying";
}

export async function reserveHerdrHandle(key: string, scope: "pane" | "state" = "pane") {
  const lockPath = reservationPath(key, scope);
  // Keep flock where it exists: an older CLI holds this same path through flock,
  // while the fence cannot see that holder. Without flock (macOS, Windows) the
  // older CLI could never reserve the path, so the portable fence is safe.
  if (Bun.which("flock")) {
    const reservation = Bun.spawn(["flock", "--nonblock", lockPath, "sh", "-c", "printf ready; cat >/dev/null"], {
      stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    const ready = await reservation.stdout.getReader().read();
    if (ready.done) {
      reservation.stdin.end();
      await reservation.exited;
      throw new Error(alreadyReserved(scope));
    }
    return async () => { reservation.stdin.end(); await reservation.exited; };
  }
  let handle: ReturnType<typeof claimFence>;
  try {
    handle = claimFence(lockPath);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST") {
      throw new Error(alreadyReserved(scope));
    }
    throw error;
  }
  return async () => { handle.release(); };
}
