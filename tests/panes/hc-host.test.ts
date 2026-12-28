import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestStateDir } from "../helpers";
import { eventsFile, readEvents, summarize } from "../../src/panes/events";
import * as host from "../../src/panes/host";
import * as manager from "../../src/panes/manager";
import { main } from "../../src/panes/cli";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const base = createTestStateDir();
const state = { stateDir: base.stateDir };
const work = mkTmp("hc");
const env = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_BIN: "/opt/fake/herdr-jev", ...extra });
const log = () => readFileSync(fakes.log, "utf8").split("\n").filter(Boolean);
const ctxFor = (e: NodeJS.ProcessEnv): manager.Ctx => ({ env: e, cmd: (argv, o) => host.processCmd(argv, o) });
let counter = 0;
const id = () => `jevtest-hc${++counter}`;

beforeEach(() => {
  writeFileSync(fakes.log, "");
  state.stateDir = mkTmp("hc-state");
  process.env.HERDR_JEV_STATE_DIR = state.stateDir;
  process.env.PATH = fakes.env().PATH!;
  process.env.FAKE_LOG = fakes.log;
  process.env.FAKE_DIR = fakes.dir;
});
afterAll(() => base.cleanup());

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const original = process.stdout.write.bind(process.stdout);
  let stdout = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await run(), stdout };
  } finally {
    process.stdout.write = original;
  }
}

test("hc host creates the terminal with hc run and returns its address as the pane id", async () => {
  const e = env();
  const runId = id();
  const result = await manager.start(ctxFor(e), { runId, name: "ana", cli: "codex", model: "luna", prompt: "task", cwd: work, host: "hc", parent: "t7" });
  expect(result).toMatchObject({ runId, status: "started", host: "hc", title: "ana · codex" });
  expect(result.paneId).toMatch(/^t\d+$/);
  const run = log().find((l) => l.startsWith("hc run"))!;
  expect(run.startsWith(`hc run --json --bg --cwd ${work} --parent t7 --label herdr-jev.run=${runId} -- sh -c `)).toBe(true);
  expect(run).toContain("worker-run --cli");
  expect(run).toContain("panes pump");
  expect(run).not.toContain("sleep");
  expect(run).not.toContain("exec ");
  expect(manager.resolveEntry(ctxFor(e), runId)).toMatchObject({ host: "hc", paneId: result.paneId, parent: "t7" });
});

