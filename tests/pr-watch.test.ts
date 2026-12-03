import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunCommand } from "../src/herdr/client.js";
import { watchPullRequest } from "../src/herdr/pr-watch.js";
import { readRadarReceipts } from "../src/herdr/radar-receipts.js";

const roots: string[] = [];
const url = "https://github.com/owner/repo/pull/42";
const input = { target: "Owner/Repo#42", session: "native-id", once: true };
const check = (conclusion: string, status = "COMPLETED") => ({ __typename: "CheckRun", status, conclusion });
const snapshot = (fields: Record<string, unknown> = {}) => ({
  number: 42, state: "OPEN", reviewDecision: "", reviewRequests: [], statusCheckRollup: [], headRefName: "feature/test", headRefOid: "a".repeat(40), headRepository: { name: "fork" }, headRepositoryOwner: { login: "contributor" }, ...fields,
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const stateRoot = mkdtempSync(join(tmpdir(), "jev-pr-watch-"));
  roots.push(stateRoot);
  const events = new Map<string, { kind: string; title: string }>();
  const attempts: string[] = [];
  let answer: unknown = snapshot();
  let loseReceipt = false;
  let polls = 0;
  let pagesOverride: unknown = undefined;
  let checksUnavailable = false;
  const run: RunCommand = async args => {
    if (args[1] === "pr") {
      expect(args).toEqual(["gh", "pr", "view", "42", "--repo", "github.com/owner/repo", "--json", "number,state,reviewDecision,reviewRequests,headRefName,headRefOid,headRepository,headRepositoryOwner"]);
      polls++;
      return { ok: true, code: 0, stderr: "", stdout: JSON.stringify(answer) };
    }
    expect(args.slice(0, 7)).toEqual(["gh", "api", "graphql", "--hostname", "github.com", "--paginate", "--slurp"]);
    expect(args).toContain("owner=owner");
    expect(args).toContain("name=repo");
    expect(args.find(arg => arg.startsWith("query="))).toContain("object(oid: $sha)");
    expect(args.find(arg => arg.startsWith("query="))).toContain("contexts(first: 100, after: $endCursor)");
    expect(args).toContain(`sha=${(answer as any).headRefOid}`);
    expect(args.slice(-2)).toEqual(["--jq", "[.[] | {object: .data.repository.object, errors: .errors}]"]);
    const data = answer as any;
    const pages = pagesOverride ?? [{ oid: data.headRefOid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: data.statusCheckRollup } } }];
    return { ok: !checksUnavailable, code: checksUnavailable ? 1 : 0, stderr: "", stdout: JSON.stringify((pages as unknown[]).map(object => ({ object, errors: null }))) };
  };
  const history = async (args: string[]) => {
    if (args[0] === "show") return { session: { key: "codex:indexed" } };
    expect(args.slice(0, 3)).toEqual(["work-event", "--session", "codex:indexed"]);
    const id = args[4]!;
    attempts.push(id);
    const created = !events.has(id);
    events.set(id, { kind: args[6]!, title: args[8]! });
    if (loseReceipt) {
      loseReceipt = false;
      throw new Error("lost receipt");
    }
    return { work: { id: `item-${events.size}` }, created };
  };
  const deps = { stateRoot, run, history, reserve: async () => async () => {} };
  return { deps, events, attempts,
    polls: () => polls,
    set: (next: unknown) => { answer = next; },
    loseNextReceipt: () => { loseReceipt = true; },
    setPages: (pages: unknown) => { pagesOverride = pages; },
    setUnavailable: (value: boolean) => { checksUnavailable = value; },
  };
}

