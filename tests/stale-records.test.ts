import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { buildAgentsView, buildAgentsViewDetailed, formatAgentsTable, type GitRunner } from "../src/herdr/agents.js";
import { applyAgentsPrune, describeAgentsPrune, planAgentsPrune } from "../src/herdr/agents-prune.js";
import type { HerdrClient } from "../src/herdr/client.js";
import { gridStatePath, launchStageInHerdr, readGridWorkerRecords, updateGridWorkers, writeGridWorkers, type GridWorkerRecord } from "../src/herdr/launcher.js";
import { currentServerIdentity, readSocketInstance, serverInstanceState, type HerdrServerIdentity } from "../src/herdr/server-identity.js";
import { classifyRecord, type PaneListing } from "../src/herdr/stale-records.js";
import { localBackend } from "../src/harness/backend/local/index.js";
import { assertNoRealHomeStateLeaks, createTestStateDir, writeFakeBin } from "./helpers.js";

const REPO_DIR = resolve(import.meta.dir, "..");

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

const clientListing = (...paneIds: string[]): HerdrClient => ({
  listPanes: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { panes: paneIds.map((pane_id) => ({ pane_id })) } }) }),
}) as unknown as HerdrClient;

const failingClient = (): HerdrClient => ({
  listPanes: async () => ({ ok: false, code: 1, stderr: "server not running", stdout: "" }),
}) as unknown as HerdrClient;

describe("server identity", () => {
  test("is the socket path plus the instance of the socket file", () => {
    const path = socketFile();
    const identity = identityOf(path);
    expect(identity.socket).toBe(path);
    expect(identity.instance).toMatch(/^\d+:\d+$/);
    expect(serverInstanceState(identity)).toBe("same");
  });

  test("is absent when the socket does not exist or cannot be resolved", () => {
    expect(currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: join(sandbox, "missing.sock") })).toBeNull();
    expect(currentServerIdentity({ ...process.env, HERDR_SOCKET_PATH: undefined })).toBeNull();
  });

  test("tells a replaced instance from a removed one", () => {
    const path = socketFile();
    expect(serverInstanceState(oldServer(path))).toBe("replaced");
    rmSync(path);
    expect(serverInstanceState(oldServer(path))).toBe("gone");
    expect(readSocketInstance(path)).toEqual({ kind: "absent" });
  });

  test("treats a socket it cannot stat for another reason as unknown", () => {
    const read = () => ({ kind: "unknown" as const });
    expect(serverInstanceState(oldServer(join(sandbox, "x.sock")), read)).toBe("unknown");
  });
});

