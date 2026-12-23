import { expect, test } from "bun:test";
import { radarAttention, sameRadarWorktree, sharedWorktreeFiles } from "../src/herdr/radar-attention.js";
import { radarAge, radarEvidence, radarKey, renderRadar, focusVerifiedRadarAgent } from "../src/herdr/radar.js";
import { readOverview } from "../src/herdr/overview.js";
import { checkHarnessStatus } from "../src/harness/bridge.js";

// historyCommand() (src/herdr/sessions.ts) checks for a local AI-Harness install before it
// calls the injected run, so these two tests need one. Same condition as historyCommand (#61).
const withHarness = checkHarnessStatus().available ? test : test.skip;
const skippedWithoutHarness = checkHarnessStatus().available ? "" : " (skipped: AI-Harness is not installed)";

const now = Date.now();
const snapshot = { focused_workspace_id: "w1", workspaces: [
  { workspace_id: "w1", worktree: { path: "/repo/one" } },
  { workspace_id: "w2", worktree: { path: "/repo/two" } },
], agents: [
  { workspace_id: "w1", pane_id: "p1", terminal_id: "t1", cwd: "/repo/one/sub", agent: "codex", agent_status: "blocked", agent_session: { kind: "id", value: "native" }, tokens: { jev_handle: "worker" } },
  { workspace_id: "w1", pane_id: "p2", cwd: "/repo/one/other", agent: "claude", agent_status: "working", tokens: {} },
  { workspace_id: "w2", pane_id: "p3", cwd: "/repo/two", agent: "claude", agent_status: "working", tokens: {} },
] };
const run = async (argv: readonly string[]) => ({ ok: true, code: 0, stderr: "", stdout: argv.includes("snapshot") ? JSON.stringify({ result: { snapshot } }) : argv[0] === "git" ? (argv.includes("/repo/two") ? "/repo/two" : "/repo/one") : "main" });
const session = { key: "codex:canonical", client: "codex", native_id: "native", cwd: "/repo/one/sub", title: "" };
const item = { id: "event1", title: "Aguardando resposta", created_at: new Date(now - 8 * 60_000).toISOString(), event: { kind: "question" }, sessions: [session] };

test("durable inbox merges the live pane, keeps closed sessions scoped and distinguishes worktrees", async () => {
  const agents = await readOverview(run, [], now, { radar: true });
  expect(agents[0]?.nativeSession).toBe("codex:native");
  const pending = radarAttention(agents, [item, { ...item, id: "closed", event: { kind: "review" }, sessions: [{ ...session, key: "claude:closed", client: "claude", native_id: "closed", cwd: "/repo/one/sub/deep" }] }, { ...item, id: "other", sessions: [{ ...session, key: "codex:other", native_id: "other", cwd: "/repo/two/sub" }] }], agents.radarContext?.roots);
  expect(pending.find(x => x.id === "work:event1")).toMatchObject({ pane: "p1", workspaceId: "w1", timestamp: now - 8 * 60_000 });
  expect(pending.find(x => x.id === "work:closed")).toMatchObject({ pane: null, workspaceId: "w1" });
  expect(pending.find(x => x.id === "work:other")?.workspaceId).toBe("w2");
  expect(sameRadarWorktree(agents[0]!, agents[1]!)).toBe(true);
  expect(sameRadarWorktree(agents[0]!, agents[2]!)).toBe(false);
  expect(radarAge(now - 8 * 60_000, now)).toBe("há 8 min");
  expect(JSON.stringify(await readOverview(run, [], now))).not.toContain("nativeSession");
});

