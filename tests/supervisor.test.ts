import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HerdrClient, RunCommand } from "../src/herdr/client.js";
import { buildParentNotice } from "../src/herdr/child-notice.js";
import { summarizeChildStop } from "../src/herdr/child-summary.js";
import { acquireFileLock } from "../src/herdr/file-lock.js";
import { readGridWorkerRecords, updateGridWorkers, writeGridWorkers } from "../src/herdr/launcher.js";
import {
  ChildSupervisor,
  attentionToken,
  createFileWatchStore,
  createHumanEscalation,
  createMemoryWatchStore,
  createParentDelivery,
  ensureSupervisorRunning,
  listSupervisedChildren,
  supervisorLockPath,
  type DeliveryResult,
  type HumanEscalation,
  type SupervisedChild,
  type WatchStore,
} from "../src/herdr/supervisor.js";
import { createTestStateDir } from "./helpers.js";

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

function harness(options: { child?: SupervisedChild; store?: WatchStore; deliveryStatus?: () => DeliveryResult["status"] } = {}) {
  const fake = createFakeHerdr();
  const target = options.child ?? child();
  const delivered: Array<{ parent: string; text: string }> = [];
  const escalated: Array<{ state: string; paneId: string; nativeState: string }> = [];
  let clock = 1_000_000;
  const escalate: HumanEscalation = async (item, summary, nativeState) => {
    escalated.push({ state: summary.state, paneId: item.paneId, nativeState });
  };
  const supervisor = new ChildSupervisor({
    run: fake.run,
    herdrBin: "herdr",
    store: options.store ?? createMemoryWatchStore(),
    listChildren: () => [target],
    deliver: async (parent, text) => {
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
    expect(buildParentNotice({ decide: "permission", childName: "claude-reviewer-1", childPane: "w1:p2", objective: "Review the migration plan", summary: question, nativeState: "idle" })).toBe([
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
      escalate: async (_item, summary) => { escalated.push(summary.state); },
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
      escalate: async () => undefined,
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

  test("delivery submits to an idle parent exactly once", async () => {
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
