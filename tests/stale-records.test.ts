import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { buildAgentsView, buildAgentsViewDetailed, createServerAccess, formatAgentsTable, probeRecheckDelayMs, type GitRunner } from "../src/herdr/agents.js";
import { applyAgentsPrune, describeAgentsPrune, planAgentsPrune } from "../src/herdr/agents-prune.js";
import type { HerdrClient } from "../src/herdr/client.js";
import { gridStatePath, launchStageInHerdr, readGridWorkerRecords, updateGridWorkers, writeGridWorkers, type GridWorkerRecord } from "../src/herdr/launcher.js";
import { currentServerIdentity, readSocketInstance, serverInstanceState, type HerdrServerIdentity, type SocketInstance, type SocketProbeResult } from "../src/herdr/server-identity.js";
import { classifyRecord, observeQuiet, STALE_AFTER_MS, type ListingSource, type PaneListing, type ServerAccess } from "../src/herdr/stale-records.js";
import { localBackend } from "../src/harness/backend/local/index.js";
import { assertNoRealHomeStateLeaks, createTempHome, createTestStateDir, homeEnv, writeFakeBin } from "./helpers.js";

const REPO_DIR = resolve(import.meta.dir, "..");
const HOUR_MS = 60 * 60 * 1000;

let testEnv: { stateDir: string; cleanup: () => void };
let sandbox: string;

beforeEach(() => {
  testEnv = createTestStateDir();
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "stale-records-")));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
  testEnv.cleanup();
  assertNoRealHomeStateLeaks();
});

function socketFile(name = "herdr.sock"): string {
  const path = join(sandbox, name);
  writeFileSync(path, "");
  return path;
}

function identityOf(path: string): HerdrServerIdentity {
  return currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: path })!;
}

const oldServer = (path: string): HerdrServerIdentity => ({ socket: path, instance: "1:1" });

const listingOf = (...paneIds: string[]): PaneListing => ({ scope: "all", panes: paneIds.map((paneId) => ({ paneId })) });

function sourceAt(socket: string | null): () => ListingSource | null {
  return () => {
    if (!socket) return null;
    const found = readSocketInstance(socket);
    return found.kind === "present" && !found.weak ? { socket, instance: found.instance } : null;
  };
}

const listingFrom = (socket: string, ...paneIds: string[]): PaneListing => ({ ...listingOf(...paneIds), source: sourceAt(socket)() });

const clientListing = (...paneIds: string[]): HerdrClient => ({
  listPanes: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { panes: paneIds.map((pane_id) => ({ pane_id })) } }) }),
}) as unknown as HerdrClient;

const failingClient = (): HerdrClient => ({
  listPanes: async () => ({ ok: false, code: 1, stderr: "server not running", stdout: "" }),
}) as unknown as HerdrClient;

function accessFor(overrides: Partial<ServerAccess> = {}): ServerAccess {
  return createServerAccess({ ...process.env }, { listingSource: () => null, listAt: async () => null, probe: async () => "unknown", settle: async () => {}, ...overrides });
}

function probeSequence(...results: SocketProbeResult[]): { probe: (socket: string) => Promise<SocketProbeResult>; calls: () => number } {
  let calls = 0;
  return { probe: async () => results[Math.min(calls++, results.length - 1)]!, calls: () => calls };
}

function ageGridFile(callerPaneId: string, hours: number): void {
  const when = new Date(Date.now() - hours * HOUR_MS);
  utimesSync(gridStatePath(callerPaneId, testEnv.stateDir), when, when);
}

describe("server identity", () => {
  test("is the real path of the socket plus the instance of the socket file", () => {
    const path = socketFile();
    const identity = identityOf(path);
    expect(identity.socket).toBe(path);
    expect(identity.instance).toMatch(/^\d+:\d+$/);
    expect(serverInstanceState(identity)).toBe("same");
  });

  test("records the target of a symlinked socket, not the link", () => {
    const target = socketFile("a.sock");
    const link = join(sandbox, "link.sock");
    try {
      symlinkSync(target, link);
    } catch {
      return;
    }
    const identity = currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: link })!;
    expect(identity.socket).toBe(target);
    const other = socketFile("b.sock");
    unlinkSync(link);
    symlinkSync(other, link);
    expect(currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: link })!.socket).toBe(other);
    expect(serverInstanceState(identity)).toBe("same");
  });

  test("is absent when the socket does not exist or cannot be resolved", () => {
    expect(currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: join(sandbox, "missing.sock") })).toBeNull();
    expect(currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: undefined })).toBeNull();
  });

  test("is absent when the socket cannot be inspected or has no usable inode", () => {
    const path = socketFile();
    const env = { ...process.env, HERDR_SOCKET_PATH: path };
    const unreadable = (): SocketInstance => ({ kind: "unknown" });
    const vanished = (): SocketInstance => ({ kind: "absent" });
    expect(currentServerIdentity(env, unreadable)).toBeNull();
    expect(currentServerIdentity(env, vanished)).toBeNull();
    expect(currentServerIdentity(env, readSocketInstance, () => { throw new Error("ELOOP"); })).toBeNull();
  });

  test("is marked weak when the instance falls back to the change time", () => {
    const path = socketFile();
    const weak = currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: path }, () => ({ kind: "present", instance: "5:9", weak: true }));
    expect(weak).toEqual({ socket: path, instance: "5:9", weak: true });
    expect(identityOf(path).weak).toBeUndefined();
  });

  test("tells a replaced instance from a removed one and never trusts a weak reading", () => {
    const path = socketFile();
    expect(serverInstanceState(oldServer(path))).toBe("replaced");
    expect(serverInstanceState({ ...oldServer(path), weak: true })).toBe("unknown");
    expect(serverInstanceState(oldServer(path), () => ({ kind: "present", instance: "1:1", weak: true }))).toBe("unknown");
    rmSync(path);
    expect(serverInstanceState(oldServer(path))).toBe("gone");
    expect(readSocketInstance(path)).toEqual({ kind: "absent" });
  });

  test("treats a socket it cannot stat for another reason as unknown", () => {
    expect(serverInstanceState(oldServer(join(sandbox, "x.sock")), () => ({ kind: "unknown" }))).toBe("unknown");
  });
});

