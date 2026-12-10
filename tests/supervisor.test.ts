import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHerdrClient, type HerdrClient, type RunCommand } from "../src/herdr/client.js";
import { buildParentNotice, type HumanAlertOutcome } from "../src/herdr/child-notice.js";
import { summarizeChildStop } from "../src/herdr/child-summary.js";
import { acquireFileLock } from "../src/herdr/file-lock.js";
import { launchStageInHerdr, readGridWorkerRecords, updateGridWorkers, writeGridWorkers } from "../src/herdr/launcher.js";
import { stableTextForHash } from "../src/herdr/pane-text.js";
import {
  ChildSupervisor,
  attentionToken,
  createFileWatchStore,
  createHumanEscalation,
  createMemoryWatchStore,
  createParentDelivery,
  ensureSupervisorRunning,
  listSupervisedChildren,
  parseTickSeconds,
  supervisorLockPath,
  type DeliveryResult,
  type HumanEscalation,
  type SupervisedChild,
  type WatchStore,
} from "../src/herdr/supervisor.js";
import { createTempHome, createTestStateDir, tempHomeEnv } from "./helpers.js";

// Peer reservations run flock(1), which only Linux ships by default.
const flockOnly = test.skipIf(process.platform !== "linux");

const MINUTE = 60_000;

const QUESTION_TEXT = ["● I found two migration paths.", "Which database should the new service use?", "  1. PostgreSQL", "  2. SQLite", "Enter to select · Esc to cancel"].join("\n");
const APPROVAL_TEXT = ["● Cleaning up.", "╭────────────╮", "│ Bash command │", "│   rm -rf dist │", "│ Do you want to proceed? │", "│ ❯ 1. Yes │", "│   2. No, and tell Claude what to do differently │", "╰────────────╯"].join("\n");
const DONE_TEXT = ["● Implemented the retry logic and all 12 tests pass.", "", "❯ "].join("\n");

interface FakePane {
  status: string;
  text: string;
  rule?: string;
}

function ok(stdout: string) {
  return { ok: true, code: 0, stdout, stderr: "" };
}

function createFakeHerdr() {
  const panes = new Map<string, FakePane>();
  const calls: string[][] = [];
  const metadata: Array<{ pane: string; tokens: Record<string, string> }> = [];
  const run: RunCommand = async (argv) => {
    calls.push([...argv]);
    const [, group, action, target] = argv;
    if (group === "agent" && action === "list") {
      const agents = [...panes].map(([pane_id, pane]) => ({ pane_id, agent_status: pane.status }));
      return ok(JSON.stringify({ result: { agents } }));
    }
    if (group === "agent" && action === "get") {
      const pane = panes.get(target!);
      if (!pane) return { ok: false, code: 1, stdout: JSON.stringify({ error: { code: "agent_not_found" } }), stderr: "" };
      return ok(JSON.stringify({ result: { agent: { pane_id: target, agent_status: pane.status } } }));
    }
    if (group === "agent" && action === "read") {
      const pane = panes.get(target!);
      return pane ? ok(pane.text) : { ok: false, code: 1, stdout: "", stderr: "agent_not_found" };
    }
    if (group === "agent" && action === "explain") {
      const pane = panes.get(target!);
      return pane?.rule ? ok(JSON.stringify({ matched_rule: { id: pane.rule }, state: pane.status })) : { ok: false, code: 1, stdout: "", stderr: "no rule" };
    }
    if (group === "notification") return ok("{}");
    if (group === "pane" && action === "report-metadata") {
      const tokens: Record<string, string> = {};
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === "--token") {
          const [key, ...rest] = argv[i + 1]!.split("=");
          tokens[key!] = rest.join("=");
        }
      }
      metadata.push({ pane: target!, tokens });
      return ok("{}");
    }
    return { ok: false, code: 1, stdout: "", stderr: `unexpected ${argv.join(" ")}` };
  };
  return { panes, calls, metadata, run };
}

function child(overrides: Partial<SupervisedChild> = {}): SupervisedChild {
  return {
    paneId: "w1:p2",
    parentPaneId: "w1:p1",
    handle: "claude-reviewer-1",
    decide: "yolo",
    objective: "Review the migration plan and report blocking risks",
    cwd: "/work/service",
    ...overrides,
  };
}

interface HarnessOptions {
  child?: SupervisedChild;
  children?: () => SupervisedChild[];
  store?: WatchStore;
  deliveryStatus?: () => DeliveryResult["status"];
  beforeDeliver?: (call: number) => Promise<void>;
  wrapRun?: (run: RunCommand) => RunCommand;
  escalateWith?: () => Promise<HumanAlertOutcome>;
}