test("workspace with no live panes retains its scope and never launches git per pane", async () => {
  const calls: string[][] = [];
  const empty = await readOverview(async argv => {
    calls.push([...argv]);
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot: { ...snapshot, agents: [] } } }) };
  }, [], now, { radar: true });
  expect(calls).toHaveLength(1);
  expect(empty.radarContext?.focusedWorkspaceId).toBe("w1");
  const pending = radarAttention(empty, [item], empty.radarContext?.roots);
  expect(pending[0]).toMatchObject({ pane: null, workspaceId: "w1" });
  const view = { global: false, expanded: false, selected: "work:event1", notice: "", attention: pending };
  expect(renderRadar(empty, view, 60, 16, false, {})).toContain("codex · pergunta");
});

test("fallback resolves and caches checkout roots and scopes a closed session", async () => {
  const roots = new Map<string, Promise<string | null>>();
  let gitCalls = 0;
  const fallbackRun = async (argv: readonly string[]) => {
    if (argv[0] === "git") { gitCalls++; return { ok: true, code: 0, stderr: "", stdout: "/repo/real-checkout\n" }; }
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot: { focused_workspace_id: "w1", workspaces: [{ workspace_id: "w1" }], agents: [{ ...snapshot.agents[0], cwd: "/repo/real-checkout/sub" }] } } }) };
  };
  const first = await readOverview(fallbackRun, [], now, { radar: true, worktreeRoots: roots });
  await readOverview(fallbackRun, [], now, { radar: true, worktreeRoots: roots });
  expect(gitCalls).toBe(1);
  expect(first[0]).toMatchObject({ project: "real-checkout", worktreePath: "/repo/real-checkout" });
  const closed = { ...item, sessions: [{ ...session, native_id: "closed", cwd: "/different-symlink/sub" }] };
  const attention = radarAttention(first, [closed], first.radarContext?.roots, new Map([["/different-symlink/sub", "/repo/real-checkout"]]));
  expect(attention[0]).toMatchObject({ pane: null, workspaceId: "w1" });
  const nested = { ...closed, sessions: [{ ...closed.sessions[0]!, cwd: "/repo/real-checkout/nested" }] };
  const separate = radarAttention(first, [nested], first.radarContext?.roots, new Map([["/repo/real-checkout/nested", "/repo/real-checkout/nested"]]));
  expect(separate.find(entry => entry.id === "work:event1")?.workspaceId).toBeNull();
});

test("evidence preserves only safe GitHub URLs and counts inbox attention", async () => {
  const sha = "a".repeat(40);
  const url = `https://github.com/demo/checkout/commit/${sha}`;
  expect(radarEvidence(url)).toBe(url);
  expect(radarEvidence(`${url}?token=abc`)).toBe("Evidência indisponível");
  expect(radarEvidence(`https://user:pass@github.com/demo/checkout/commit/${sha}`)).toBe("Evidência indisponível");
  expect(radarEvidence("https://example.com/demo/checkout/pull/1")).toBe("Evidência indisponível");
  const agents = await readOverview(run, [], now, { radar: true });
  const attention = radarAttention(agents, [item], agents.radarContext?.roots);
  const view = { global: false, expanded: false, selected: "work:event1", notice: "", workspaceId: "w1", attention };
  const screen = renderRadar(agents.map(agent => ({ ...agent, attention: "none" })), view, 110, 20, false, {});
  expect(screen).toContain("! 1 attention");
  const timeline = { ...view, timeline: true, activity: [{ id: "push", observedAt: now, kind: "push", state: "confirmed", label: "Push", branch: "feat/checkout", evidence: url }] };
  const activity = renderRadar(agents, timeline, 110, 20, false, {});
  expect(activity).toContain(url);
  expect(activity).toContain("Push · feat/checkout");
  expect(activity).toMatch(/Confirmado · push · .*\d{2}:\d{2}/);
});