describe("classifyRecord", () => {
  const unreachable = accessFor();

  test("a pane that is listed is alive even when its server identity no longer matches", async () => {
    const path = socketFile();
    expect(await classifyRecord({ paneId: "w1:p2", server: oldServer(path) }, listingOf("w1:p2"), unreachable)).toEqual({ kind: "alive" });
  });

  test("a pane that moved keeps its record alive through its terminal id", async () => {
    const listing: PaneListing = { scope: "all", panes: [{ paneId: "w1:p9", terminalId: "term-1" }] };
    expect(await classifyRecord({ paneId: "w1:p2", terminalId: "term-1", server: oldServer(socketFile()) }, listing, unreachable)).toEqual({ kind: "alive" });
  });

  test("a legacy record without identity is never dead", async () => {
    expect((await classifyRecord({ paneId: "w1:p2" }, listingOf("w9:p1"), unreachable, { fileAgeMs: 99 * HOUR_MS })).kind).not.toBe("dead");
    expect(await classifyRecord({ paneId: "w1:p2" }, null, unreachable, { fileAgeMs: 99 * HOUR_MS })).toEqual({ kind: "legacy" });
  });

  test("a legacy record is stale only when the listing is server-wide, lacks its pane and terminal, and its file has been idle for over 24 hours", async () => {
    const idle = { fileAgeMs: STALE_AFTER_MS + 1 };
    expect(await classifyRecord({ paneId: "w1:p2" }, listingOf("w9:p1"), unreachable, idle)).toEqual({ kind: "stale" });
    expect(await classifyRecord({ paneId: "w1:p2" }, listingOf("w9:p1"), unreachable, { fileAgeMs: STALE_AFTER_MS })).toEqual({ kind: "legacy" });
    expect(await classifyRecord({ paneId: "w1:p2" }, listingOf("w9:p1"), unreachable, { fileAgeMs: HOUR_MS })).toEqual({ kind: "legacy" });
    expect(await classifyRecord({ paneId: "w1:p2" }, listingOf("w9:p1"), unreachable, { fileAgeMs: null })).toEqual({ kind: "legacy" });
    expect(await classifyRecord({ paneId: "w1:p2" }, listingOf("w9:p1"), unreachable)).toEqual({ kind: "legacy" });
    expect(await classifyRecord({ paneId: "w1:p2" }, listingOf("w1:p2"), unreachable, idle)).toEqual({ kind: "alive" });
    expect(await classifyRecord({ paneId: "w1:p2", terminalId: "term-1" }, { scope: "all", panes: [{ paneId: "w1:p9", terminalId: "term-1" }] }, unreachable, idle)).toEqual({ kind: "alive" });
    expect(await classifyRecord({ paneId: "w1:p2" }, { scope: "tab", panes: [{ paneId: "w9:p1" }] }, unreachable, idle)).toEqual({ kind: "legacy" });
    expect(await classifyRecord({ paneId: "w1:p2" }, null, unreachable, idle)).toEqual({ kind: "legacy" });
  });

  test("a server that is replaced, with the pane missing from the listing of that same server, is dead", async () => {
    const path = socketFile();
    expect(await classifyRecord({ paneId: "w1:p2", server: oldServer(path) }, listingFrom(path, "w9:p1"), unreachable)).toEqual({ kind: "dead", server: oldServer(path), serverState: "replaced" });
  });

  test("is not dead while the server that created it is still the one at its socket", async () => {
    const path = socketFile();
    expect(await classifyRecord({ paneId: "w1:p2", server: identityOf(path) }, listingFrom(path, "w9:p1"), unreachable)).toEqual({ kind: "unverifiable", reason: "server_still_present" });
  });

  test("is not dead when the socket cannot be inspected", async () => {
    const path = socketFile();
    const access = accessFor({ readInstance: () => ({ kind: "unknown" }) });
    expect(await classifyRecord({ paneId: "w1:p2", server: oldServer(path) }, listingFrom(path, "w9:p1"), access)).toEqual({ kind: "unverifiable", reason: "other_server_unreachable" });
  });

  test("is not dead without a server-wide listing", async () => {
    const record = { paneId: "w1:p2", server: oldServer(socketFile()) };
    expect(await classifyRecord(record, null, unreachable)).toEqual({ kind: "unverifiable", reason: "no_server_listing" });
    expect(await classifyRecord(record, { scope: "tab", panes: [{ paneId: "w9:p1" }] }, unreachable)).toEqual({ kind: "unverifiable", reason: "no_server_listing" });
  });

  test("a weak identity is never used to call a record dead", async () => {
    const path = socketFile();
    const record = { paneId: "w1:p2", server: { ...oldServer(path), weak: true as const } };
    expect(await classifyRecord(record, listingFrom(path, "w9:p1"), unreachable)).toEqual({ kind: "unverifiable", reason: "weak_identity" });
    expect(await classifyRecord(record, listingOf("w9:p1"), accessFor({ probe: async () => "nothing_listening" }))).toEqual({ kind: "unverifiable", reason: "weak_identity" });
  });

  describe("a record of server A seen from the listing of server B", () => {
    const record = (socket: string): GridWorkerRecord => ({ paneId: "wA:p2", server: oldServer(socket) });

    test("is never dead while something still listens at the socket of A", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      for (const probe of ["listening", "unknown"] as const) {
        expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), accessFor({ listingSource: sourceAt(b), probe: async () => probe }))).toEqual({ kind: "unverifiable", reason: "other_server_unreachable" });
      }
    });

    test("is never dead after a handoff that recreated the socket of A and kept the pane", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const access = accessFor({ listingSource: sourceAt(b), listAt: async (socket) => (socket === a ? listingOf("wA:p2") : null) });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), access)).toEqual({ kind: "alive" });
    });

    test("is dead when the listing of A itself lacks the pane and A was replaced", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const access = accessFor({ listingSource: sourceAt(b), listAt: async () => listingOf("wA:p9") });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), access)).toEqual({ kind: "dead", server: oldServer(a), serverState: "replaced" });
    });

    test("is kept when the listing of A lacks the pane but A is still the same instance", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const server = identityOf(a);
      const access = accessFor({ listingSource: sourceAt(b), listAt: async () => listingOf("wA:p9") });
      expect(await classifyRecord({ paneId: "wA:p2", server }, listingFrom(b, "wB:p1"), access)).toEqual({ kind: "unverifiable", reason: "server_still_present" });
    });

    test("is dead only when nothing listens at the recorded socket path", async () => {
      const a = join(sandbox, "gone-a.sock");
      const b = socketFile("b.sock");
      const access = accessFor({ listingSource: sourceAt(b), probe: async (socket) => (socket === a ? "nothing_listening" : "listening") });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), access)).toEqual({ kind: "dead", server: oldServer(a), serverState: "gone" });
    });

    test("is dead only after the socket was seen without a listener twice, a pause apart", async () => {
      const a = join(sandbox, "gone-a.sock");
      const b = socketFile("b.sock");
      const sequence = probeSequence("nothing_listening", "nothing_listening");
      let pauses = 0;
      const access = accessFor({ listingSource: sourceAt(b), probe: sequence.probe, settle: async () => { pauses += 1; } });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), access)).toEqual({ kind: "dead", server: oldServer(a), serverState: "gone" });
      expect(sequence.calls()).toBe(2);
      expect(pauses).toBe(1);
    });

    test("does not pause or call the record dead when the first probe already finds a listener", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const sequence = probeSequence("listening", "nothing_listening");
      let pauses = 0;
      const access = accessFor({ listingSource: sourceAt(b), probe: sequence.probe, settle: async () => { pauses += 1; } });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), access)).toEqual({ kind: "unverifiable", reason: "other_server_unreachable" });
      expect(sequence.calls()).toBe(1);
      expect(pauses).toBe(0);
    });

    test("a socket that comes back during a handoff is reclassified: the pane survived", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const sequence = probeSequence("nothing_listening", "listening");
      const asked: boolean[] = [];
      const access = accessFor({ listingSource: sourceAt(b), probe: sequence.probe, listAt: async (_socket, fresh) => { asked.push(!!fresh); return fresh ? listingOf("wA:p2") : null; } });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), access)).toEqual({ kind: "alive" });
      expect(asked).toEqual([false, true]);
    });

    test("a socket that comes back without the pane is judged by the new listing and instance", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const come = (probe: ReturnType<typeof probeSequence>) => accessFor({ listingSource: sourceAt(b), probe: probe.probe, listAt: async (_socket, fresh) => (fresh ? listingOf("wA:p9") : null) });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), come(probeSequence("nothing_listening", "listening")))).toEqual({ kind: "dead", server: oldServer(a), serverState: "replaced" });
      expect(await classifyRecord({ paneId: "wA:p2", server: identityOf(a) }, listingFrom(b, "wB:p1"), come(probeSequence("nothing_listening", "listening")))).toEqual({ kind: "unverifiable", reason: "server_still_present" });
    });

    test("a socket that comes back but cannot be listed is kept", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const access = accessFor({ listingSource: sourceAt(b), probe: probeSequence("nothing_listening", "unknown").probe });
      expect(await classifyRecord(record(a), listingFrom(b, "wB:p1"), access)).toEqual({ kind: "unverifiable", reason: "other_server_unreachable" });
    });

    test("a socket symlink that now points at another server does not make the record dead", async () => {
      const a = socketFile("a.sock");
      const b = socketFile("b.sock");
      const link = join(sandbox, "link.sock");
      try {
        symlinkSync(a, link);
      } catch {
        return;
      }
      const server = currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: link })!;
      unlinkSync(link);
      symlinkSync(b, link);
      const access = createServerAccess({ ...process.env, HERDR_SOCKET_PATH: link }, { listAt: async () => null, probe: async () => "listening" });
      expect(access.listingSource()?.socket).toBe(b);
      expect(await classifyRecord({ paneId: "wA:p2", server }, listingFrom(b, "wB:p1"), access)).toEqual({ kind: "unverifiable", reason: "other_server_unreachable" });
    });
  });
});