describe("classifyRecord", () => {
  test("a pane that is listed is alive even when its server identity no longer matches", () => {
    const path = socketFile();
    expect(classifyRecord({ paneId: "w1:p2", server: oldServer(path) }, listingOf("w1:p2"))).toEqual({ kind: "alive" });
  });

  test("a pane that moved keeps its record alive through its terminal id", () => {
    const listing: PaneListing = { scope: "all", panes: [{ paneId: "w1:p9", terminalId: "term-1" }] };
    expect(classifyRecord({ paneId: "w1:p2", terminalId: "term-1", server: oldServer(socketFile()) }, listing)).toEqual({ kind: "alive" });
  });

  test("a legacy record without identity is never dead", () => {
    expect(classifyRecord({ paneId: "w1:p2" }, listingOf("w9:p1"))).toEqual({ kind: "legacy" });
    expect(classifyRecord({ paneId: "w1:p2" }, null)).toEqual({ kind: "legacy" });
  });

  test("an old server with the pane missing from a server-wide listing is dead", () => {
    const path = socketFile();
    expect(classifyRecord({ paneId: "w1:p2", server: oldServer(path) }, listingOf("w9:p1"))).toEqual({ kind: "dead", server: oldServer(path), serverState: "replaced" });
    expect(classifyRecord({ paneId: "w1:p2", server: oldServer(join(sandbox, "gone.sock")) }, listingOf("w9:p1")))
      .toMatchObject({ kind: "dead", serverState: "gone" });
  });

  test("is not dead without a server-wide listing", () => {
    const record = { paneId: "w1:p2", server: oldServer(socketFile()) };
    expect(classifyRecord(record, null)).toEqual({ kind: "unverifiable", reason: "no_server_listing" });
    expect(classifyRecord(record, { scope: "tab", panes: [{ paneId: "w9:p1" }] })).toEqual({ kind: "unverifiable", reason: "no_server_listing" });
  });

  test("is not dead while the server that created it is still the one at its socket", () => {
    const path = socketFile();
    expect(classifyRecord({ paneId: "w1:p2", server: identityOf(path) }, listingOf("w9:p1"))).toEqual({ kind: "unverifiable", reason: "server_still_present" });
  });

  test("is not dead when the socket cannot be inspected", () => {
    const record = { paneId: "w1:p2", server: oldServer(join(sandbox, "any.sock")) };
    expect(classifyRecord(record, listingOf("w9:p1"), () => ({ kind: "unknown" }))).toEqual({ kind: "unverifiable", reason: "server_unknown" });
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
});

function seedState(): { live: GridWorkerRecord; dead: GridWorkerRecord; legacy: GridWorkerRecord; same: GridWorkerRecord; current: HerdrServerIdentity } {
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
  return { live, dead, legacy, same, current };
}

const gridFileNames = () => readdirSync(join(testEnv.stateDir, "grid")).filter((name) => name.endsWith(".json")).sort();
const snapshot = () => Object.fromEntries(gridFileNames().map((name) => [name, readFileSync(join(testEnv.stateDir, "grid", name), "utf8")]));

describe("agents prune", () => {
  test("dry run lists what would go and changes nothing", async () => {
    seedState();
    const before = snapshot();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wL:p2", "x:p1") });
    expect(plan.dead.map((candidate) => candidate.record.paneId)).toEqual(["wD:p2"]);
    expect(plan).toMatchObject({ listing: "available", alive: 1, legacy: 1, unverifiable: 1 });
    expect(describeAgentsPrune(plan)).toContain("wD:p2");
    expect(describeAgentsPrune(plan)).toContain("Nothing was removed");
    expect(snapshot()).toEqual(before);
  });

  test("apply removes only the provably dead record", async () => {
    const seeded = seedState();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wL:p2") });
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
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client });
    expect(plan.dead).toEqual([]);
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toEqual([]);
    expect(readGridWorkerRecords("wL:p1", testEnv.stateDir).map((record) => record.paneId)).toEqual(["wL:p2", "wL:p3"]);
  });

  test("a record from a previous Herdr server is removed once its pane does not exist", async () => {
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1") });
    expect(plan.dead).toHaveLength(1);
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toHaveLength(1);
    expect(gridFileNames()).toEqual([]);
  });

  test("a legacy record without identity is never removed", async () => {
    writeGridWorkers("wG:p1", [{ paneId: "wG:p2" }, { paneId: "wG:p3" }], testEnv.stateDir);
    const before = snapshot();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1") });
    expect(plan).toMatchObject({ dead: [], legacy: 2 });
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test("proves nothing when Herdr gives no server-wide listing", async () => {
    seedState();
    const before = snapshot();
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: failingClient() });
    expect(plan.listing).toBe("unavailable");
    expect(plan.dead).toEqual([]);
    expect(describeAgentsPrune(plan)).toContain("nothing can be proven dead");
    applyAgentsPrune(plan, testEnv.stateDir);
    expect(snapshot()).toEqual(before);
  });

  test("does not remove a record that was replaced by a newer one after the plan", async () => {
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1") });
    const fresh = identityOf(socketFile("fresh.sock"));
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", server: fresh }], testEnv.stateDir);
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toEqual([]);
    expect(readGridWorkerRecords("wD:p1", testEnv.stateDir)[0]!.server).toEqual(fresh);
  });

  test("closes the worker run of a removed record", async () => {
    const repo = join(sandbox, "repo");
    const worker = localBackend.createWorker({ client: "claude", model: "claude-sonnet-5-5", role: "implementer", cwd: sandbox, branch: "main", forkSha: null,
      pane: "wD:p2", handle: "dead", objectiveDigest: createHash("sha256").update(repo).digest("hex") })!;
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", cwd: sandbox, runId: worker.id, server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const plan = await planAgentsPrune({ stateDir: testEnv.stateDir, client: clientListing("wZ:p1") });
    expect(applyAgentsPrune(plan, testEnv.stateDir).removed).toHaveLength(1);
    expect(localBackend.list({ limit: 100, kind: "all" })?.find((run) => run.id === worker.id)?.stages?.[0]?.state).toBe("closed");
  });
});