function harness(options: HarnessOptions = {}) {
  const fake = createFakeHerdr();
  const target = options.child ?? child();
  const delivered: Array<{ parent: string; text: string }> = [];
  const escalated: Array<{ state: string; paneId: string; nativeState: string }> = [];
  let clock = 1_000_000;
  let deliveries = 0;
  const escalate: HumanEscalation = async (item, summary, nativeState) => {
    escalated.push({ state: summary.state, paneId: item.paneId, nativeState });
    return options.escalateWith ? options.escalateWith() : "alerted";
  };
  const supervisor = new ChildSupervisor({
    run: options.wrapRun ? options.wrapRun(fake.run) : fake.run,
    herdrBin: "herdr",
    store: options.store ?? createMemoryWatchStore(),
    listChildren: options.children ?? (() => [target]),
    deliver: async (parent, text) => {
      deliveries += 1;
      await options.beforeDeliver?.(deliveries);
      const status = options.deliveryStatus?.() ?? "delivered";
      if (status === "delivered") delivered.push({ parent, text });
      return { status } as DeliveryResult;
    },
    escalate,
    now: () => clock,
    stallMs: 20 * MINUTE,
    stallCheckMs: 1,
  });
  return {
    fake, supervisor, delivered, escalated, target,
    advance: (ms: number) => { clock += ms; },
    set: (status: string, text: string, rule?: string) => { fake.panes.set(target.paneId, { status, text, rule }); },
    wake: () => supervisor.handleWake([target.paneId]),
  };
}

let testEnv: { stateDir: string; cleanup: () => void };
beforeEach(() => { testEnv = createTestStateDir(); });
afterEach(() => { testEnv.cleanup(); });

describe("notice text", () => {
  const question = summarizeChildStop({ text: QUESTION_TEXT, nativeState: "blocked" })!;

  test("yolo tells the parent to decide from the objective and never to escalate", () => {
    expect(buildParentNotice({ decide: "yolo", childName: "claude-reviewer-1", childPane: "w1:p2", objective: "Review the migration plan", summary: question, nativeState: "blocked" })).toBe([
      "[herdr-jev supervision] Child agent claude-reviewer-1 (pane w1:p2) asked a question.",
      "State: question",
      "Reason: Asks: Which database should the new service use?",
      "Child text:",
      "  I found two migration paths.",
      "  Which database should the new service use?",
      "Options:",
      "  1. PostgreSQL",
      "  2. SQLite",
      "Child objective: Review the migration plan",
      "",
      "Decision mode: yolo. You must decide this yourself, based on the child's original objective above. Do not ask the user, do not escalate this to a human, and do not stop or hand the decision to the user until the objective is executed.",
      'Answer with: herdr-jev peer-message claude-reviewer-1 "<your answer>"',
      "The child is still blocked on a native dialog, so peer-message is rejected until it is answered. Pick the option instead with: herdr agent send-keys claude-reviewer-1 <option number> enter",
    ].join("\n"));
  });

  test("permission tells the parent to ask the user and not decide alone", () => {
    expect(buildParentNotice({ decide: "permission", childName: "claude-reviewer-1", childPane: "w1:p2", objective: "Review the migration plan", summary: question, nativeState: "idle", humanAlert: "alerted" })).toBe([
      "[herdr-jev supervision] Child agent claude-reviewer-1 (pane w1:p2) asked a question.",
      "State: question",
      "Reason: Asks: Which database should the new service use?",
      "Child text:",
      "  I found two migration paths.",
      "  Which database should the new service use?",
      "Options:",
      "  1. PostgreSQL",
      "  2. SQLite",
      "Child objective: Review the migration plan",
      "",
      "Decision mode: permission. Do not decide this alone. Ask the user and wait for their answer, then relay it to the child. The user was also alerted through the notification path.",
      'Answer with: herdr-jev peer-message claude-reviewer-1 "<the user\'s answer>"',
    ].join("\n"));
  });

  test("done and stalled notices keep each mode's rule about the user", () => {
    const done = summarizeChildStop({ text: DONE_TEXT, nativeState: "done" })!;
    const yoloDone = buildParentNotice({ decide: "yolo", childName: "peer", childPane: "w1:p2", objective: "Ship it", summary: done });
    expect(yoloDone).toContain("keep going without asking the user");
    expect(yoloDone).not.toContain("Ask the user");
    const permissionDone = buildParentNotice({ decide: "permission", childName: "peer", childPane: "w1:p2", objective: "Ship it", summary: done });
    expect(permissionDone).toContain("Ask the user before taking any decision");
    const stalled = { state: "stalled" as const, reason: "Still working but the pane has not changed for 20 min", text: null, options: [] };
    expect(buildParentNotice({ decide: "yolo", childName: "peer", childPane: "w1:p2", objective: "x", summary: stalled })).toContain("herdr-jev peer-read peer");
    expect(buildParentNotice({ decide: "permission", childName: "peer", childPane: "w1:p2", objective: "x", summary: stalled })).toContain("ask the user whether to wait");
  });

  test("a missing objective is stated, never invented", () => {
    expect(buildParentNotice({ decide: "yolo", childName: "peer", childPane: "w1:p2", objective: "  ", summary: question })).toContain("Child objective: (not recorded)");
  });
});