describe("observing that nothing listens at a socket", () => {
  test("needs two observations with a pause between them", async () => {
    const order: string[] = [];
    const access = { probe: async () => { order.push("probe"); return "nothing_listening" as const; }, settle: async () => { order.push("pause"); } };
    expect(await observeQuiet(access, "x.sock")).toBe("quiet");
    expect(order).toEqual(["probe", "pause", "probe"]);
  });

  test("reports a listener that appears during the pause", async () => {
    expect(await observeQuiet({ ...probeSequence("nothing_listening", "listening"), settle: async () => {} }, "x.sock")).toBe("stirred");
    expect(await observeQuiet({ ...probeSequence("unknown"), settle: async () => {} }, "x.sock")).toBe("other");
  });

  test("is observed once per socket however many records share it", async () => {
    const sequence = probeSequence("nothing_listening");
    let pauses = 0;
    const access = createServerAccess({ ...process.env }, { listingSource: sourceAt(null), probe: sequence.probe, settle: async () => { pauses += 1; } });
    const record = (paneId: string) => ({ paneId, server: oldServer(join(sandbox, "old.sock")) });
    const verdicts = await Promise.all(["w:p1", "w:p2", "w:p3"].map((paneId) => classifyRecord(record(paneId), listingOf("w9:p1"), access)));
    expect(verdicts.map((verdict) => verdict.kind)).toEqual(["dead", "dead", "dead"]);
    expect(pauses).toBe(1);
    expect(sequence.calls()).toBe(2);
  });

  test("pauses for one second unless HERDR_JEV_PROBE_RECHECK_MS says otherwise", () => {
    expect(probeRecheckDelayMs({})).toBe(1000);
    expect(probeRecheckDelayMs({ HERDR_JEV_PROBE_RECHECK_MS: "0" })).toBe(0);
    expect(probeRecheckDelayMs({ HERDR_JEV_PROBE_RECHECK_MS: "250" })).toBe(250);
    expect(probeRecheckDelayMs({ HERDR_JEV_PROBE_RECHECK_MS: "soon" })).toBe(1000);
    expect(probeRecheckDelayMs({ HERDR_JEV_PROBE_RECHECK_MS: "-5" })).toBe(1000);
    expect(probeRecheckDelayMs({ HERDR_JEV_PROBE_RECHECK_MS: "999999999" })).toBe(30000);
  });
});