test("hc host passes no --parent when none was given and works without HC_TERMINAL_ID", async () => {
  const e = env();
  await manager.start(ctxFor(e), { runId: id(), cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc" });
  expect(log().find((l) => l.startsWith("hc run"))).not.toContain("--parent");
});

test("hc missing from PATH fails with reason hc_missing and creates nothing", async () => {
  const e = env();
  const ctx: manager.Ctx = { env: e, cmd: async (argv) => (argv[0] === "hc" ? { ok: false, stdout: "", stderr: "spawn hc ENOENT" } : { ok: true, stdout: "", stderr: "" }) };
  const runId = id();
  const result = await manager.start(ctx, { runId, cli: "codex", model: "luna", prompt: "t", cwd: work, host: "hc" });
  expect(result).toMatchObject({ runId, status: "failed", host: "hc", paneId: null, reason: "hc_missing" });
  expect(manager.list(ctx)).toEqual([]);
  expect(existsSync(eventsFile(runId, e))).toBe(false);
});

test("hc host maps read, send, close and state to the equivalent hc commands and no-ops the rest", async () => {
  const seen: string[][] = [];
  const answer = (stdout: string, ok = true, stderr = "") => async (argv: string[]) => {
    seen.push(argv);
    return { ok, stdout, stderr };
  };
  const hc = host.createHost("hc", {}, answer("screen text"));
  expect(hc.kind).toBe("hc");
  expect(await hc.read("t3")).toBe("screen text");
  expect(await hc.send("t3", "hello")).toBe(true);
  expect(await hc.close("t3")).toBe(true);
  expect(seen).toEqual([["hc", "read", "t3"], ["hc", "send", "t3", "hello"], ["hc", "kill", "t3"]]);
  expect(await hc.focus("t3")).toBe(false);
  expect(await hc.newTab("x", work)).toBeNull();
  expect(await hc.listTabs()).toEqual([]);
  expect(await host.createHost("hc", {}, answer('{"state":"live"}')).state("t3")).toBe("alive");
  expect(await host.createHost("hc", {}, answer('{"state":"finished"}')).state("t3")).toBe("gone");
  expect(await host.createHost("hc", {}, answer("", false, '{"error":{"kind":"not_found","message":"no terminal \\"t3\\""}}')).state("t3")).toBe("gone");
  expect(await host.createHost("hc", {}, answer("", false, "core unreachable")).state("t3")).toBe("unknown");
  expect(seen.at(-1)).toEqual(["hc", "get", "t3", "--json"]);
});

test("hc host split returns null when hc run fails or prints no address", async () => {
  const failing = host.createHost("hc", {}, async () => ({ ok: false, stdout: "", stderr: "boom" }));
  expect(await failing.split("true", work, "t")).toBeNull();
  const silent = host.createHost("hc", {}, async () => ({ ok: true, stdout: "not json", stderr: "" }));
  expect(await silent.split("true", work, "t")).toBeNull();
});

test("detection: herdr first, then hc when HC_TERMINAL_ID exists and hc is on PATH, then the rest as before", () => {
  const has = { platform: "linux" as const, hasBin: () => true };
  expect(host.detectHost({ HERDR_PANE_ID: "p", HC_TERMINAL_ID: "t1", TMUX: "x" }, has)).toBe("herdr");
  expect(host.detectHost({ HC_TERMINAL_ID: "t1", TMUX: "x" }, has)).toBe("hc");
  expect(host.detectHost({ HC_TERMINAL: "t1", TMUX: "x" }, has)).toBe("tmux");
  expect(host.detectHost({ HC_TERMINAL_ID: "t1", TMUX: "x" }, { platform: "linux", hasBin: (n) => n !== "hc" })).toBe("tmux");
  expect(host.detectHost({ HC_TERMINAL_ID: "t1" }, { platform: "linux", hasBin: () => false })).toBe("background");
  expect(host.detectHost({ TMUX: "x" }, has)).toBe("tmux");
  expect(host.detectHost({}, has)).toBe("background");
  expect(host.detectHost({ HERDR_JEV_PANE_HOST: "hc" }, { platform: "linux", hasBin: () => false })).toBe("hc");
});

test("cli: panes start --host hc prints one JSON line with runId, pane id and events file", async () => {
  const e = env();
  const promptFile = join(work, "p.txt");
  writeFileSync(promptFile, "do it");
  const out = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt-file", promptFile, "--cwd", work, "--parent", "t9"], e));
  expect(out.code).toBe(0);
  const json = JSON.parse(out.stdout.trim());
  expect(json).toMatchObject({ status: "started", host: "hc", title: expect.stringContaining("codex") });
  expect(json.runId).toMatch(/^jev-[0-9a-f]{10}$/);
  expect(json.paneId).toMatch(/^t\d+$/);
  expect(json.eventsFile).toBe(eventsFile(json.runId, e));
  expect(log().find((l) => l.startsWith("hc run"))).toContain("--parent t9");
});

test("cli: --prompt text is stored as the run prompt and a failed start exits non-zero", async () => {
  const e = env();
  const okRun = await capture(() => main(["panes", "start", "--run", id(), "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "inline task", "--cwd", work], e));
  expect(okRun.code).toBe(0);
  const started = JSON.parse(okRun.stdout.trim());
  expect(readFileSync(manager.resolveEntry(ctxFor(e), started.runId)!.promptFile, "utf8")).toBe("inline task");
  const savedPath = process.env.PATH;
  process.env.PATH = mkTmp("no-hc-path");
  let failed: { code: number; stdout: string };
  try {
    failed = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "codex", "--model", "luna", "--prompt", "x", "--cwd", work], e));
  } finally {
    process.env.PATH = savedPath;
  }
  expect(failed.code).not.toBe(0);
  expect(JSON.parse(failed.stdout.trim())).toMatchObject({ status: "failed", host: "hc", paneId: null, reason: "hc_missing" });
  const noPrompt = await capture(() => main(["panes", "start", "--host", "hc", "--cli", "codex", "--model", "luna"], e));
  expect(noPrompt.code).toBe(2);
});

test.skipIf(process.platform === "win32")("the worker line runs inside the hc terminal and the run finishes when the worker does", async () => {
  const e = env({ HERDR_JEV_BIN: join(process.cwd(), "bin", "herdr-jev.js"), FAKE_EXIT: "0" });
  process.env.FAKE_HC_EXEC = "1";
  try {
    const runId = id();
    const result = await manager.start(ctxFor(e), { runId, name: "live", cli: "agy", model: "gemini-flash", prompt: "hc task", cwd: work, host: "hc" });
    expect(result).toMatchObject({ status: "started", host: "hc" });
    expect(log().some((l) => l.startsWith("hc run"))).toBe(true);
    expect(await waitFor(() => summarize(runId, readEvents(runId, e)).state === "done")).toBe(true);
    expect(log().some((l) => l.startsWith("agy --model") && l.endsWith("-p=hc task"))).toBe(true);
  } finally {
    delete process.env.FAKE_HC_EXEC;
  }
});