describe("child supervision", () => {
  test("yolo mode notifies only the parent and never escalates to a human", async () => {
    const h = harness();
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.parent).toBe("w1:p1");
    expect(h.delivered[0]!.text).toContain("Decision mode: yolo.");
    expect(h.delivered[0]!.text).toContain("Child objective: Review the migration plan and report blocking risks");
    expect(h.delivered[0]!.text).toContain("herdr-jev peer-message claude-reviewer-1");
    expect(h.escalated).toEqual([]);
    expect(h.fake.metadata.at(-1)!.tokens).toMatchObject({ jev_attention: "needs-parent" });
  });

  test("permission mode notifies the parent and fires the human escalation with the question", async () => {
    const h = harness({ child: child({ decide: "permission" }) });
    h.set("blocked", APPROVAL_TEXT, "bash_permission_prompt");
    await h.wake();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.text).toContain("Decision mode: permission. Do not decide this alone.");
    expect(h.escalated).toEqual([{ state: "approval", paneId: "w1:p2", nativeState: "blocked" }]);
    expect(h.fake.metadata.at(-1)!.tokens).toMatchObject({ jev_attention: "needs-you", jev_attention_reason: "Waiting for approval: Do you want to proceed?" });
  });

  test("permission mode does not escalate a finished child", async () => {
    const h = harness({ child: child({ decide: "permission" }) });
    h.set("working", "● working");
    await h.wake();
    h.set("done", DONE_TEXT);
    await h.wake();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.text).toContain("State: done");
    expect(h.escalated).toEqual([]);
  });

  test("the same question is announced once until the child works again", async () => {
    const h = harness({ child: child({ decide: "permission" }) });
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    await h.wake();
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.escalated).toHaveLength(1);

    h.set("working", "● answering");
    await h.wake();
    h.set("blocked", QUESTION_TEXT.replace("database", "cache"));
    await h.wake();
    expect(h.delivered).toHaveLength(2);
    expect(h.escalated).toHaveLength(2);
  });

  test("announces a finished turn once, and ignores an idle child that never worked", async () => {
    const h = harness();
    h.set("idle", DONE_TEXT);
    await h.wake();
    expect(h.delivered).toHaveLength(0);

    h.set("working", "● working");
    await h.wake();
    h.set("done", DONE_TEXT);
    await h.wake();
    await h.wake();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.text).toContain("State: done");
    expect(h.delivered[0]!.text).toContain("Implemented the retry logic and all 12 tests pass.");
  });

  test("an unreadable error stop is reported as an error", async () => {
    const h = harness();
    h.set("working", "● running");
    await h.wake();
    h.set("idle", ["● Running tests", "⎿ API Error: 529 overloaded_error", "❯ "].join("\n"));
    await h.wake();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.text).toContain("State: error");
  });

  test("a busy parent keeps the notice queued until its own status changes", async () => {
    let status: DeliveryResult["status"] = "busy";
    const h = harness({ deliveryStatus: () => status });
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(0);

    status = "delivered";
    await h.supervisor.handleWake(["w1:p1"]);
    expect(h.delivered).toHaveLength(1);
    await h.supervisor.handleWake(["w1:p1"]);
    await h.wake();
    expect(h.delivered).toHaveLength(1);
  });

  test("a stale queued notice is dropped when the child resumes working", async () => {
    let status: DeliveryResult["status"] = "busy";
    const h = harness({ deliveryStatus: () => status });
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    h.set("working", "● the user answered it");
    await h.wake();
    status = "delivered";
    await h.supervisor.handleWake(["w1:p1"]);
    expect(h.delivered).toHaveLength(0);
  });

  test("an uncertain delivery is never replayed", async () => {
    let status: DeliveryResult["status"] = "uncertain";
    const h = harness({ deliveryStatus: () => status });
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    status = "delivered";
    await h.supervisor.handleWake(["w1:p1"]);
    await h.wake();
    expect(h.delivered).toHaveLength(0);
  });

  test("dedupe survives a supervisor restart through the file store", async () => {
    const path = join(testEnv.stateDir, "supervise", "state.json");
    const first = harness({ store: createFileWatchStore(path) });
    first.set("blocked", QUESTION_TEXT);
    await first.wake();
    expect(first.delivered).toHaveLength(1);
    expect(existsSync(path)).toBe(true);

    const second = harness({ store: createFileWatchStore(path) });
    second.set("blocked", QUESTION_TEXT);
    await second.wake();
    expect(second.delivered).toHaveLength(0);
  });

  test("a closed child pane is forgotten without a notice", async () => {
    const store = createMemoryWatchStore();
    const h = harness({ store });
    h.set("working", "● working");
    await h.wake();
    expect(store.get("w1:p2")).toBeDefined();
    h.fake.panes.delete("w1:p2");
    await h.wake();
    expect(store.get("w1:p2")).toBeUndefined();
    expect(h.delivered).toHaveLength(0);
  });

  test("reads the detection rule only for blocked children", async () => {
    const h = harness({ child: child({ decide: "permission" }) });
    h.set("blocked", "Proceed with the change\n❯ 1. Go\n  2. Stop", "generic_permission_prompt");
    await h.wake();
    expect(h.fake.calls.some((argv) => argv[1] === "agent" && argv[2] === "explain")).toBe(true);
    expect(h.delivered[0]!.text).toContain("State: approval");
  });
});