describe("a listing is only trusted for the socket and instance it came from", () => {
  const stepping = (...values: Array<ListingSource | null>) => {
    let calls = 0;
    return { source: () => values[Math.min(calls++, values.length - 1)]!, calls: () => calls };
  };
  const clientSequence = (...lists: string[][]) => {
    let calls = 0;
    const client = {
      listPanes: async () => {
        const ids = lists[Math.min(calls++, lists.length - 1)]!;
        return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { panes: ids.map((pane_id) => ({ pane_id })) } }) };
      },
    } as unknown as HerdrClient;
    return { client, calls: () => calls };
  };

  test("a listing of B says nothing about a record of A, whatever the configured socket leads to now", async () => {
    const a = socketFile("a.sock");
    const b = socketFile("b.sock");
    const asked: string[] = [];
    const access = accessFor({ listingSource: sourceAt(a), listAt: async (socket) => { asked.push(socket); return listingOf("wA:p2"); } });
    const verdict = await classifyRecord({ paneId: "wA:p2", server: oldServer(a) }, listingFrom(b, "wB:p1"), access);
    expect(verdict).toEqual({ kind: "alive" });
    expect(asked).toEqual([a]);
  });

  test("a listing from the recorded socket is not trusted once that socket holds another instance", async () => {
    const a = socketFile("a.sock");
    const stale: PaneListing = { ...listingOf("wB:p1"), source: { socket: a, instance: "9:9" } };
    const access = accessFor({ listAt: async () => listingOf("wA:p2") });
    expect(await classifyRecord({ paneId: "wA:p2", server: oldServer(a) }, stale, access)).toEqual({ kind: "alive" });
    expect(await classifyRecord({ paneId: "wA:p2", server: oldServer(a) }, stale, accessFor())).toEqual({ kind: "unverifiable", reason: "other_server_unreachable" });
  });

  test("a listing without a known source is only good for finding a pane alive", async () => {
    const a = socketFile("a.sock");
    expect(await classifyRecord({ paneId: "wA:p2", server: oldServer(a) }, listingOf("wA:p2"), accessFor())).toEqual({ kind: "alive" });
    expect(await classifyRecord({ paneId: "wA:p2", server: oldServer(a) }, listingOf("wB:p1"), accessFor())).toEqual({ kind: "unverifiable", reason: "other_server_unreachable" });
  });

  test("prune fetches the listing again when the socket changes while it is being read, and trusts only the stable one", async () => {
    const a = socketFile("a.sock");
    const b = socketFile("b.sock");
    writeGridWorkers("wA:p1", [{ paneId: "wA:p2", handle: "on-a", server: oldServer(a) }], testEnv.stateDir);
    const steps = stepping(sourceAt(b)()!, sourceAt(a)()!, sourceAt(a)()!, sourceAt(a)()!);
    const sequence = clientSequence(["wB:p1"], ["wA:p2"]);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: sequence.client, access: accessFor({ listingSource: steps.source, probe: async () => "listening" }) });
    expect(sequence.calls()).toBe(2);
    expect(plan).toMatchObject({ listing: "available", alive: 1, unverifiable: 0 });
    expect(plan.dead).toEqual([]);
  });

  test("prune drops a listing whose socket changes twice and removes nothing", async () => {
    const a = socketFile("a.sock");
    const b = socketFile("b.sock");
    const worker = localBackend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: sandbox, branch: "main", forkSha: null,
      pane: "wA:p2", handle: "on-a", objectiveDigest: createHash("sha256").update("swap").digest("hex") })!;
    writeGridWorkers("wA:p1", [{ paneId: "wA:p2", handle: "on-a", cwd: sandbox, runId: worker.id, server: oldServer(a) }], testEnv.stateDir);
    const before = snapshot();
    const steps = stepping(sourceAt(b)()!, sourceAt(a)()!, sourceAt(b)()!, sourceAt(a)()!);
    const sequence = clientSequence(["wB:p1"]);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: sequence.client, access: accessFor({ listingSource: steps.source, probe: async () => "nothing_listening" }) });
    expect(sequence.calls()).toBe(2);
    expect(plan.listing).toBe("unavailable");
    expect(plan.dead).toEqual([]);
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(localBackend.list({ limit: 100, kind: "all" })?.find((run) => run.id === worker.id)?.stages?.[0]?.state).toBe("working");
  });

  test("the agents view does not hide a record when the socket changes twice while it is listed", async () => {
    const a = socketFile("a.sock");
    const b = socketFile("b.sock");
    writeGridWorkers("wA:p1", [{ paneId: "wA:p2", handle: "on-a", server: oldServer(a) }], testEnv.stateDir);
    const steps = stepping(sourceAt(b)()!, sourceAt(a)()!, sourceAt(b)()!, sourceAt(a)()!);
    const { groups, hiddenDead } = await buildAgentsViewDetailed(undefined, {
      stateDir: testEnv.stateDir, git: async () => ({ ok: false, stdout: "", stderr: "" }), client: clientListing("wB:p1"), overviewData: [], runs: [], harnessRuns: [],
      access: accessFor({ listingSource: steps.source, probe: async () => "nothing_listening" }),
    });
    expect(groups.flatMap((group) => group.rows.map((row) => row.handle))).toEqual(["on-a"]);
    expect(hiddenDead).toBe(0);
  });
});