test("timeline keeps selection, renders safe status and evidence at narrow widths", async () => {
  const agents = await readOverview(run, [], now, { radar: true });
  const attention = radarAttention(agents, [item]);
  const view = { global: false, expanded: false, selected: "work:event1", notice: "", workspaceId: "w1", attention, timeline: false, activity: [
    { id: "one", observedAt: now, kind: "review", state: "reconciling", label: "Review", evidence: "secret=abc", sha: "a".repeat(40), snapshot: "b".repeat(64) },
    { id: "two", observedAt: now, kind: "test", state: "confirmed", label: "Teste" },
  ], activityIndex: 0 };
  let screen = renderRadar(agents, view, 32, 20, false, {});
  expect(screen).toContain("worker · pergunta");
  expect(screen).toContain("há 8 min · Aguardando");
  radarKey(agents, view, { name: "t" }, {});
  screen = renderRadar(agents, view, 32, 14, false, {});
  expect(screen).toContain("A reconciliar");
  expect(screen).toContain("Evidência: secret=[REDACTED]");
  expect(screen).toContain("Snapshot: bbbbbbbbbbbb");
  expect(screen).toContain("SHA: aaaaaaaaaaaa");
  expect(screen).toContain("t timeline · [ ] events");
  expect(screen.split("\r\n").every(line => Bun.stringWidth(line) <= 32)).toBe(true);
  radarKey(agents, view, { name: "]" }, {});
  expect(view.selected).toBe("work:event1");
  expect(renderRadar(agents, view, 32, 14, false, {})).toContain("Teste");
});

test("focus refuses a stale or unverified pane", async () => {
  const agents = await readOverview(run, [], now, { radar: true });
  let calls = 0;
  const changed = async () => { calls++; return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot: { agents: [{ ...snapshot.agents[0], agent_session: { kind: "id", value: "changed" } }] } } }) }; };
  expect(await focusVerifiedRadarAgent(agents[0]!, changed)).toContain("identidade mudou");
  expect(calls).toBe(1);
  expect(await focusVerifiedRadarAgent(agents[1]!, changed)).toContain("não comprovada");
  expect(calls).toBe(1);
});

test("focus verifies a pane herdr reports without an agent", async () => {
  const bare = { workspace_id: "w1", pane_id: "plain", terminal_id: "t1", cwd: "/tmp/plain", agent_status: "unknown", tokens: {} };
  const calls: string[][] = [];
  const bareRun = async (argv: readonly string[]) => {
    calls.push([...argv]);
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot: { workspaces: [{ workspace_id: "w1" }], agents: [bare] } } }) };
  };
  const [row] = await readOverview(bareRun, [], now, { radar: true });
  expect(row!.agent).toBeNull();
  expect(await focusVerifiedRadarAgent(row!, bareRun)).toBe("Focused plain");
  expect(calls.at(-1)).toContain("focus");
});

withHarness(`session actions refuse duplicate aliases and changed pane identity, and resume exact canonical session in its workspace${skippedWithoutHarness}`, async () => {
  const { openSession } = await import("../src/herdr/sessions.js");
  const source = { ...session, origin_account: "work" };
  let aliases = [source, { ...source, key: "codex:other-account", origin_account: "other" }];
  let live: any[] = [{ ...snapshot.agents[0] }];
  const calls: string[][] = [];
  const execute = async (argv: readonly string[]) => {
    calls.push([...argv]);
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify(argv.includes("list") ? { sessions: aliases } : argv.includes("snapshot") ? { result: { snapshot: { agents: live } } } : {}) };
  };
  await expect(openSession(source, execute, { verifyIdentity: true, workspaceId: "w1", pane: { pane: "p1", terminalId: "t1", workspaceId: "w1" } })).rejects.toThrow("ambiguous");
  expect(calls.some(call => call.includes("focus") || call.includes("open"))).toBe(false);
  aliases = [source];
  live = [{ ...snapshot.agents[0], terminal_id: "new" }];
  await expect(openSession(source, execute, { verifyIdentity: true, workspaceId: "w1", pane: { pane: "p1", terminalId: "t1", workspaceId: "w1" } })).rejects.toThrow("identity changed");
  live = [];
  await expect(openSession(source, execute, { verifyIdentity: true })).rejects.toThrow("Workspace unavailable");
  expect(await openSession(source, execute, { verifyIdentity: true, workspaceId: "w1" })).toMatchObject({ status: "dispatched" });
  const command = calls.at(-1)!;
  expect(command[command.indexOf("--workspace") + 1]).toBe("w1");
  expect(command).toContain("HERDR_JEV_RESUME_SESSION=codex:canonical");
  await expect(openSession({ ...source, origin_account: "other" }, execute, { verifyIdentity: true, workspaceId: "w1" })).rejects.toThrow("Canonical");
});