describe("stall detection", () => {
  const SPINNER = (seconds: number) => ["● Running the long migration", `✻ Working… (${seconds}s · esc to interrupt)`].join("\n");

  test("tells the parent once after the output stays unchanged for the stall window", async () => {
    const h = harness();
    h.set("working", SPINNER(1));
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(0);

    h.advance(19 * MINUTE);
    h.set("working", SPINNER(1140));
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(0);

    h.advance(2 * MINUTE);
    h.set("working", SPINNER(1260));
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.text).toContain("State: stalled");
    expect(h.delivered[0]!.text).toContain("Running the long migration");
    expect(h.fake.metadata.at(-1)!.tokens.jev_attention).toBe("stalled");

    h.advance(30 * MINUTE);
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(1);
  });

  test("real output resets the window and a later stall is a new episode", async () => {
    const h = harness();
    h.set("working", SPINNER(1));
    await h.supervisor.tick();
    h.advance(15 * MINUTE);
    h.set("working", ["● Edited src/a.ts", SPINNER(900)].join("\n"));
    await h.supervisor.tick();
    h.advance(15 * MINUTE);
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(0);

    h.advance(6 * MINUTE);
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(1);

    h.advance(MINUTE);
    h.set("working", ["● Edited src/b.ts", SPINNER(5)].join("\n"));
    await h.supervisor.tick();
    h.advance(21 * MINUTE);
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(2);
  });

  test("the window is configurable and permission mode does not escalate a stall", async () => {
    const fake = createFakeHerdr();
    const delivered: string[] = [];
    let clock = 0;
    const escalated: string[] = [];
    const supervisor = new ChildSupervisor({
      run: fake.run, herdrBin: "herdr", store: createMemoryWatchStore(),
      listChildren: () => [child({ decide: "permission" })],
      deliver: async (_parent, text) => { delivered.push(text); return { status: "delivered" }; },
      escalate: async (_item, summary) => { escalated.push(summary.state); return "alerted"; },
      now: () => clock, stallMs: 5 * MINUTE, stallCheckMs: 1,
    });
    fake.panes.set("w1:p2", { status: "working", text: SPINNER(1) });
    await supervisor.tick();
    clock += 6 * MINUTE;
    await supervisor.tick();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Decision mode: permission. Do not decide alone.");
    expect(escalated).toEqual([]);
  });

  test("the stall comparison is rate limited by its own interval", async () => {
    const fake = createFakeHerdr();
    let clock = 0;
    const supervisor = new ChildSupervisor({
      run: fake.run, herdrBin: "herdr", store: createMemoryWatchStore(),
      listChildren: () => [child()],
      deliver: async () => ({ status: "delivered" }),
      escalate: async () => "alerted",
      now: () => clock, stallMs: 20 * MINUTE, stallCheckMs: 2 * MINUTE,
    });
    fake.panes.set("w1:p2", { status: "working", text: SPINNER(1) });
    await supervisor.tick();
    clock += 30_000;
    await supervisor.tick();
    clock += 30_000;
    await supervisor.tick();
    const reads = fake.calls.filter((argv) => argv[1] === "agent" && argv[2] === "read");
    expect(reads).toHaveLength(1);
  });
});

describe("registry and delivery plumbing", () => {
  test("spawn records keep the parent, handle, objective and decide mode", () => {
    writeGridWorkers("w1:p1", [
      { paneId: "w1:p2", handle: "peer-a", layout: "tab", decide: "yolo", objective: "Audit the parser" },
      { paneId: "w1:p3", handle: "plain", layout: "split" },
    ]);
    updateGridWorkers("w1:p1", (records) => records.map((record) => ({ ...record, cwd: "/work/service" })));
    expect(readGridWorkerRecords("w1:p1").find((record) => record.paneId === "w1:p2")).toMatchObject({ decide: "yolo", objective: "Audit the parser" });
    expect(listSupervisedChildren()).toEqual([
      { paneId: "w1:p2", parentPaneId: "w1:p1", handle: "peer-a", decide: "yolo", objective: "Audit the parser", cwd: "/work/service" },
    ]);
  });

  test("attention tokens separate the parent's decisions from the human's", () => {
    expect(attentionToken("yolo", "question")).toBe("needs-parent");
    expect(attentionToken("permission", "approval")).toBe("needs-you");
    expect(attentionToken("permission", "error")).toBe("needs-you");
    expect(attentionToken("yolo", "done")).toBe("done");
    expect(attentionToken("permission", "stalled")).toBe("stalled");
    expect(attentionToken("yolo", "working")).toBe("working");
  });

  test("delivery reports a busy parent without sending anything", async () => {
    const sent: string[] = [];
    const herdr = {
      getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "w1:p1", agent: "claude", agent_status: "working" } } })),
      readAgent: async () => ok("● busy"),
      prompt: async (input: { text: string }) => { sent.push(input.text); return ok("{}"); },
    } as unknown as HerdrClient;
    const result = await createParentDelivery(herdr)("w1:p1", "notice");
    expect(result.status).toBe("busy");
    expect(sent).toEqual([]);
  });

  flockOnly("delivery submits to an idle parent exactly once", async () => {
    const sent: string[] = [];
    const herdr = {
      getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "w1:p1", agent: "claude", agent_status: "idle" } } })),
      readAgent: async () => ok("❯ "),
      prompt: async (input: { text: string }) => { sent.push(input.text); return ok(JSON.stringify({ state: "working" })); },
    } as unknown as HerdrClient;
    expect(await createParentDelivery(herdr)("w1:p1", "notice")).toEqual({ status: "delivered" });
    expect(sent).toEqual(["notice"]);
  });

  test("the human escalation goes through the notify path with the question", async () => {
    const fake = createFakeHerdr();
    const summary = summarizeChildStop({ text: QUESTION_TEXT, nativeState: "blocked" })!;
    await createHumanEscalation(fake.run)(child({ decide: "permission" }), summary, "blocked");
    const shown = fake.calls.find((argv) => argv[1] === "notification" && argv[2] === "show");
    expect(shown).toBeDefined();
    expect(shown![3]).toBe("claude-reviewer-1 em service precisa de você");
    expect(shown![5]).toContain("aguardando resposta");
  });
});

