import { afterEach, beforeEach, expect, test } from "bun:test";
import { Roster } from "../herdr-plugin/office/src/roster.mjs";
import { isParentDecided } from "../herdr-plugin/office/src/notify-args.mjs";

const savedOfficeUnit = process.env.HERDR_OFFICE_TEST_UNIT;
let office: any;
try {
  process.env.HERDR_OFFICE_TEST_UNIT = "1";
  office = await import("../herdr-plugin/office/office.mjs");
} finally {
  if (savedOfficeUnit === undefined) delete process.env.HERDR_OFFICE_TEST_UNIT;
  else process.env.HERDR_OFFICE_TEST_UNIT = savedOfficeUnit;
}
const hooks = office._testHooks;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function agent(overrides: Record<string, unknown> = {}) {
  return { pane_id: "w1:p2", agent: "claude", agent_status: "blocked", cwd: "/work/service", focused: false, ...overrides };
}

function notifyArgsFor(tokens: Record<string, string> | undefined): Promise<string[][]> {
  const roster = new Roster();
  roster.update([agent(tokens ? { tokens } : {})]);
  hooks.roster.people = roster.people;
  hooks.notifyPending.length = 0;
  hooks.notifyState.clear();
  hooks.applyJevData();
  return sleep(150).then(() => hooks.notifyPending.map((task: any) => task.args));
}

beforeEach(() => {
  hooks.notifyPending.length = 0;
  hooks.notifyState.clear();
});

afterEach(() => {
  hooks.notifyPending.length = 0;
  hooks.notifyState.clear();
});

test("the roster carries the supervision tokens of a pane", () => {
  const roster = new Roster();
  roster.update([agent({ tokens: { jev_decide: "yolo", jev_attention: "needs-parent" } }), agent({ pane_id: "w1:p3" })]);
  expect(roster.people[0]).toMatchObject({ jevDecide: "yolo", jevBadge: "needs-parent" });
  expect(roster.people[1]).toMatchObject({ jevDecide: null, jevBadge: null });
});

test("only a yolo child or a child waiting on its parent is parent decided", () => {
  expect(isParentDecided({ jevDecide: "yolo" })).toBe(true);
  expect(isParentDecided({ jevBadge: "needs-parent" })).toBe(true);
  expect(isParentDecided({ jevDecide: "permission", jevBadge: "needs-you" })).toBe(false);
  expect(isParentDecided({})).toBe(false);
});

test("a blocked yolo child never reaches the human through the office notification", async () => {
  expect(await notifyArgsFor({ jev_decide: "yolo" })).toEqual([]);
  expect(await notifyArgsFor({ jev_attention: "needs-parent" })).toEqual([]);
});

test("a blocked permission child and an ordinary blocked agent still notify", async () => {
  const permission = await notifyArgsFor({ jev_decide: "permission", jev_attention: "needs-you" });
  expect(permission).toHaveLength(1);
  expect(permission[0]![0]).toBe("notify");
  expect(await notifyArgsFor(undefined)).toHaveLength(1);
});