test("selection follows equivalent pane and is disarmed when its target disappears", async () => {
  const { reconcileRadarSelection } = await import("../src/herdr/radar.js");
  const agents = await readOverview(run, [], now, { radar: true });
  const attention = radarAttention(agents, [item]);
  const view = { global: false, expanded: false, selected: "p1" as string | null, notice: "", workspaceId: "w1", attention: [] as typeof attention, disarmed: false, visibleSelection: null as string | null };
  reconcileRadarSelection(view, [], attention);
  view.attention = attention;
  expect(view.selected).toBe("work:event1");
  const screen = renderRadar(agents, view, 32, 10, false, {});
  expect(screen).toContain("❯ worker · pergunta");
  expect(view.visibleSelection).toBe("work:event1");
  expect(radarKey(agents, view, { name: "return" }, {})).toBe("focus:work:event1");
  reconcileRadarSelection(view, attention, []);
  view.attention = [];
  expect(view.selected).toBe("p1");
  radarKey(agents.filter(agent => agent.pane !== "p1"), view, {}, {});
  expect(view.selected).toBeNull();
  expect(radarKey(agents, view, { name: "return" }, {})).toBeNull();
  radarKey(agents, view, { name: "j" }, {});
  expect(view.selected).not.toBeNull();
  view.selected = "work:event1";
  view.attention = attention;
  renderRadar(agents, view, 20, 3, false, {});
  expect(view.visibleSelection).toBeNull();
  expect(radarKey(agents, view, { name: "return" }, {})).toBeNull();
});

withHarness(`inbox merges bounded global results with older workspace events${skippedWithoutHarness}`, async () => {
  const { readRadarInbox } = await import("../src/herdr/radar.js");
  const recent = Array.from({ length: 100 }, (_, i) => ({ ...item, id: `recent${i}` }));
  const old = { ...item, id: "old" };
  const calls: string[][] = [];
  const results = await readRadarInbox(async argv => {
    calls.push([...argv]);
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ items: argv.includes("--project") ? [old, recent[0]] : recent }) };
  }, "/repo/one");
  expect(results).toHaveLength(101);
  expect(results).toContainEqual(old);
  expect(calls).toHaveLength(2);
  expect(calls.find(call => call.includes("--project"))).toContain("10000");
});

test("git roots override workspace metadata for nested repositories", async () => {
  const roots = new Map<string, Promise<string | null>>();
  let calls = 0;
  const execute = async (argv: readonly string[]) => {
    if (argv[0] === "git") {
      calls++;
      return { ok: true, code: 0, stderr: "", stdout: argv.includes("/repo/one/other") ? "/repo/one/other" : "/repo/one" };
    }
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { snapshot } }) };
  };
  const agents = await readOverview(execute, [], now, { radar: true, worktreeRoots: roots });
  expect(sameRadarWorktree(agents.find(agent => agent.pane === "p1")!, agents.find(agent => agent.pane === "p2")!)).toBe(false);
  await readOverview(execute, [], now, { radar: true, worktreeRoots: roots });
  expect(calls).toBe(3);
});