describe("supervisor startup", () => {
  test("is single-writer per Herdr socket and starts detached when free", async () => {
    const spawned: Array<{ command: string; args: string[]; detached: boolean | undefined }> = [];
    const spawnProcess = (command: string, args: string[], options: { detached?: boolean }) => {
      spawned.push({ command, args, detached: options.detached });
      return { unref() {} };
    };
    const env = { ...process.env };
    expect(await ensureSupervisorRunning(env, { spawnProcess, entry: "/bin/herdr-jev.js" })).toBe("started");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args).toEqual(["/bin/herdr-jev.js", "supervise"]);
    expect(spawned[0]!.detached).toBe(true);
    expect(existsSync(join(testEnv.stateDir, "supervise.log"))).toBe(true);

    const held = await acquireFileLock(supervisorLockPath(env), { timeoutMs: 0 });
    try {
      expect(await ensureSupervisorRunning(env, { spawnProcess, entry: "/bin/herdr-jev.js" })).toBe("already_running");
      expect(spawned).toHaveLength(1);
    } finally {
      held.release();
    }
    expect(readFileSync(join(testEnv.stateDir, "supervise.log"), "utf8")).toBe("");
  });

  test("can be turned off and never spawns under the test guard by default", async () => {
    const spawnProcess = () => { throw new Error("must not spawn"); };
    expect(await ensureSupervisorRunning({ ...process.env, HERDR_JEV_SUPERVISE: "0" }, { spawnProcess })).toBe("disabled");
    expect(await ensureSupervisorRunning({ ...process.env })).toBe("disabled");
  });
});

const ROOT = resolve(import.meta.dir, "..");
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const SPINNER_TEXT = (seconds: number) => ["● Running the long migration", `✻ Working… (${seconds}s · esc to interrupt)`].join("\n");

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((done) => { release = done; });
  return { promise, release };
}

describe("serialized supervisor work", () => {
  test("a tick that overlaps a wake does not deliver the same notice twice", async () => {
    const gate = deferred();
    const inFlight = deferred();
    const h = harness({ beforeDeliver: async (call) => { if (call === 1) { inFlight.release(); await gate.promise; } } });
    h.set("blocked", QUESTION_TEXT);
    const wake = h.wake();
    await inFlight.promise;
    const tick = h.supervisor.tick();
    await sleep(15);
    gate.release();
    await Promise.all([wake, tick]);
    expect(h.delivered).toHaveLength(1);
  });

  test("a stall check that overlaps a wake does not wipe the notice the wake queued", async () => {
    let status: DeliveryResult["status"] = "busy";
    const gate = deferred();
    const inFlight = deferred();
    let reads = 0;
    const h = harness({
      deliveryStatus: () => status,
      wrapRun: (run) => async (argv) => {
        if (argv[1] === "agent" && argv[2] === "read" && ++reads === 1) { inFlight.release(); await gate.promise; }
        return run(argv);
      },
    });
    h.set("working", "● building");
    const tick = h.supervisor.tick();
    await inFlight.promise;
    h.set("blocked", QUESTION_TEXT);
    const wake = h.wake();
    await sleep(15);
    gate.release();
    await Promise.all([tick, wake]);
    status = "delivered";
    await h.supervisor.handleWake(["w1:p1"]);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.text).toContain("State: question");
  });

  test("a wake batch holding the child and its parent flushes the queued notice", async () => {
    let status: DeliveryResult["status"] = "busy";
    const h = harness({ deliveryStatus: () => status });
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    expect(h.delivered).toHaveLength(0);
    status = "delivered";
    await h.supervisor.handleWake(["w1:p2", "w1:p1"]);
    expect(h.delivered).toHaveLength(1);
  });

  test("a wake for the child alone and a global wake also flush a queued notice", async () => {
    let status: DeliveryResult["status"] = "busy";
    const h = harness({ deliveryStatus: () => status });
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    status = "delivered";
    await h.wake();
    expect(h.delivered).toHaveLength(1);

    const g = harness({ deliveryStatus: () => status });
    status = "busy";
    g.set("blocked", QUESTION_TEXT);
    await g.supervisor.handleWake(["w1:p2"]);
    status = "delivered";
    await g.supervisor.handleWake(["__global__"]);
    expect(g.delivered).toHaveLength(1);
  });
});