describe("worker records carry the server identity", () => {
  test("survives writing and reading the grid file", () => {
    const server = oldServer(join(sandbox, "any.sock"));
    writeGridWorkers("caller-1", [{ paneId: "w1:p2", handle: "h", server }], testEnv.stateDir);
    expect(readGridWorkerRecords("caller-1", testEnv.stateDir)[0]!.server).toEqual(server);
    updateGridWorkers("caller-1", (records) => records.map((record) => ({ ...record, branch: "main" })), testEnv.stateDir);
    expect(readGridWorkerRecords("caller-1", testEnv.stateDir)[0]!.server).toEqual(server);
  });

  test("ignores a malformed server field and reads a legacy file without one", () => {
    writeGridWorkers("caller-1", [{ paneId: "w1:p2" }], testEnv.stateDir);
    const path = gridStatePath("caller-1", testEnv.stateDir);
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.workers[0].server = { socket: 7, instance: "" };
    writeFileSync(path, JSON.stringify(file));
    expect(readGridWorkerRecords("caller-1", testEnv.stateDir)[0]!.server).toBeUndefined();
  });

  test("a new worker records the identity of the server its pane was created on", async () => {
    const path = socketFile();
    const saved = { socket: process.env.HERDR_SOCKET_PATH, env: process.env.HERDR_ENV };
    process.env.HERDR_SOCKET_PATH = path;
    process.env.HERDR_ENV = "1";
    try {
      const last = new Map<string, string>();
      const herdr = {
        splitCurrent: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { pane: { pane_id: "w-1" } } }) }),
        startAgent: async () => ({ ok: true, code: 0, stderr: "", stdout: "" }),
        prompt: async (input: { target: string; text: string }) => { last.set(input.target, input.text); return { ok: true, code: 0, stderr: "", stdout: "" }; },
        waitFor: async () => ({ ok: true, code: 0, stderr: "", stdout: "done" }),
        readAgent: async (target: string) => ({ ok: true, code: 0, stderr: "", stdout: last.get(target) ?? "❯ " }),
        getAgent: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { agent: { agent_status: "idle" } } }) }),
        closePane: async () => ({ ok: true, code: 0, stderr: "", stdout: "" }),
        notify: async () => ({ ok: true, code: 0, stderr: "", stdout: "" }),
        reportSpawn: async () => ({ ok: true, code: 0, stderr: "", stdout: "" }),
        paneLayout: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { layout: { area: { x: 0, y: 0, width: 200, height: 50 }, panes: [{ pane_id: "caller-A", rect: { x: 0, y: 0, width: 100, height: 50 } }] } } }) }),
      } as unknown as HerdrClient;
      const res = await launchStageInHerdr({ client: "claude", stage: { role: "implementer", model: "sonnet-5", effort: "high", extraFlags: [], description: "synthetic" }, handoffPrompt: "task", herdr, agentName: "peer-id", sourcePaneId: "caller-A", cwd: sandbox });
      expect(res.ok).toBe(true);
      expect(readGridWorkerRecords("caller-A").find((record) => record.paneId === "w-1")?.server).toEqual(identityOf(path));
    } finally {
      if (saved.socket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = saved.socket;
      if (saved.env === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = saved.env;
    }
  });
  test("a new worker has no server field when the socket cannot be inspected", async () => {
    const saved = { socket: process.env.HERDR_SOCKET_PATH, env: process.env.HERDR_ENV };
    process.env.HERDR_SOCKET_PATH = join(sandbox, "missing.sock");
    process.env.HERDR_ENV = "1";
    try {
      const last = new Map<string, string>();
      const ok = { ok: true, code: 0, stderr: "", stdout: "" };
      const herdr = {
        splitCurrent: async () => ({ ...ok, stdout: JSON.stringify({ result: { pane: { pane_id: "w-1" } } }) }),
        startAgent: async () => ok,
        prompt: async (input: { target: string; text: string }) => { last.set(input.target, input.text); return ok; },
        waitFor: async () => ({ ...ok, stdout: "done" }),
        readAgent: async (target: string) => ({ ...ok, stdout: last.get(target) ?? "❯ " }),
        getAgent: async () => ({ ...ok, stdout: JSON.stringify({ result: { agent: { agent_status: "idle" } } }) }),
        closePane: async () => ok,
        notify: async () => ok,
        reportSpawn: async () => ok,
        paneLayout: async () => ({ ...ok, stdout: JSON.stringify({ result: { layout: { area: { x: 0, y: 0, width: 200, height: 50 }, panes: [{ pane_id: "caller-A", rect: { x: 0, y: 0, width: 100, height: 50 } }] } } }) }),
      } as unknown as HerdrClient;
      const res = await launchStageInHerdr({ client: "claude", stage: { role: "implementer", model: "sonnet-5", effort: "high", extraFlags: [], description: "synthetic" }, handoffPrompt: "task", herdr, agentName: "peer-id", sourcePaneId: "caller-A", cwd: sandbox });
      expect(res.ok).toBe(true);
      const record = readGridWorkerRecords("caller-A").find((item) => item.paneId === "w-1");
      expect(record).toBeDefined();
      expect(record?.server).toBeUndefined();
    } finally {
      if (saved.socket === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = saved.socket;
      if (saved.env === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = saved.env;
    }
  });
});

function seedState(): { live: GridWorkerRecord; dead: GridWorkerRecord; legacy: GridWorkerRecord; same: GridWorkerRecord; current: HerdrServerIdentity; old: HerdrServerIdentity } {
  const current = identityOf(socketFile("current.sock"));
  const old = oldServer(join(sandbox, "old.sock"));
  const live = { paneId: "wL:p2", handle: "live", server: old };
  const dead = { paneId: "wD:p2", handle: "dead", server: old };
  const legacy = { paneId: "wG:p2", handle: "legacy" };
  const same = { paneId: "wS:p2", handle: "same", server: current };
  writeGridWorkers("wL:p1", [live], testEnv.stateDir);
  writeGridWorkers("wD:p1", [dead], testEnv.stateDir);
  writeGridWorkers("wG:p1", [legacy], testEnv.stateDir);
  writeGridWorkers("wS:p1", [same], testEnv.stateDir);
  return { live, dead, legacy, same, current, old };
}

const nothingListensAtOld = (socket: string) => Promise.resolve(socket.endsWith("old.sock") ? "nothing_listening" as const : "listening" as const);
const accessAt = (currentSocket: string | null) => accessFor({ listingSource: sourceAt(currentSocket), probe: nothingListensAtOld });

const gridFileNames = () => readdirSync(join(testEnv.stateDir, "grid")).filter((name) => name.endsWith(".json")).sort();
const snapshot = () => Object.fromEntries(gridFileNames().map((name) => [name, readFileSync(join(testEnv.stateDir, "grid", name), "utf8")]));