test("narrow view keeps the selected pending item visible and Enter targets that item", async () => {
  const agents = await readOverview(run, [], now, { radar: true });
  const attention = radarAttention(agents, [item, { ...item, id: "second", sessions: [{ ...session, key: "codex:second", native_id: "second" }] }, { ...item, id: "third", sessions: [{ ...session, key: "codex:third", native_id: "third" }] }]);
  const view = { global: false, expanded: false, selected: "work:third", notice: "", workspaceId: "w1", attention, visibleSelection: null as string | null };
  const screen = renderRadar(agents, view, 32, 10, false, {});
  expect(screen).toContain("❯ codex · pergunta");
  expect(view.visibleSelection).toBe("work:third");
  expect(radarKey(agents, view, { name: "return" }, {})).toBe("focus:work:third");
});

test("worktree presence reports colliding files only for peers in the same worktree", async () => {
  expect(sharedWorktreeFiles("p1", ["p2"], new Map([["p1", ["src/b.ts", "src/a.ts"]], ["p2", ["src/a.ts", "src/c.ts"]]]))).toEqual(["src/a.ts"]);
  expect(sharedWorktreeFiles("p1", ["p2"], { p1: ["src/b.ts", "src/a.ts"], p2: ["src/a.ts", "src/c.ts"] })).toEqual(["src/a.ts"]);

  const agents = await readOverview(run, [], now, { radar: true });
  const viewOne = {
    global: false,
    expanded: false,
    selected: "p1",
    notice: "",
    workspaceId: "w1",
    worktreeEditedFiles: new Map([["p1", ["src/a.ts", "src/d.ts"]], ["p2", ["src/a.ts"]]]),
  };
  expect(renderRadar(agents, viewOne, 120, 24, false, {})).toContain("PRESENÇA · mesma worktree: p2 · mesmo arquivo: src/a.ts");

  const viewThree = {
    ...viewOne,
    worktreeEditedFiles: new Map([
      ["p1", ["src/a.ts", "src/b.ts", "src/c.ts"]],
      ["p2", ["src/c.ts", "src/b.ts", "src/a.ts"]],
    ]),
  };
  expect(renderRadar(agents, viewThree, 120, 24, false, {})).toContain("PRESENÇA · mesma worktree: p2 · mesmo arquivo: src/a.ts, src/b.ts (+1)");

  const viewDisjoint = {
    ...viewOne,
    worktreeEditedFiles: new Map([
      ["p1", ["src/a.ts"]],
      ["p2", ["src/only-p2.ts"]],
      ["p3", ["src/a.ts"]],
    ]),
  };
  const screenDisjoint = renderRadar(agents, viewDisjoint, 120, 24, false, {});
  expect(screenDisjoint).toContain("PRESENÇA · mesma worktree: p2");
  expect(screenDisjoint).not.toContain("mesmo arquivo");
});

test("radarAttention matches agy panes with antigravity inbox items", () => {
  const agyAgents = [
    {
      pane: "p-agy",
      agent: "agy",
      nativeSession: "agy:conv-1",
      worktreePath: "/repo/one",
      workspaceId: "w1",
      cwd: "/repo/one",
      state: "idle",
      attention: "none",
      attentionReason: null,
      report: null,
    },
  ];
  const agyItem = {
    id: "agy-event-1",
    title: "Confirm action",
    created_at: new Date(now - 60_000).toISOString(),
    event: { kind: "approval" },
    sessions: [{ key: "antigravity:conv-1", client: "antigravity", native_id: "conv-1", cwd: "/repo/one", title: "" }],
  };
  const pending = radarAttention(agyAgents, [agyItem], [{ path: "/repo/one", workspaceId: "w1" }]);
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ id: "work:agy-event-1", pane: "p-agy", workspaceId: "w1", kind: "approval" });
});

test("visible count matches the rows drawn once attention agents are listed separately", async () => {
  const agents = await readOverview(run, [], now, { radar: true });
  const attention = radarAttention(agents, [item], agents.radarContext?.roots);
  const view = { global: false, expanded: false, selected: "work:event1", notice: "", workspaceId: "w1", attention };
  const screen = renderRadar(agents, view, 110, 24, false, {});
  expect(screen).toContain("1 visible");
  expect(screen).not.toContain("2 visible");
});