describe("supervisor state hygiene", () => {
  test("a tick drops stored state for children that are no longer listed", async () => {
    const store = createMemoryWatchStore();
    let listed = [child(), child({ paneId: "w1:p3", handle: "second" })];
    const h = harness({ store, children: () => listed });
    h.set("working", "● working");
    h.fake.panes.set("w1:p3", { status: "working", text: "● working too" });
    await h.supervisor.tick();
    expect(store.keys().sort()).toEqual(["w1:p2", "w1:p3"]);
    listed = [listed[1]!];
    h.fake.panes.delete("w1:p2");
    await h.supervisor.tick();
    expect(store.keys()).toEqual(["w1:p3"]);
    listed = [];
    h.fake.panes.delete("w1:p3");
    await h.supervisor.tick();
    expect(store.keys()).toEqual([]);
  });

  test("a registry read that misses a live child does not drop its dedupe state", async () => {
    const store = createMemoryWatchStore();
    let listed = [child()];
    const h = harness({ store, children: () => listed });
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    expect(h.delivered).toHaveLength(1);

    listed = [];
    await h.supervisor.tick();
    expect(store.keys()).toEqual(["w1:p2"]);

    listed = [child()];
    await h.supervisor.tick();
    await h.wake();
    expect(h.delivered).toHaveLength(1);

    h.set("idle", DONE_TEXT);
    h.fake.panes.set("w1:p2", { status: "working", text: "● working" });
    await h.wake();
    h.set("done", DONE_TEXT);
    await h.wake();
    listed = [];
    await h.supervisor.tick();
    listed = [child()];
    await h.supervisor.tick();
    await h.wake();
    expect(h.delivered.filter((entry) => entry.text.includes("State: done"))).toHaveLength(1);
  });

  test("the file store forgets the dropped keys on disk too", async () => {
    const path = join(testEnv.stateDir, "supervise", "state.json");
    let listed = [child()];
    const h = harness({ store: createFileWatchStore(path), children: () => listed });
    h.set("working", "● working");
    await h.supervisor.tick();
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")))).toEqual(["w1:p2"]);
    listed = [];
    h.fake.panes.delete("w1:p2");
    await h.supervisor.tick();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({});
  });
});

describe("sidebar badge lifetime", () => {
  test("a stalled badge stays until the pane output changes", async () => {
    const h = harness();
    h.set("working", SPINNER_TEXT(1));
    await h.supervisor.tick();
    h.advance(21 * MINUTE);
    await h.supervisor.tick();
    expect(h.delivered).toHaveLength(1);
    expect(h.fake.metadata.at(-1)!.tokens.jev_attention).toBe("stalled");

    h.advance(MINUTE);
    await h.supervisor.tick();
    h.advance(MINUTE);
    await h.supervisor.tick();
    expect(h.fake.metadata.at(-1)!.tokens.jev_attention).toBe("stalled");

    h.advance(MINUTE);
    h.set("working", ["● Edited src/b.ts", SPINNER_TEXT(5)].join("\n"));
    await h.supervisor.tick();
    expect(h.fake.metadata.at(-1)!.tokens.jev_attention).toBe("working");
  });

  test("a waiting badge is re-sent before its one hour lifetime ends", async () => {
    const h = harness();
    h.set("blocked", QUESTION_TEXT);
    await h.wake();
    const sent = () => h.fake.metadata.filter((entry) => entry.tokens.jev_attention === "needs-parent").length;
    expect(sent()).toBe(1);
    const call = h.fake.calls.find((argv) => argv[2] === "report-metadata")!;
    expect(call[call.indexOf("--ttl-ms") + 1]).toBe("3600000");
    expect(h.fake.metadata.at(-1)!.tokens.jev_decide).toBe("yolo");

    h.advance(20 * MINUTE);
    await h.supervisor.tick();
    expect(sent()).toBe(1);
    h.advance(15 * MINUTE);
    await h.supervisor.tick();
    expect(sent()).toBe(2);
    expect(h.fake.metadata.at(-1)!.tokens.jev_decide).toBe("yolo");
    h.advance(10 * MINUTE);
    await h.supervisor.tick();
    expect(sent()).toBe(2);
    h.advance(25 * MINUTE);
    await h.supervisor.tick();
    expect(sent()).toBe(3);
  });

  test("a working badge is re-sent before its lifetime ends", async () => {
    const h = harness();
    for (let minute = 0; minute < 40; minute++) {
      h.set("working", `● step ${minute}`);
      await h.supervisor.tick();
      h.advance(MINUTE);
    }
    expect(h.fake.metadata.filter((entry) => entry.tokens.jev_attention === "working").length).toBeGreaterThanOrEqual(2);
    expect(h.delivered).toHaveLength(0);
  });
});