describe("agents prune", () => {
  test("dry run lists what would go and changes nothing", async () => {
    const seeded = seedState();
    const before = snapshot();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wL:p2", "x:p1"), access: accessAt(seeded.current.socket) });
    expect(plan.dead.map((candidate) => candidate.record.paneId)).toEqual(["wD:p2"]);
    expect(plan).toMatchObject({ listing: "available", alive: 1, legacy: 1, unverifiable: 1 });
    expect(describeAgentsPrune(plan)).toContain("wD:p2");
    expect(describeAgentsPrune(plan)).toContain("Nothing was removed");
    expect(snapshot()).toEqual(before);
  });

  test("apply removes only the provably dead record", async () => {
    const seeded = seedState();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wL:p2"), access: accessAt(seeded.current.socket) });
    const result = applyAgentsPrune(plan, testEnv.stateDir);
    expect(result.removed.map((record) => record.paneId)).toEqual(["wD:p2"]);
    expect(result.failures).toEqual([]);
    expect(gridFileNames()).toEqual(["wG_p1.json", "wL_p1.json", "wS_p1.json"]);
    expect(readGridWorkerRecords("wL:p1", testEnv.stateDir)[0]).toMatchObject({ paneId: seeded.live.paneId, handle: "live" });
    expect(readGridWorkerRecords("wG:p1", testEnv.stateDir)[0]).toMatchObject({ paneId: seeded.legacy.paneId });
    expect(readGridWorkerRecords("wS:p1", testEnv.stateDir)[0]).toMatchObject({ paneId: seeded.same.paneId });
  });

  test("a live record is never removed, whatever the identity it carries", async () => {
    const old = oldServer(join(sandbox, "old.sock"));
    writeGridWorkers("wL:p1", [{ paneId: "wL:p2", server: old }, { paneId: "wL:p3", terminalId: "term-3", server: old }], testEnv.stateDir);
    const client = {
      listPanes: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { panes: [{ pane_id: "wL:p2" }, { pane_id: "wL:p9", terminal_id: "term-3" }] } }) }),
    } as unknown as HerdrClient;
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client, access: accessAt(null) });
    expect(plan.dead).toEqual([]);
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toEqual([]);
    expect(readGridWorkerRecords("wL:p1", testEnv.stateDir).map((record) => record.paneId)).toEqual(["wL:p2", "wL:p3"]);
  });

  test("a record from a previous Herdr server is removed once its pane does not exist and nothing listens at its socket", async () => {
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1"), access: accessAt(null) });
    expect(plan.dead).toHaveLength(1);
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toHaveLength(1);
    expect(gridFileNames()).toEqual([]);
  });

  test("a record of another Herdr server is never removed on the strength of this server's listing", async () => {
    const a = socketFile("a.sock");
    const b = socketFile("b.sock");
    writeGridWorkers("wA:p1", [{ paneId: "wA:p2", handle: "alive-on-a", server: oldServer(a) }], testEnv.stateDir);
    const before = snapshot();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wB:p1"), access: accessFor({ listingSource: sourceAt(b), probe: async () => "listening" }) });
    expect(plan.dead).toEqual([]);
    expect(plan.unverifiable).toBe(1);
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test("a legacy record without identity is never removed, stale or not", async () => {
    writeGridWorkers("wG:p1", [{ paneId: "wG:p2" }, { paneId: "wG:p3" }], testEnv.stateDir);
    ageGridFile("wG:p1", 72);
    const before = snapshot();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1"), access: accessAt(null) });
    expect(plan).toMatchObject({ dead: [], legacy: 2 });
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test("proves nothing when Herdr gives no server-wide listing", async () => {
    const seeded = seedState();
    const before = snapshot();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: failingClient(), access: accessAt(seeded.current.socket) });
    expect(plan.listing).toBe("unavailable");
    expect(plan.dead).toEqual([]);
    expect(describeAgentsPrune(plan)).toContain("nothing can be proven dead");
    applyAgentsPrune(plan, testEnv.stateDir);
    expect(snapshot()).toEqual(before);
  });

  test("does not remove a record that was replaced by a newer one after the plan, nor close its run", async () => {
    const worker = localBackend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: sandbox, branch: "main", forkSha: null,
      pane: "wD:p2", handle: "dead", objectiveDigest: createHash("sha256").update("replaced").digest("hex") })!;
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", cwd: sandbox, runId: worker.id, server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1"), access: accessAt(null) });
    const fresh = identityOf(socketFile("fresh.sock"));
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", cwd: sandbox, runId: worker.id, server: fresh }], testEnv.stateDir);
    expect(applyAgentsPrune(plan, testEnv.stateDir)).toMatchObject({ removed: [], settlements: [] });
    expect(readGridWorkerRecords("wD:p1", testEnv.stateDir)[0]!.server).toEqual(fresh);
    expect(localBackend.list({ limit: 100, kind: "all" })?.find((run) => run.id === worker.id)?.stages?.[0]?.state).toBe("working");
  });

  test("closes the run only after the record is gone, and keeps the record to retry when the run cannot be closed", async () => {
    const missingRun = "11111111-1111-4111-8111-111111111111";
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", cwd: sandbox, runId: missingRun, server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1"), access: accessAt(null) });
    const result = applyAgentsPrune(plan, testEnv.stateDir);
    expect(result.removed).toEqual([]);
    expect(result.settlements).toEqual([{ paneId: "wD:p2", runId: missingRun, settled: false }]);
    expect(readGridWorkerRecords("wD:p1", testEnv.stateDir)[0]).toMatchObject({ paneId: "wD:p2", runId: missingRun, settleAttempts: 1 });
  });

  test("a record that could not be removed is neither reported removed nor has its run closed", async () => {
    const worker = localBackend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: sandbox, branch: "main", forkSha: null,
      pane: "wD:p2", handle: "dead", objectiveDigest: createHash("sha256").update("unwritable").digest("hex") })!;
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", cwd: sandbox, runId: worker.id, server: oldServer(join(sandbox, "old.sock")) }, { paneId: "wD:p3" }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1"), access: accessAt(null) });
    const file = gridStatePath("wD:p1", testEnv.stateDir);
    writeFileSync(file, "{ not json");
    const result = applyAgentsPrune(plan, testEnv.stateDir);
    expect(result.removed).toEqual([]);
    expect(result.settlements).toEqual([]);
    expect(localBackend.list({ limit: 100, kind: "all" })?.find((run) => run.id === worker.id)?.stages?.[0]?.state).toBe("working");
  });

  test("closes the worker run of a removed record", async () => {
    const repo = join(sandbox, "repo");
    const worker = localBackend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: sandbox, branch: "main", forkSha: null,
      pane: "wD:p2", handle: "dead", objectiveDigest: createHash("sha256").update(repo).digest("hex") })!;
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", cwd: sandbox, runId: worker.id, server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1"), access: accessAt(null) });
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toHaveLength(1);
    expect(localBackend.list({ limit: 100, kind: "all" })?.find((run) => run.id === worker.id)?.stages?.[0]?.state).toBe("closed");
  });
});

