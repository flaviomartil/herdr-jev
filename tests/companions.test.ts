import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { studio, studioEventPane } from "../src/herdr/studio.js";
import { codexEffortScreen, changeEffort } from "../src/herdr/effort.js";
import { openSession, sessionRow } from "../src/herdr/sessions.js";
import type { RunCommand } from "../src/herdr/client.js";
import { checkHarnessStatus } from "../src/harness/bridge.js";

const success = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: "" });
const unlocked = async () => async () => {};
const hasHarness = checkHarnessStatus().available;

test("studio preserves source, reuses panes, scopes events and keeps completion reported", async () => {
  const source = { pane_id: "w1:p1", tab_id: "w1:t1", agent: "codex", agent_status: "working", cwd: "/tmp/repo",
    agent_session: { kind: "id", value: "native-1" }, tokens: {} as Record<string,string> };
  const panes: any[] = [source];
  const calls: string[][] = [];
  let unresolved = false;
  const run: RunCommand = async argv => {
    calls.push([...argv]);
    if (argv.includes("snapshot")) return success({ snapshot: { agents: [source], panes } });
    if (argv.includes("report-metadata")) {
      const token = argv.at(-1)!; const equal = token.indexOf("="); source.tokens[token.slice(0,equal)] = token.slice(equal+1);
      return { ok: true, code: 0, stdout: "", stderr: "" };
    }
    if (argv.includes("open")) {
      if (unresolved) return { ok: false, code: 1, stdout: "", stderr: "socket timeout" };
      const pane = { pane_id: `w1:p${panes.length+1}`, tab_id: source.tab_id }; panes.push(pane);
      return success({ plugin_pane: { pane } });
    }
    return { ok: true, code: 0, stdout: " M file.ts", stderr: "" };
  };
  expect(await studio({ pane: source.pane_id, event: true },run,unlocked)).toEqual({ status: "ignored" });
  await studio({ pane: source.pane_id },run,unlocked);await studio({ pane: source.pane_id },run,unlocked);
  expect(calls.filter(call=>call.includes("open"))).toHaveLength(2);
  source.agent_status = "done";
  expect(await studio({ pane: source.pane_id, event: true },run,unlocked)).toMatchObject({ status: "review-open", completion: "reported" });
  await studio({ pane: source.pane_id, event: true },run,unlocked);
  expect(calls.filter(call=>call.includes("open"))).toHaveLength(3);
  source.agent_session.value = "new-native";
  expect(await studio({ pane: source.pane_id, event: true },run,unlocked)).toEqual({ status: "ignored" });
  await studio({ pane: source.pane_id, disable: true },run,unlocked);
  expect(source.tokens.jev_studio_enabled).toBe("false");
  source.tokens.jev_studio_shell = "missing"; unresolved = true;
  await expect(studio({ pane: source.pane_id },run,unlocked)).rejects.toThrow("socket timeout");
  const count = calls.filter(call=>call.includes("open")).length;
  await expect(studio({ pane: source.pane_id },run,unlocked)).rejects.toThrow("dispatch unresolved");
  expect(calls.filter(call=>call.includes("open"))).toHaveLength(count);
  expect(calls.some(call=>call.includes("start") || call.includes("run") || call.includes("close"))).toBe(false);
  expect(studioEventPane(JSON.stringify({ data: { agent_status: "done", pane_id: "w1:p1" } }))).toBe("w1:p1");
  expect(studioEventPane(JSON.stringify({ data: { agent_status: "idle", pane_id: "w1:p1" } }))).toBeUndefined();
});