describe("stall hash", () => {
  test("progress counters are kept while spinners and elapsed times are folded", () => {
    expect(stableTextForHash("Processed 1200/50000")).not.toBe(stableTextForHash("Processed 4800/50000"));
    expect(stableTextForHash("✻ Pondering… (12s)")).toBe(stableTextForHash("✶ Pondering… (13s)"));
    expect(stableTextForHash("Building 3m 12s")).toBe(stableTextForHash("Building 3m 41s"));
    expect(stableTextForHash("[00:12:03] compiling")).toBe(stableTextForHash("[00:12:04] compiling"));
    expect(stableTextForHash("Downloaded 12MB")).not.toBe(stableTextForHash("Downloaded 48MB"));
  });

  test("a child whose progress counter advances is never reported as stalled", async () => {
    const h = harness();
    for (let step = 0; step < 26; step++) {
      h.set("working", `● Importing rows\nProcessed ${1200 + step * 700}/50000`);
      await h.supervisor.tick();
      h.advance(MINUTE);
    }
    expect(h.delivered).toHaveLength(0);
  });
});

describe("human alert wording", () => {
  const ask = (escalateWith: () => Promise<HumanAlertOutcome>) => {
    const h = harness({ child: child({ decide: "permission" }), escalateWith });
    h.set("blocked", QUESTION_TEXT);
    return h;
  };

  test("claims the alert only when the notification really went out", async () => {
    const h = ask(async () => "alerted");
    await h.wake();
    expect(h.delivered[0]!.text).toContain("The user was also alerted through the notification path.");
  });

  test("says so when the per pane cooldown suppressed the alert", async () => {
    const h = ask(async () => "cooldown");
    await h.wake();
    expect(h.delivered[0]!.text).not.toContain("was also alerted");
    expect(h.delivered[0]!.text).toContain("did not alert the user this time because a recent alert for this pane is still in its cooldown");
  });

  test("says so when the escalation failed or threw", async () => {
    const failed = ask(async () => "failed");
    await failed.wake();
    expect(failed.delivered[0]!.text).not.toContain("was also alerted");
    expect(failed.delivered[0]!.text).toContain("The notification path failed and the user was not alerted");

    const thrown = ask(async () => { throw new Error("boom"); });
    await thrown.wake();
    expect(thrown.delivered[0]!.text).not.toContain("was also alerted");
    expect(thrown.delivered[0]!.text).toContain("The notification path failed and the user was not alerted");
  });

  test("the real escalation reports alerted, then cooldown, and failed when the notification fails", async () => {
    const previousHook = process.env.HERDR_JEV_NOTIFY_HOOK;
    process.env.HERDR_JEV_NOTIFY_HOOK = "off";
    try {
      const fake = createFakeHerdr();
      const summary = summarizeChildStop({ text: QUESTION_TEXT, nativeState: "blocked" })!;
      const escalate = createHumanEscalation(fake.run);
      expect(await escalate(child({ decide: "permission" }), summary, "blocked")).toBe("alerted");
      expect(await escalate(child({ decide: "permission" }), summary, "blocked")).toBe("cooldown");

      const broken = createHumanEscalation(async (argv) => (argv[1] === "notification" ? { ok: false, code: 1, stdout: "", stderr: "down" } : fake.run(argv)));
      expect(await broken(child({ decide: "permission", paneId: "w1:p9" }), summary, "blocked")).toBe("failed");
    } finally {
      if (previousHook === undefined) delete process.env.HERDR_JEV_NOTIFY_HOOK;
      else process.env.HERDR_JEV_NOTIFY_HOOK = previousHook;
    }
  });
});

describe("tick interval", () => {
  test("requires a positive number of seconds with a sane minimum", () => {
    expect(parseTickSeconds("60")).toBe(60_000);
    expect(parseTickSeconds("5")).toBe(5_000);
    expect(parseTickSeconds(undefined)).toBe(60_000);
    for (const bad of ["0", "abc", "", "  ", "-3", "4", "NaN", "Infinity"]) {
      expect(() => parseTickSeconds(bad)).toThrow("Invalid --tick-seconds");
    }
  });

  test("the supervise command rejects a zero or non numeric interval instead of looping hot", () => {
    for (const value of ["0", "abc"]) {
      const result = spawnSync("bun", ["run", "src/cli.ts", "supervise", "--tick-seconds", value], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, ...tempHomeEnv(), HERDR_JEV_STATE_DIR: testEnv.stateDir, HERDR_JEV_TEST_GUARD: "1", AI_HARNESS_TEST_GUARD: "1", NO_COLOR: "1" },
      });
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("Invalid --tick-seconds");
    }
  });
});