describe("agents view, dead and stale records", () => {
  const git: GitRunner = async () => ({ ok: false, stdout: "", stderr: "" });
  const deps = (extra: Record<string, unknown> = {}) => ({ stateDir: testEnv.stateDir, git, client: clientListing("wZ:p1", "wL:p2"), overviewData: [], runs: [], harnessRuns: [], access: accessAt(null), ...extra });
  const handles = (groups: Awaited<ReturnType<typeof buildAgentsView>>) => groups.flatMap((group) => group.rows.map((row) => row.handle)).sort();

  test("hides proven dead records and stale legacy records by default and counts them", async () => {
    const seeded = seedState();
    ageGridFile("wG:p1", 25);
    const { groups, hiddenDead, hiddenStale } = await buildAgentsViewDetailed(undefined, deps({ access: accessAt(seeded.current.socket) }));
    expect(handles(groups)).toEqual(["live", "same"]);
    expect(hiddenDead).toBe(1);
    expect(hiddenStale).toBe(1);
    expect(groups.flatMap((group) => group.rows).some((row) => row.dead || row.stale)).toBe(false);
  });

  test("shows every record with --all and marks the dead one and the stale legacy one apart", async () => {
    const seeded = seedState();
    ageGridFile("wG:p1", 25);
    const { groups, hiddenDead, hiddenStale } = await buildAgentsViewDetailed(undefined, deps({ showAll: true, access: accessAt(seeded.current.socket) }));
    const rows = groups.flatMap((group) => group.rows);
    expect(handles(groups)).toEqual(["dead", "legacy", "live", "same"]);
    expect(rows.filter((row) => row.dead).map((row) => row.handle)).toEqual(["dead"]);
    expect(rows.filter((row) => row.stale).map((row) => row.handle)).toEqual(["legacy"]);
    expect(rows.find((row) => row.handle === "legacy")!.dead).toBeUndefined();
    expect([hiddenDead, hiddenStale]).toEqual([0, 0]);
    const lines = formatAgentsTable(groups).split("\n");
    expect(lines.filter((line) => /\bdead\s/.test(line))).toHaveLength(1);
    expect(lines.filter((line) => /\bstale\s/.test(line))).toHaveLength(1);
  });

  test("a legacy record whose file changed within the last 24 hours stays visible", async () => {
    writeGridWorkers("wG:p1", [{ paneId: "wG:p2", handle: "legacy-recent" }], testEnv.stateDir);
    ageGridFile("wG:p1", 23);
    const { groups, hiddenStale } = await buildAgentsViewDetailed(undefined, deps());
    expect(groups.flatMap((group) => group.rows.map((row) => [row.handle, row.stale]))).toEqual([["legacy-recent", undefined]]);
    expect(hiddenStale).toBe(0);
  });

  test("a legacy record whose pane is listed stays visible by default", async () => {
    writeGridWorkers("wG:p1", [{ paneId: "wG:p2", handle: "legacy-live" }], testEnv.stateDir);
    ageGridFile("wG:p1", 72);
    const { groups, hiddenStale } = await buildAgentsViewDetailed(undefined, deps({ client: clientListing("wG:p2") }));
    expect(groups.flatMap((group) => group.rows.map((row) => [row.handle, row.stale]))).toEqual([["legacy-live", undefined]]);
    expect(hiddenStale).toBe(0);
  });

  test("a legacy record whose terminal is listed under a new pane id stays visible by default", async () => {
    writeGridWorkers("wG:p1", [{ paneId: "wG:p2", terminalId: "term-7", handle: "legacy-moved" }], testEnv.stateDir);
    ageGridFile("wG:p1", 72);
    const moved = { listPanes: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { panes: [{ pane_id: "wG:p9", terminal_id: "term-7" }] } }) }) } as unknown as HerdrClient;
    const { groups, hiddenStale } = await buildAgentsViewDetailed(undefined, deps({ client: moved }));
    expect(groups.flatMap((group) => group.rows.map((row) => row.stale))).toEqual([undefined]);
    expect(hiddenStale).toBe(0);
  });

  test("shows every legacy record when the server-wide listing fails", async () => {
    writeGridWorkers("wG:p1", [{ paneId: "wG:p2", handle: "legacy-a" }, { paneId: "wG:p3", handle: "legacy-b" }], testEnv.stateDir);
    ageGridFile("wG:p1", 72);
    const { groups, hiddenStale } = await buildAgentsViewDetailed(undefined, deps({ client: failingClient() }));
    expect(groups.flatMap((group) => group.rows.map((row) => [row.handle, row.stale]))).toEqual([["legacy-a", undefined], ["legacy-b", undefined]]);
    expect(hiddenStale).toBe(0);
  });

  test("shows every legacy record when no Herdr client is available", async () => {
    writeGridWorkers("wG:p1", [{ paneId: "wG:p2", handle: "legacy-a" }], testEnv.stateDir);
    ageGridFile("wG:p1", 72);
    const { groups, hiddenStale } = await buildAgentsViewDetailed(undefined, { stateDir: testEnv.stateDir, git, overviewData: [], runs: [], harnessRuns: [] });
    expect(handles(groups)).toEqual(["legacy-a"]);
    expect(hiddenStale).toBe(0);
  });

  test("a record of another Herdr server is not hidden on the strength of this server's listing", async () => {
    const a = socketFile("a.sock");
    const b = socketFile("b.sock");
    writeGridWorkers("wA:p1", [{ paneId: "wA:p2", handle: "on-a", server: oldServer(a) }], testEnv.stateDir);
    const { groups, hiddenDead } = await buildAgentsViewDetailed(undefined, deps({ access: accessFor({ listingSource: sourceAt(b), probe: async () => "listening" }) }));
    expect(handles(groups)).toEqual(["on-a"]);
    expect(hiddenDead).toBe(0);
  });

  test("does not touch the state files", async () => {
    const seeded = seedState();
    ageGridFile("wG:p1", 72);
    const before = snapshot();
    await buildAgentsView(undefined, deps({ showAll: true, access: accessAt(seeded.current.socket) }));
    await buildAgentsView(undefined, deps({ access: accessAt(seeded.current.socket) }));
    expect(snapshot()).toEqual(before);
  });

  test("nothing is hidden when the listing only covers one tab", async () => {
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", server: oldServer(join(sandbox, "old.sock")) }, { paneId: "wG:p2", handle: "legacy" }], testEnv.stateDir);
    ageGridFile("wD:p1", 72);
    const tabOnly = {
      paneLayout: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { layout: { panes: [{ pane_id: "wZ:p1" }] } } }) }),
    } as unknown as HerdrClient;
    const { groups, hiddenDead, hiddenStale } = await buildAgentsViewDetailed("wD:p1", deps({ client: tabOnly }));
    expect(handles(groups)).toEqual(["dead", "legacy"]);
    expect([hiddenDead, hiddenStale]).toEqual([0, 0]);
  });
});