describe("agents view and dead records", () => {
  const git: GitRunner = async () => ({ ok: false, stdout: "", stderr: "" });
  const deps = (extra: Record<string, unknown> = {}) => ({ stateDir: testEnv.stateDir, git, client: clientListing("wZ:p1", "wL:p2"), overviewData: [], runs: [], harnessRuns: [], ...extra });

  test("hides proven dead records by default and says how many", async () => {
    seedState();
    const { groups, hiddenDead } = await buildAgentsViewDetailed(undefined, deps());
    expect(groups.flatMap((group) => group.rows.map((row) => row.handle)).sort()).toEqual(["legacy", "live", "same"]);
    expect(hiddenDead).toBe(1);
    expect((await buildAgentsView(undefined, deps())).flatMap((group) => group.rows).some((row) => row.dead)).toBe(false);
  });

  test("shows every record with --all and marks the dead one", async () => {
    seedState();
    const { groups, hiddenDead } = await buildAgentsViewDetailed(undefined, deps({ showDead: true }));
    const rows = groups.flatMap((group) => group.rows);
    expect(rows.map((row) => row.handle).sort()).toEqual(["dead", "legacy", "live", "same"]);
    expect(rows.filter((row) => row.dead).map((row) => row.handle)).toEqual(["dead"]);
    expect(hiddenDead).toBe(0);
    expect(formatAgentsTable(groups).split("\n").filter((line) => /\bdead\s/.test(line))).toHaveLength(1);
  });

  test("does not touch the state files", async () => {
    seedState();
    const before = snapshot();
    await buildAgentsView(undefined, deps({ showDead: true }));
    await buildAgentsView(undefined, deps());
    expect(snapshot()).toEqual(before);
  });

  test("a record is not hidden when the listing only covers one tab", async () => {
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", server: oldServer(join(sandbox, "old.sock")) }], testEnv.stateDir);
    const tabOnly = {
      paneLayout: async () => ({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { layout: { panes: [{ pane_id: "wZ:p1" }] } } }) }),
    } as unknown as HerdrClient;
    const { groups, hiddenDead } = await buildAgentsViewDetailed("wX:p1", deps({ client: tabOnly }));
    expect(groups).toEqual([]);
    expect(hiddenDead).toBe(0);
    const everything = await buildAgentsViewDetailed(undefined, deps({ client: tabOnly }));
    expect(everything.groups.flatMap((group) => group.rows.map((row) => row.handle))).toEqual(["dead"]);
  });
});

describe("herdr-jev agents prune on the command line", () => {
  function setup() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "stale-records-cli-")));
    const bin = writeFakeBin(join(root, "herdr"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "pane" && args[1] === "list") console.log(JSON.stringify({ result: { panes: [{ pane_id: "wLive:p2" }] } }));
else process.exit(1);
`);
    const state = join(root, "state");
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(root, "home"), HERDR_JEV_CONFIG_DIR: join(root, "config"), HERDR_JEV_STATE_DIR: state, HERDR_JEV_TEST_GUARD: "1",
      AI_HARNESS_TEST_GUARD: "1", HERDR_BIN_PATH: bin, NO_COLOR: "1" };
    delete env.HERDR_PANE_ID;
    writeGridWorkers("wD:p1", [{ paneId: "wD:p2", handle: "dead", server: oldServer(join(root, "old.sock")) }, { paneId: "wLive:p2", handle: "live", server: oldServer(join(root, "old.sock")) }, { paneId: "wG:p2", handle: "legacy" }], state);
    return { root, env, state };
  }
  const run = (args: string[], env: NodeJS.ProcessEnv) => spawnSync("bun", ["run", "src/cli.ts", "agents", ...args], { cwd: REPO_DIR, env, encoding: "utf8" });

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

  test("--all marks the dead record and the default view hides it", () => {
    const { root, env } = setup();
    try {
      const all = run(["--all"], env);
      expect(all.stdout).toMatch(/dead\s+-\/\d+\s+dead/);
      const hidden = run([], env);
      expect(hidden.stdout).not.toMatch(/\bdead\s+-\/\d+\s+dead/);
      expect(hidden.stdout).toContain("1 record proven dead hidden");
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