describe("spawn registration", () => {
  const stage = { role: "implementer", model: "sonnet-5", effort: "high", extraFlags: [], description: "synthetic" } as const;

  function spawnClient(options: { promptResult?: () => ReturnType<typeof ok> | { ok: false; code: number; stdout: string; stderr: string }; deliverPrompt?: boolean } = {}) {
    const steps: Array<{ step: string; supervised: number }> = [];
    const reported: Array<{ tokens: Record<string, string>; supervisedAtReport: number; ttlMs?: number }> = [];
    let prompted = false;
    const note = (step: string) => { steps.push({ step, supervised: listSupervisedChildren().length }); };
    const done = ok("{}");
    const client = {
      splitCurrent: async () => { note("split"); return ok(JSON.stringify({ result: { pane: { pane_id: "pane-42" } } })); },
      startAgent: async () => { note("start"); return done; },
      reportSpawn: async (_pane: string, tokens: Record<string, string>, ttlMs?: number) => { reported.push({ tokens, supervisedAtReport: listSupervisedChildren().length, ttlMs }); return done; },
      readAgent: async () => { note("read"); return ok(prompted && options.deliverPrompt !== false ? "● supervised task text" : "❯ "); },
      getAgent: async () => ok(JSON.stringify({ result: { agent: { agent_status: "idle", interactive_ready: true } } })),
      prompt: async () => {
        note("prompt");
        const custom = options.promptResult?.();
        if (custom) return custom;
        prompted = true;
        return done;
      },
      waitFor: async () => done,
      sendKeys: async () => done,
      closePane: async () => done,
      notify: async () => done,
    } as unknown as HerdrClient;
    return { client, steps, reported };
  }

  async function spawn(client: HerdrClient, name: string) {
    const savedEnv = process.env.HERDR_ENV;
    process.env.HERDR_ENV = "1";
    let now = 0;
    try {
      return await launchStageInHerdr({
        client: "claude",
        stage,
        handoffPrompt: "supervised task text",
        sourcePaneId: "parent-1",
        agentName: name,
        herdr: client,
        cwd: testEnv.stateDir,
        clock: { now: () => now, sleep: async (ms: number) => { now += ms; } },
        supervision: { decide: "yolo", objective: "Review the plan" },
      });
    } finally {
      if (savedEnv === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = savedEnv;
    }
  }

  test("the child is registered for supervision only after the launch is acknowledged", async () => {
    const { client, steps } = spawnClient();
    const name = `supervised-peer-${process.pid}`;
    const result = await spawn(client, name);
    expect(result.ok).toBe(true);
    expect(steps.map((entry) => entry.step)).toContain("prompt");
    expect(steps.every((entry) => entry.supervised === 0)).toBe(true);
    expect(listSupervisedChildren()).toEqual([
      { paneId: "pane-42", parentPaneId: "parent-1", handle: name, decide: "yolo", objective: "Review the plan", cwd: testEnv.stateDir },
    ]);
  });

  test("jev_decide is reported only together with the supervised record", async () => {
    const { client, reported } = spawnClient();
    const result = await spawn(client, `supervised-report-${process.pid}`);
    expect(result.ok).toBe(true);
    const withDecide = reported.filter((entry) => "jev_decide" in entry.tokens);
    expect(withDecide).toHaveLength(1);
    expect(withDecide[0]!.tokens).toEqual({ jev_decide: "yolo" });
    expect(withDecide[0]!.supervisedAtReport).toBe(1);
    expect(reported.filter((entry) => !("jev_decide" in entry.tokens))).toHaveLength(1);
  });

  test("jev_decide carries the one hour attention lifetime, the other spawn tokens keep one day", async () => {
    const { client, reported } = spawnClient();
    await spawn(client, `supervised-ttl-${process.pid}`);
    expect(reported.find((entry) => "jev_decide" in entry.tokens)!.ttlMs).toBe(3_600_000);
    expect(reported.find((entry) => !("jev_decide" in entry.tokens))!.ttlMs).toBeUndefined();

    const calls: string[][] = [];
    const real = createHerdrClient(async (argv) => { calls.push([...argv]); return ok("{}"); });
    await real.reportSpawn!("w1:p2", { jev_decide: "yolo" }, 3_600_000);
    await real.reportSpawn!("w1:p2", { jev_role: "implementer" });
    const ttl = (argv: string[]) => argv[argv.indexOf("--ttl-ms") + 1];
    expect(ttl(calls[0]!)).toBe("3600000");
    expect(ttl(calls[1]!)).toBe("86400000");
  });

  test("a launch whose prompt was not observed leaves no jev_decide and no supervised record", async () => {
    const { client, reported } = spawnClient({ deliverPrompt: false });
    const result = await spawn(client, `supervised-pending-${process.pid}`);
    expect(result.ok).toBe(false);
    expect(result.promptPending).toBe(true);
    expect(reported.some((entry) => "jev_decide" in entry.tokens)).toBe(false);
    expect(listSupervisedChildren()).toEqual([]);
  });

  test("a launch whose prompt dispatch failed leaves no jev_decide and no supervised record", async () => {
    const { client, reported } = spawnClient({ promptResult: () => ({ ok: false, code: 1, stdout: "", stderr: "dispatch refused" }) });
    const result = await spawn(client, `supervised-failed-${process.pid}`);
    expect(result.ok).toBe(false);
    expect(reported.some((entry) => "jev_decide" in entry.tokens)).toBe(false);
    expect(listSupervisedChildren()).toEqual([]);
  });
});