test("only observed transitions produce alerts, with the target and indexed session", async () => {
  const f = fixture();
  expect(await watchPullRequest(input, f.deps)).toEqual({ url, session: "codex:indexed", state: "OPEN", delivered: 0 });
  f.set(snapshot({ reviewRequests: [{ login: "reviewer" }], statusCheckRollup: [check("NEUTRAL"), check("FAILURE")] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(2);
  expect((await watchPullRequest({ ...input, target: url }, f.deps)).delivered).toBe(0);
  f.set(snapshot({ reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [check("FAILURE")] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  f.set(snapshot({ reviewDecision: "APPROVED", statusCheckRollup: [check("", "IN_PROGRESS")] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  f.set(snapshot({ statusCheckRollup: [{ __typename: "StatusContext", state: "ERROR" }] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  f.set(snapshot({ state: "MERGED", reviewDecision: "CHANGES_REQUESTED", statusCheckRollup: [check("FAILURE")] }));
  expect((await watchPullRequest({ ...input, once: false }, f.deps)).state).toBe("MERGED");
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  expect([...f.events.values()]).toEqual([
    { kind: "error", title: `Checks failed · ${url}` },
    { kind: "review", title: `Review required · ${url}` },
    { kind: "review", title: `Changes requested · ${url}` },
    { kind: "error", title: `Checks failed · ${url}` },
    { kind: "review", title: `Merged · ${url}` },
  ]);
  expect(f.attempts).toHaveLength(5);
});

test("resumes a failed acknowledgement using the same event ID", async () => {
  const f = fixture();
  f.set(snapshot({ reviewDecision: "REVIEW_REQUIRED", statusCheckRollup: [check("TIMED_OUT")], title: "untrusted provider text" }));
  f.loseNextReceipt();
  await expect(watchPullRequest(input, f.deps)).rejects.toThrow("lost receipt");
  const dir = join(f.deps.stateRoot, "github-pr-watch-v1");
  const file = readdirSync(dir)[0]!;
  expect(readFileSync(join(dir, file), "utf8")).not.toContain("untrusted provider text");
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  expect(f.attempts[0]).toEqual(f.attempts[1]);
  expect(f.events.size).toBe(2);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
});

test("rejects malformed status and a different PR without resetting a current failure", async () => {
  const f = fixture();
  const failing = snapshot({ statusCheckRollup: [check("FAILURE")] });
  f.set(failing);
  await watchPullRequest(input, f.deps);
  f.set(snapshot({ statusCheckRollup: [{ __typename: "Other" }] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  expect(readRadarReceipts(["native-id"], f.deps.stateRoot).find(r => r.kind === "checks")?.state).toBe("reconciling");
  f.set(snapshot({ number: 43 }));
  await expect(watchPullRequest(input, f.deps)).rejects.toThrow("invalid pull request data");
  f.set(failing);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  f.set(snapshot({ state: "CLOSED", reviewDecision: "CHANGES_REQUESTED" }));
  expect(await watchPullRequest({ ...input, once: false }, f.deps)).toMatchObject({ state: "CLOSED", delivered: 0 });
  expect(f.events.size).toBe(1);
});

test("rejects out-of-scope targets before accessing GitHub or the inbox", async () => {
  const f = fixture();
  const history = async () => { throw new Error("unexpected inbox access"); };
  for (const target of ["https://github.example/owner/repo/pull/42", "https://github.com/owner/repo/issues/42", "owner/..#42"]) {
    await expect(watchPullRequest({ ...input, target }, { ...f.deps, history })).rejects.toThrow("GitHub pull request URL");
  }
  expect(f.polls()).toBe(0);
});

test.skipIf(!Bun.which("flock"))("one watcher owns a PR and session across Herdr sockets", async () => {
  const f = fixture();
  const previousState = process.env.HERDR_JEV_STATE_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_JEV_STATE_DIR = f.deps.stateRoot;
  process.env.HERDR_SOCKET_PATH = "/tmp/first-herdr";
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const deps = { ...f.deps, reserve: undefined };
  const first = watchPullRequest(input, { ...deps, run: async args => {
    started.resolve();
    await pending.promise;
    return f.deps.run(args);
  } });
  try {
    await started.promise;
    process.env.HERDR_SOCKET_PATH = "/tmp/second-herdr";
    await expect(watchPullRequest(input, deps)).rejects.toThrow("already reserved");
    expect(f.polls()).toBe(0);
  } finally {
    pending.resolve();
    await first;
    if (previousState === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = previousState;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
  }
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
});


test("records snapshots, fork head changes and failures on different commits without duplicate receipts", async () => {
  const f = fixture();
  f.set(snapshot({ statusCheckRollup: [check("FAILURE")] }));
  await watchPullRequest(input, f.deps);
  await watchPullRequest(input, f.deps);
  let receipts = readRadarReceipts(["native-id"], f.deps.stateRoot);
  expect(receipts).toHaveLength(2);
  expect(receipts.find(r => r.kind === "checks")).toMatchObject({ state: "failed", sha: "a".repeat(40), details: ["Head repository: contributor/fork"] });
  expect(receipts.find(r => r.kind === "pr")?.state).toBe("confirmed");
  f.set(snapshot({ headRefOid: "b".repeat(40), statusCheckRollup: [check("FAILURE")] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  expect(f.events.size).toBe(2);
  receipts = readRadarReceipts(["codex:indexed"], f.deps.stateRoot);
  expect(receipts.filter(r => r.kind === "checks" && r.state === "failed")).toHaveLength(2);
  expect(receipts.find(r => r.kind === "push")).toMatchObject({ state: "reported", sha: "b".repeat(40), evidence: url });
  expect(receipts).toHaveLength(5);
  expect(readRadarReceipts(["indexed"], f.deps.stateRoot)).toEqual([]);
});

test("preserves a legacy cursor and pending alerts when recording the first snapshot", async () => {
  const f = fixture();
  f.set(snapshot({ statusCheckRollup: [check("FAILURE")] }));
  await watchPullRequest(input, f.deps);
  const dir = join(f.deps.stateRoot, "github-pr-watch-v1");
  const file = join(dir, readdirSync(dir)[0]!);
  const cursor = JSON.parse(readFileSync(file, "utf8"));
  delete cursor.radar;
  delete cursor.radarSequence;
  cursor.pending = ["checks_failed"];
  writeFileSync(file, JSON.stringify(cursor));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  const next = JSON.parse(readFileSync(file, "utf8"));
  expect(next.sequence).toBe(cursor.sequence);
  expect(next.pending).toEqual([]);
  expect(next.radar.sha).toBe("a".repeat(40));
  expect(f.events.size).toBe(1);
});


test("rejects a different commit on any page and retries unavailable checks without inventing confirmation", async () => {
  const f = fixture();
  const page = (oid: string, hasNextPage: boolean, nodes: unknown[]) => ({ oid, statusCheckRollup: { contexts: { pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null }, nodes } } });
  f.set(snapshot({ statusCheckRollup: [check("SUCCESS")] }));
  f.setPages([page("a".repeat(40), true, [check("SUCCESS")]), page("b".repeat(40), false, [check("FAILURE")])]);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  expect(readRadarReceipts(["native-id"], f.deps.stateRoot).find(r => r.kind === "checks")?.state).toBe("reconciling");
  f.setPages(undefined);
  f.setUnavailable(true);
  await watchPullRequest(input, f.deps);
  expect(readRadarReceipts(["native-id"], f.deps.stateRoot).filter(r => r.kind === "checks").map(r => r.state)).toEqual(["reconciling"]);
  f.setUnavailable(false);
  f.setPages([page("a".repeat(40), true, [check("SUCCESS")]), page("a".repeat(40), false, [check("FAILURE")])]);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  expect(readRadarReceipts(["native-id"], f.deps.stateRoot).find(r => r.kind === "checks" && r.state === "failed")?.sha).toBe("a".repeat(40));
});

test("terminal conclusions resolve and cancelled checks generate failure alerts", async () => {
  const f = fixture();
  for (const [index, conclusion] of ["CANCELLED", "STALE", "ACTION_REQUIRED", "TIMED_OUT", "STARTUP_FAILURE", "FAILURE"].entries()) {
    const sha = (index + 1).toString(16).repeat(40);
    f.set(snapshot({ headRefOid: sha, statusCheckRollup: [check(conclusion)] }));
    expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
    expect(readRadarReceipts(["native-id"], f.deps.stateRoot).some(r => r.kind === "checks" && r.state === "failed" && r.sha === sha)).toBe(true);
  }
  for (const conclusion of ["SUCCESS", "NEUTRAL", "SKIPPED"]) {
    f.set(snapshot({ statusCheckRollup: [check(conclusion)] }));
    await watchPullRequest(input, f.deps);
    expect(readRadarReceipts(["native-id"], f.deps.stateRoot).some(r => r.kind === "checks" && r.state === "confirmed")).toBe(true);
  }
});

test("ledger failure does not block inbox alerts and queued receipts retry without duplicates", async () => {
  const f = fixture();
  const ledgerDir = join(f.deps.stateRoot, "radar-receipts-v1");
  mkdirSync(ledgerDir);
  writeFileSync(join(ledgerDir, "ledger.sqlite"), "not sqlite");
  f.set(snapshot({ statusCheckRollup: [check("FAILURE")] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  f.set(snapshot({ headRefOid: "b".repeat(40), statusCheckRollup: [check("FAILURE")] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  expect(f.events.size).toBe(2);
  rmSync(join(ledgerDir, "ledger.sqlite"));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  const receipts = readRadarReceipts(["native-id"], f.deps.stateRoot);
  expect(receipts.filter(r => r.kind === "checks" && r.state === "failed").map(r => r.sha).sort()).toEqual(["a".repeat(40), "b".repeat(40)]);
  await watchPullRequest(input, f.deps);
  expect(readRadarReceipts(["native-id"], f.deps.stateRoot)).toHaveLength(receipts.length);
});


test("failed SHA change after an unavailable check still produces one new alert", async () => {
  const f = fixture();
  f.set(snapshot({ statusCheckRollup: [check("FAILURE")] }));
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  f.set(snapshot({ headRefOid: "b".repeat(40), statusCheckRollup: [check("FAILURE")] }));
  f.setUnavailable(true);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  f.setUnavailable(false);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(1);
  expect((await watchPullRequest(input, f.deps)).delivered).toBe(0);
  expect(f.events.size).toBe(2);
});