test("native Codex effort is verified without retry, launch or composer submission", async () => {
  const before = "›\n\ngpt-6.1-sol medium · /tmp/repo";
  expect(codexEffortScreen(before)).toEqual({ model: "gpt-6.1-sol", effort: "medium" });
  for (const unsafe of ["› draft\ngpt-6.1-sol medium", "gpt-6.1-sol medium\n›\nquota only",
    "›\nwrapped draft\ngpt-6.1-sol medium", "›\ngpt-6.1-sol medium Plan mode"]) {
    expect(()=>codexEffortScreen(unsafe)).toThrow();
  }
  const pane = "w1:p1";
  const savedPane = process.env.HERDR_PANE_ID;
  process.env.HERDR_PANE_ID = pane;
  try {
    const agent = { pane_id: pane, terminal_id: "term-1", agent: "codex", agent_status: "idle" };
    let effort = "medium";
    const calls: string[][] = [];
    const run: RunCommand = async argv => {
      calls.push([...argv]);
      if (argv.includes("get")) return success({ agent });
      if (argv.includes("send-keys")) { effort = "high"; return success({}); }
      return { ok: true, code: 0, stdout: `›\ngpt-6.1-sol ${effort}`, stderr: "" };
    };
    expect(await changeEffort(pane,"high",run,unlocked)).toMatchObject({ status: "applied", effective: "next-turn" });
    expect(calls.filter(call=>call.includes("send-keys"))).toHaveLength(1);
    expect(calls.find(call=>call.includes("send-keys"))!.at(-1)).toBe("alt+.");
    expect(calls.some(call=>call.includes("enter") || call.includes("start"))).toBe(false);
    agent.agent_status = "blocked";
    await expect(changeEffort(pane,"low",run,unlocked)).rejects.toThrow("idle Codex");
  } finally {
    if (savedPane === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = savedPane;
  }
});

test("session selection uses exact native identity and refuses duplicate live sessions", async () => {
  const session = { key: "codex:abcdef", native_id: "native", client: "codex", cwd: "/tmp/repo", title: "title\n\u001b[31m" };
  expect(sessionRow(session).split("\t")).toHaveLength(4);
  expect(sessionRow(session)).not.toContain("\u001b");
  expect(()=>sessionRow({ ...session,key:"$(touch unsafe)" })).toThrow();
  let agents: any[] = [{ pane_id: "w1:p1", agent: "codex", agent_session: { kind: "id", value: "native" } }];
  const calls: string[][] = [];
  const run: RunCommand = async argv => { calls.push([...argv]);return success(argv.includes("snapshot") ? { snapshot: { agents } } : {}); };
  expect(await openSession(session,run)).toMatchObject({ status: "focused" });
  expect(calls.at(-1)).toContain("focus");
  agents = [...agents,...agents];await expect(openSession(session,run)).rejects.toThrow("multiple panes");
  agents = [{ agent: "codex", cwd: session.cwd, pane_id: "w1:p1" }];
  await expect(openSession(session,run)).rejects.toThrow("no native session identity");
  agents = [];expect(await openSession(session,run)).toMatchObject({ status: "dispatched" });
  expect(calls.at(-1)).toContain("session-resume");
  expect(calls.at(-1)).toContain("HERDR_JEV_RESUME_SESSION=codex:abcdef");
});

test.skipIf(!hasHarness)("openSession normalizes agy and antigravity client aliases across live focus, conflict checks, and resume dispatch", async () => {
  const antigravitySession = {
    key: "antigravity:conv-1",
    native_id: "conv-1",
    client: "antigravity",
    cwd: "/tmp/repo",
    title: "Agy session",
  };
  let agents: any[] = [{
    pane_id: "w1:p-agy",
    terminal_id: "term-agy",
    workspace_id: "w1",
    cwd: "/tmp/repo",
    agent: "agy",
    agent_session: { kind: "id", value: "conv-1" },
  }];
  const calls: string[][] = [];
  const run: RunCommand = async (argv) => {
    calls.push([...argv]);
    if (argv.includes("list")) {
      return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ sessions: [antigravitySession] }) };
    }
    if (argv.includes("snapshot")) return success({ snapshot: { agents } });
    return success({});
  };

  // Default path: antigravity session focuses live agy pane.
  expect(await openSession(antigravitySession, run)).toMatchObject({ status: "focused", session: "antigravity:conv-1" });
  expect(calls.at(-1)).toContain("focus");

  // verifyIdentity path: agy session matches indexed antigravity entry and live agy pane.
  expect(
    await openSession(
      { ...antigravitySession, client: "agy" },
      run,
      { verifyIdentity: true, workspaceId: "w1", pane: { pane: "w1:p-agy", terminalId: "term-agy", workspaceId: "w1" } },
    ),
  ).toMatchObject({ status: "focused", session: "antigravity:conv-1" });
  const listCall = calls.find((c) => c.includes("list"))!;
  expect(listCall[listCall.indexOf("--client") + 1]).toBe("antigravity");

  // Unidentified live agy pane in the same repo blocks blind resume for an antigravity session.
  agents = [{ pane_id: "w1:p-agy", cwd: "/tmp/repo", agent: "agy" }];
  await expect(openSession(antigravitySession, run)).rejects.toThrow("no native session identity");
  await expect(openSession(antigravitySession, run, { verifyIdentity: true, workspaceId: "w1" })).rejects.toThrow("no native session identity");

  // Dispatching an agy session normalizes HERDR_JEV_RESUME_CLIENT to antigravity.
  agents = [];
  expect(await openSession({ ...antigravitySession, client: "agy" }, run, { workspaceId: "w1" })).toMatchObject({ status: "dispatched" });
  expect(calls.at(-1)).toContain("HERDR_JEV_RESUME_CLIENT=antigravity");
});

test("companions.sh resume accepts agy and antigravity and normalizes agy to antigravity", () => {
  const dir = mkdtempSync(join(tmpdir(), "companions-resume-"));
  try {
    const binDir = join(dir, "bin");
    const logPath = join(dir, "args.log");
    const fakeHarness = join(binDir, "ai-harness");
    const scriptPath = resolve(import.meta.dir, "../herdr-plugin/companions.sh");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(fakeHarness, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${logPath}"\n`);
    chmodSync(fakeHarness, 0o755);

    const envBase = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

    const agyRes = spawnSync("bash", [scriptPath, "resume"], {
      cwd: dir,
      env: { ...envBase, HERDR_JEV_RESUME_CLIENT: "agy", HERDR_JEV_RESUME_SESSION: "antigravity:conv-1" },
      encoding: "utf8",
    });
    expect(agyRes.status).toBe(0);
    expect(readFileSync(logPath, "utf8").trim()).toBe(`resume --to antigravity --session antigravity:conv-1 --cwd ${dir} --no-index`);

    const antigravRes = spawnSync("bash", [scriptPath, "resume"], {
      cwd: dir,
      env: { ...envBase, HERDR_JEV_RESUME_CLIENT: "antigravity", HERDR_JEV_RESUME_SESSION: "antigravity:conv-2" },
      encoding: "utf8",
    });
    expect(antigravRes.status).toBe(0);
    expect(readFileSync(logPath, "utf8").trim()).toBe(`resume --to antigravity --session antigravity:conv-2 --cwd ${dir} --no-index`);

    const badRes = spawnSync("bash", [scriptPath, "resume"], {
      cwd: dir,
      env: { ...envBase, HERDR_JEV_RESUME_CLIENT: "unknown-client", HERDR_JEV_RESUME_SESSION: "antigravity:conv-3" },
      encoding: "utf8",
    });
    expect(badRes.status).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