describe("herdr-jev agents prune on the command line", () => {
  function setup() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "stale-records-cli-")));
    const bin = writeFakeBin(join(root, "herdr"), `#!${process.execPath}
const { existsSync } = require("node:fs");
const args = process.argv.slice(2);
const socket = process.env.HERDR_SOCKET_PATH;
if (socket && !existsSync(socket)) process.exit(1);
if (args[0] === "pane" && args[1] === "list") console.log(JSON.stringify({ result: { panes: [{ pane_id: "wLive:p2" }] } }));
else process.exit(1);
`);
    const state = join(root, "state");
    const env: NodeJS.ProcessEnv = { ...process.env, ...homeEnv(createTempHome()), HERDR_JEV_CONFIG_DIR: join(root, "config"), HERDR_JEV_STATE_DIR: state, HERDR_JEV_TEST_GUARD: "1",
      AI_HARNESS_TEST_GUARD: "1", HERDR_BIN_PATH: bin, HERDR_JEV_PROBE_RECHECK_MS: "0", NO_COLOR: "1" };
    delete env.HERDR_PANE_ID;
    delete env.HERDR_SOCKET_PATH;
    delete env.HERDR_SESSION;
    const old = oldServer(join(root, "old.sock"));
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "gone-worker", server: old }, { paneId: "wLive:p2", handle: "live-worker", server: old }, { paneId: "wG:p2", handle: "legacy-worker" }], state);
    const longAgo = new Date(Date.now() - 48 * HOUR_MS);
    utimesSync(gridStatePath("wD:p1", state), longAgo, longAgo);
    return { root, env, state };
  }
  const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync("bun", ["run", "src/cli.ts", "agents", ...args], { cwd: REPO_DIR, env, encoding: "utf8" });
  const rowsOf = (stdout: string) => (JSON.parse(stdout) as Array<{ rows: Array<{ handle: string; dead?: boolean; stale?: boolean }> }>).flatMap((group) => group.rows);

  test("is a dry run by default and --apply removes only the dead record", () => {
    const { root, env, state } = setup();
    try {
      const dry = JSON.parse(run(["prune", "--json"], env).stdout);
      expect(dry).toMatchObject({ applied: false, listing: "available", counts: { dead: 1, legacy: 1, unverifiable: 0, alive: 1 } });
      expect(readGridWorkerRecords("wD:p1", state).map((record) => record.paneId)).toEqual(["wD:p2", "wLive:p2", "wG:p2"]);

      const applied = JSON.parse(run(["prune", "--apply", "--json"], env).stdout);
      expect(applied).toMatchObject({ applied: true, removed: 1 });
      expect(readGridWorkerRecords("wD:p1", state).map((record) => record.paneId)).toEqual(["wLive:p2", "wG:p2"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("--all marks the dead and the stale legacy record, and the default view hides both", () => {
    const { root, env } = setup();
    try {
      const all = run(["--all"], env);
      expect(all.stdout).toMatch(/\bdead\s+\S+\s+gone-worker\b/);
      expect(all.stdout).toMatch(/\bstale\s+\S+\s+legacy-worker\b/);
      expect(rowsOf(run(["--all", "--json"], env).stdout).map((row) => [row.handle, row.dead ?? false, row.stale ?? false]))
        .toEqual([["gone-worker", true, false], ["live-worker", false, false], ["legacy-worker", false, true]]);

      const hidden = run([], env);
      expect(hidden.stdout).toContain("live-worker");
      expect(hidden.stdout).not.toContain("gone-worker");
      expect(hidden.stdout).not.toContain("legacy-worker");
      expect(hidden.stdout).toContain("2 hidden (1 proven dead, 1 stale) · agents --all shows them");
      expect(rowsOf(run(["--json"], env).stdout).map((row) => row.handle)).toEqual(["live-worker"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("--json stays a bare array and --with-hidden adds the hidden counts without dropping the groups", () => {
    const { root, env } = setup();
    try {
      const plain = JSON.parse(run(["--json"], env).stdout);
      expect(Array.isArray(plain)).toBe(true);
      const withHidden = JSON.parse(run(["--json", "--with-hidden"], env).stdout);
      expect(withHidden.hidden).toEqual({ total: 2, dead: 1, stale: 1 });
      expect(withHidden.groups).toEqual(plain);
      const all = JSON.parse(run(["--all", "--json", "--with-hidden"], env).stdout);
      expect(all.hidden).toEqual({ total: 0, dead: 0, stale: 0 });
      expect(all.groups.flatMap((group: { rows: unknown[] }) => group.rows)).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a legacy record whose file changed recently is not hidden", () => {
    const { root, env, state } = setup();
    try {
      const now = new Date();
      utimesSync(gridStatePath("wD:p1", state), now, now);
      expect(rowsOf(run(["--json"], env).stdout).map((row) => row.handle)).toEqual(["live-worker", "legacy-worker"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("prune --apply never touches the stale legacy record", () => {
    const { root, env, state } = setup();
    try {
      run(["prune", "--apply"], env);
      expect(readGridWorkerRecords("wD:p1", state).filter((record) => !record.server).map((record) => record.paneId)).toEqual(["wG:p2"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses --apply together with --dry-run", () => {
    const { root, env, state } = setup();
    try {
      const result = run(["prune", "--apply", "--dry-run"], env);
      expect(result.status).toBe(2);
      expect(existsSync(gridStatePath("wD:p1", state))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
