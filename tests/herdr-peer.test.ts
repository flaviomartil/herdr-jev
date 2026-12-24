import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { converseWithPeer, resolvePeerStage } from "../src/herdr/peer.js";
import type { HerdrClient } from "../src/herdr/client.js";
import { readHerdrObservedState, createHerdrClient, createProcessCommandAdapter, requiresTrustConfirmation, classifyHerdrCommandFailure } from "../src/herdr/client.js";
import { buildAgentCommand, buildInlineCommand, formatHerdrAgentName, nativeStageEffort, writeGridWorkers } from "../src/herdr/launcher.js";
import { createTestStateDir, isolateTestEnv, assertNoRealHomeStateLeaks, createTempHome, prependPath, windowsShim, tempHomeEnv } from "./helpers.js";

// Peer reservations run flock(1), which only Linux ships by default.
const flockOnly = test.skipIf(process.platform !== "linux");

let restoreEnv: () => void;
let testEnv: { stateDir: string; cleanup: () => void };

beforeEach(() => {
  restoreEnv = isolateTestEnv("TYPESAFE_API_KEY", "TYPESAFE_VAULT_ENTRY");
  testEnv = createTestStateDir();
});

afterEach(() => {
  restoreEnv();
  testEnv?.cleanup();
  assertNoRealHomeStateLeaks();
});

test("Kiro peers use an explicit native model and never invent scalar effort flags", async () => {
  const input = { source: "codex", target: "kiro", prompt: "Review a bounded task", model: "verified-kiro-model", crossHarness: "auto" };
  const peer = await resolvePeerStage(input);
  expect(buildAgentCommand(peer.client, peer.stage)).toEqual(["kiro-cli", "chat", "--trust-all-tools", "--agent", "ai-harness", "--model", "verified-kiro-model"]);
  expect(buildInlineCommand(peer.client, peer.stage, "task", true).slice(-2)).toEqual(["--no-interactive", "task"]);
  expect(nativeStageEffort("kiro", "high")).toBeUndefined();
  await expect(resolvePeerStage({ ...input, model: undefined })).rejects.toThrow("requires a verified model");
  await expect(resolvePeerStage({ ...input, effort: "high" })).rejects.toThrow("Explicit effort is unsupported");
});

test("Kiro aliases use the explicit peer model without a catalog entry", async () => {
  const enabled = process.env.HERDR_JEV_ALLOW_ALIASES;
  const alias = process.env.HERDR_JEV_ALIAS_PEER_WRAPPER;
  process.env.HERDR_JEV_ALLOW_ALIASES = "1";
  process.env.HERDR_JEV_ALIAS_PEER_WRAPPER = "kiro";
  try {
    const input = { source: "codex", target: "peer-wrapper", prompt: "Review a bounded task", crossHarness: "auto" };
    const peer = await resolvePeerStage({ ...input, model: "verified-kiro-model" });
    expect(peer.triage.rawAnswers).toMatchObject({ fallback: true, reason: "missing-api-key" });
    expect(peer.stage.client).toBe(input.target);
    expect(buildAgentCommand(peer.client, peer.stage)).toEqual(["peer-wrapper", "chat", "--trust-all-tools", "--agent", "ai-harness", "--model", "verified-kiro-model"]);
    await expect(resolvePeerStage({ ...input, model: " " })).rejects.toThrow("requires a verified model");
  } finally {
    if (enabled === undefined) delete process.env.HERDR_JEV_ALLOW_ALIASES;
    else process.env.HERDR_JEV_ALLOW_ALIASES = enabled;
    if (alias === undefined) delete process.env.HERDR_JEV_ALIAS_PEER_WRAPPER;
    else process.env.HERDR_JEV_ALIAS_PEER_WRAPPER = alias;
  }
});

test("AntiGravity preserves supported model and effort and long handles retain their unique suffix", async () => {
  const peer = await resolvePeerStage({ source: "codex", target: "antigravity", prompt: "Review design", model: "exact-agy-model", effort: "high" });
  const interactive = buildAgentCommand(peer.client, peer.stage);
  expect(interactive).toContain("exact-agy-model");
  expect(interactive).not.toContain("--effort");
  expect(buildInlineCommand(peer.client, peer.stage, "turn", true)).toContain("exact-agy-model");
  const name = formatHerdrAgentName("codex", "researcher", "very-long-model-name-that-exceeds-name-limit", "unique123");
  expect(name.length).toBeLessThanOrEqual(32);
  expect(name.endsWith("-unique123")).toBe(true);
  expect(name).not.toBe(formatHerdrAgentName("codex", "researcher", "very-long-model-name-that-exceeds-name-limit", "unique456"));
  expect(buildAgentCommand(peer.client, { ...peer.stage, effort: "xhigh" })).not.toContain("--effort");
  expect(nativeStageEffort("antigravity", "high")).toBeUndefined();
  expect(nativeStageEffort("kimi", "high")).toBeUndefined();
});

test("idle snapshots do not claim task or turn completion", async () => {
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = {
    getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "idle-no-task", agent_status: "idle" } } })),
    readAgent: async () => ok("no task submitted"),
  } as unknown as HerdrClient;
  const read = JSON.parse(await converseWithPeer({ target: "idle-peer" }, herdr));
  expect(read.state).toBe("idle");
  expect(read.completed).toBeUndefined();
  expect(read.observedStateOnly).toBe(true);
});

test("native deadlines can exceed the adapter default", async () => {
  const run = createProcessCommandAdapter({ timeoutMs: 5 });
  const result = await run([process.execPath, "-e", "setTimeout(()=>console.log('finished'),50)", "--", "--timeout", "30000"]);
  expect(result.ok).toBe(true);
  const timedOut = await run([process.execPath, "-e", "setTimeout(()=>console.log('finished'),50)"]);
  expect(timedOut.ok).toBe(false);
  expect(classifyHerdrCommandFailure(timedOut)).toBe("unknown");
});

test("output beyond the adapter cap is reported instead of silently discarded", async () => {
  const run = createProcessCommandAdapter({ maxOutputBytes: 64 });
  const result = await run([process.execPath, "-e", "process.stdout.write('x'.repeat(500))"]);
  expect(result.ok).toBe(false);
  expect(result.stderr).toContain("output_truncated");
});

test("truncated output is unknown and a truncated stderr alone keeps the exit result", async () => {
  const run = createProcessCommandAdapter({ maxOutputBytes: 64 });
  const truncated = await run([process.execPath, "-e", "process.stdout.write('x'.repeat(500))"]);
  expect(classifyHerdrCommandFailure(truncated)).toBe("unknown");
  const stderrOnly = await run([process.execPath, "-e", "process.stderr.write('y'.repeat(500))"]);
  expect(stderrOnly.ok).toBe(true);
  expect(stderrOnly.stderr).toContain("output_truncated");
});

test("a blocked submission cannot become a working launch acknowledgement", async () => {
  let command: readonly string[] = [];
  const client = createHerdrClient(async args => {
    command = args;
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ state: "blocked" }) };
  });
  const response = await client.prompt({ target: "peer", text: "task", wait: true, waitForStart: true });
  expect(command).toContain("blocked");
  expect(command).toContain("--timeout");
  expect(response.ok).toBe(false);
  expect(classifyHerdrCommandFailure(response)).toBe("unknown");
});

test("default explicit peer operation lets Jev choose another harness", async () => {
  const saved = process.env.HERDR_JEV_CROSS_HARNESS;
  delete process.env.HERDR_JEV_CROSS_HARNESS;
  try {
    const peer = await resolvePeerStage({ source: "codex", role: "advisor", prompt: "Give an opinion" });
    expect(peer.client).toBe("claude");
  } finally {
    if (saved === undefined) delete process.env.HERDR_JEV_CROSS_HARNESS;
    else process.env.HERDR_JEV_CROSS_HARNESS = saved;
  }
});

test("explicit targets honor configured restrictions without substitution", async () => {
  await expect(resolvePeerStage({ source: "codex", target: "claude", prompt: "Review", crossHarness: "disabled" })).rejects.toThrow("disallowed");
  await expect(resolvePeerStage({ source: "codex", target: "claude", prompt: "Review", crossHarness: "codex:antigravity" })).rejects.toThrow("disallowed");
  expect((await resolvePeerStage({ source: "codex", target: "claude", prompt: "Review", crossHarness: "codex:claude" })).client).toBe("claude");
});

test("an explicit target whose CLI does not own the explicit model is refused before launch", async () => {
  const input = { source: "claude", prompt: "Review", crossHarness: "auto" };
  await expect(resolvePeerStage({ ...input, target: "codex", model: "claude-opus-5-6" })).rejects.toThrow("Model claude-opus-5-6 belongs to claude or antigravity, not codex");
  await expect(resolvePeerStage({ ...input, target: "claude", model: "gpt-6.2-sol" })).rejects.toThrow("Model gpt-6.2-sol belongs to codex, not claude");
  await expect(resolvePeerStage({ ...input, source: "codex", target: "claude", model: "gpt-9-nova" })).rejects.toThrow("Model gpt-9-nova belongs to codex, not claude");
  await expect(resolvePeerStage({ ...input, source: "codex", target: "claude", model: "gpt-6.2-sol", crossHarness: "disabled" })).rejects.toThrow("disallowed");
  const message = await resolvePeerStage({ ...input, target: "kimi", model: "claude-opus-5-6" }).catch((error: Error) => error.message);
  expect(message).toBe("Model claude-opus-5-6 belongs to claude or antigravity, not kimi");
});

test("the refusal for an explicit target never names the multi-vendor host for a bare id its providers only wrap", async () => {
  const input = { source: "claude", prompt: "Review", crossHarness: "auto" };
  await withDiscovered({ opencode: ["bynara/claude-opus-5-6", "amazon-bedrock/us.anthropic.claude-opus-5-6", "bynara/gpt-6.2-sol"] }, async () => {
    await expect(resolvePeerStage({ ...input, target: "codex", model: "claude-opus-5-6" })).rejects.toThrow("Model claude-opus-5-6 belongs to claude or antigravity, not codex");
    await expect(resolvePeerStage({ ...input, target: "claude", model: "gpt-6.2-sol" })).rejects.toThrow("Model gpt-6.2-sol belongs to codex, not claude");
    const message = await resolvePeerStage({ ...input, target: "kimi", model: "claude-opus-5-6" }).catch((error: Error) => error.message);
    expect(message).toBe("Model claude-opus-5-6 belongs to claude or antigravity, not kimi");
    expect((await resolvePeerStage({ ...input, target: "opencode", model: "gpt-6.2-sol" })).client).toBe("opencode");
  });
});

test("an explicit target is refused for an id only the multi-vendor host lists behind a provider", async () => {
  const input = { source: "claude", prompt: "Review", crossHarness: "auto" };
  await withDiscovered({ opencode: ["opencode-go/glm-5.3-flash"] }, async () => {
    await expect(resolvePeerStage({ ...input, target: "claude", model: "glm-5.3-flash" })).rejects.toThrow("Model glm-5.3-flash belongs to opencode, not claude");
    await expect(resolvePeerStage({ ...input, target: "codex", model: "glm-5.3-flash" })).rejects.toThrow("Model glm-5.3-flash belongs to opencode, not codex");
    expect((await resolvePeerStage({ ...input, target: "opencode", model: "glm-5.3-flash" })).client).toBe("opencode");
  });
});

test("an explicit target keeps its model when the repo cannot tell or the CLI hosts it", async () => {
  const input = { source: "claude", prompt: "Review", crossHarness: "auto" };
  expect((await resolvePeerStage({ ...input, target: "claude", model: "claude-opus-5-6" })).stage.model).toBe("claude-opus-5-6");
  expect((await resolvePeerStage({ ...input, target: "claude", model: "opus" })).client).toBe("claude");
  expect((await resolvePeerStage({ ...input, target: "antigravity", model: "claude-opus-5-5" })).client).toBe("antigravity");
  expect((await resolvePeerStage({ ...input, target: "antigravity", model: "gpt-oss-120b" })).stage.model).toBe("gpt-oss-120b");
  expect((await resolvePeerStage({ ...input, target: "antigravity", model: "exact-agy-model" })).stage.model).toBe("exact-agy-model");
  expect((await resolvePeerStage({ ...input, target: "kiro", model: "claude-sonnet-5-5" })).stage.model).toBe("claude-sonnet-5-5");
  await expect(resolvePeerStage({ ...input, target: "kiro", model: undefined })).rejects.toThrow("requires a verified model");
});

test("an explicit alias target is never second-guessed about its model", async () => {
  const restore = isolateTestEnv("HERDR_JEV_ALLOW_ALIASES", "HERDR_JEV_ALIAS_PEER_CLAUDE");
  process.env.HERDR_JEV_ALLOW_ALIASES = "1";
  process.env.HERDR_JEV_ALIAS_PEER_CLAUDE = "claude";
  try {
    const peer = await resolvePeerStage({ source: "codex", target: "peer-claude", prompt: "Review", model: "gpt-6.2-sol", crossHarness: "auto" });
    expect(peer.client).toBe("peer-claude");
    expect(peer.stage.model).toBe("gpt-6.2-sol");
  } finally {
    restore();
  }
});

async function withDiscovered<T>(discovered: Record<string, string[]>, run: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "herdr-jev-peer-config-"));
  const saved = process.env.HERDR_JEV_CONFIG_DIR;
  process.env.HERDR_JEV_CONFIG_DIR = dir;
  try {
    const ids = Object.fromEntries(Object.entries(discovered).map(([client, list]) => [client, { ids: list }]));
    writeFileSync(join(dir, "models.local.json"), JSON.stringify({ schemaVersion: 1, updatedAt: "2026-12-23T00:00:00.000Z", clients: {}, discovered: ids }));
    return await run();
  } finally {
    if (saved === undefined) delete process.env.HERDR_JEV_CONFIG_DIR;
    else process.env.HERDR_JEV_CONFIG_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an explicit target is only refused for a model it cannot run when another CLI can", async () => {
  const input = { source: "claude", prompt: "Review", crossHarness: "auto" };
  await withDiscovered({ antigravity: ["gpt-oss-120b-medium"] }, async () => {
    await expect(resolvePeerStage({ ...input, target: "antigravity", model: "gpt-6.3-sol" })).rejects.toThrow("Model gpt-6.3-sol belongs to codex, not antigravity");
    expect((await resolvePeerStage({ ...input, target: "antigravity", model: "gpt-oss-120b-medium" })).stage.model).toBe("gpt-oss-120b-medium");
  });
});

test("an explicit Claude target accepts an id only antigravity discovered, since it is of Claude's family", async () => {
  await withDiscovered({ antigravity: ["claude-sonnet-4-6"] }, async () => {
    const peer = await resolvePeerStage({ source: "claude", prompt: "Review", crossHarness: "auto", target: "claude", model: "claude-sonnet-4-6" });
    expect(peer.client).toBe("claude");
    expect(peer.stage.model).toBe("claude-sonnet-4-6");
  });
});

test("Cursor and Kiro targets are never second-guessed about their model", async () => {
  const input = { source: "claude", prompt: "Review", crossHarness: "auto" };
  for (const model of ["gpt-5", "claude-opus-5-6", "gemini-4-neon", "exact-agy-model"]) {
    const peer = await resolvePeerStage({ ...input, target: "cursor", model });
    expect(peer.client).toBe("cursor");
    expect(peer.stage.model).toBe(model);
  }
  expect((await resolvePeerStage({ ...input, target: "kiro", model: "gpt-5" })).stage.model).toBe("gpt-5");
});

test("an explicit opencode target is never refused for its model, since opencode hosts several vendors", async () => {
  const input = { source: "claude", prompt: "Review", crossHarness: "auto" };
  for (const model of ["gpt-6-luna", "gpt-6.2-sol", "claude-opus-5-6", "exact-agy-model"]) {
    const peer = await resolvePeerStage({ ...input, target: "opencode", model });
    expect(peer.client).toBe("opencode");
    expect(peer.stage.model).toBe(model);
  }
});

test("peer aliases inherit external routes but need an explicit route to their base", async () => {
  const restore = isolateTestEnv("HERDR_JEV_ALLOW_ALIASES", "HERDR_JEV_ALIAS_STUDIO");
  process.env.HERDR_JEV_ALLOW_ALIASES = "1";
  process.env.HERDR_JEV_ALIAS_STUDIO = "claude";
  try {
    const input = { source: "studio", target: "claude", prompt: "Review", crossHarness: "claude:kimi;codex:studio" };
    await expect(resolvePeerStage(input)).rejects.toThrow("disallowed");
    expect((await resolvePeerStage({ ...input, target: "kimi" })).client).toBe("kimi");
    expect((await resolvePeerStage({ ...input, crossHarness: "studio:claude" })).client).toBe("claude");
  } finally {
    restore();
  }
});

test("peer names cannot override the actual observed state", () => {
  expect(readHerdrObservedState({ ok: true, code: 0, stderr: "", stdout: JSON.stringify({ result: { agent: { name: "timeout-worker", agent_status: "done" } } }) })).toBe("done");
});

test("ordinary trust questions do not impersonate current approval controls", () => {
  const result = (stdout: string) => ({ ok: true, code: 0, stderr: "", stdout });
  expect(requiresTrustConfirmation(result("User: Do you trust this design?\nAssistant: Yes, I trust the directory structure."))).toBe(false);
  expect(requiresTrustConfirmation(result("❯ No, exit\n  Yes, I trust this folder\nEnter to confirm · Esc to cancel"))).toBe(true);
  expect(requiresTrustConfirmation(result("❯ 1. Yes, I trust this folder\n2. No, exit\nEnter to confirm"))).toBe(true);
  expect(classifyHerdrCommandFailure({ ok: false, code: 1, stdout: JSON.stringify({ error: { code: "agent_prompt_stalled" } }), stderr: "" })).toBe("unknown");
});

test("peer reply waits accept native idle without changing canonical completion waits", async () => {
  const commands: readonly string[][] = [];
  const client = createHerdrClient(async args => {
    (commands as string[][]).push([...args]);
    return { ok: true, code: 0, stderr: "", stdout: JSON.stringify({ state: "idle" }) };
  });
  expect((await client.prompt({ target: "peer", text: "turn", wait: true, waitForReply: true })).ok).toBe(true);
  expect(commands[0]).toContain("idle");
  expect((await client.waitFor({ target: "peer" })).ok).toBe(false);
  await client.readAgent!("peer");
  expect(commands.at(-1)).toContain("visible");
});

flockOnly("process exit releases a peer reservation", async () => {
  const pane = `crash-peer-${process.pid}`;
  const module = new URL("../src/herdr/peer.ts", import.meta.url).pathname;
  const code = `import {converseWithPeer} from ${JSON.stringify(module)};
const ok=stdout=>({ok:true,code:0,stdout,stderr:""});
await converseWithPeer({target:"crash-peer",text:"turn"},{getAgent:async()=>ok(JSON.stringify({result:{agent:{pane_id:${JSON.stringify(pane)},agent_status:"done"}}})),readAgent:async()=>ok("ready"),prompt:async()=>{console.log("reserved");await new Promise(()=>{});}});`;
  const child = Bun.spawn([process.execPath, "-e", code], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  try {
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("reserved");
  } finally { child.kill("SIGKILL"); await child.exited; }
  await Bun.sleep(100);
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = { getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: pane, agent_status: "done" } } })),
    readAgent: async () => ok("recovered") } as unknown as HerdrClient;
  expect(JSON.parse(await converseWithPeer({ target: "crash-peer" }, herdr)).output).toBe("recovered");
});

test("waiting for a working peer happens before reading its terminal", async () => {
  let finished = false;
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = {
    getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "test-wait-peer", agent_status: "working" } } })),
    waitFor: async () => { finished = true; return ok("done"); },
    readAgent: async () => { expect(finished).toBe(true); return ok("completed response"); },
  } as unknown as HerdrClient;
  expect(JSON.parse(await converseWithPeer({ target: "waiting-peer", wait: true }, herdr)).output).toBe("completed response");
});

test("explicit peer preserves another harness, exact model and effort", async () => {
  const peer = await resolvePeerStage({ source: "codex", target: "claude", prompt: "Review architecture", model: "sonnet", effort: "high" });
  expect(peer.client).toBe("claude");
  expect(peer.stage.model).toBe("sonnet");
  expect(peer.stage.effort).toBe("high");
  await expect(resolvePeerStage({ source: "codex", target: "missing", prompt: "hello" })).rejects.toThrow("Unknown peer harness");
});

flockOnly("conversation reuses the peer handle and rejects overlapping turns", async () => {
  let state = "done";
  const messages: string[] = [];
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = {
    readAgent: async () => ok("response"),
    getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "test-peer", agent_status: state } } })),
    prompt: async (input: { target: string; text: string }) => { messages.push(`${input.target}:${input.text}`); return ok("done"); },
  } as unknown as HerdrClient;
  expect(JSON.parse(await converseWithPeer({ target: "peer-existing", text: "next turn", wait: true }, herdr))).toMatchObject({ output: "response", lineLimit: 2000 });
  expect(messages).toEqual(["peer-existing:next turn"]);
  state = "working";
  await expect(converseWithPeer({ target: "peer-existing", text: "overlap" }, herdr)).rejects.toThrow("working");
  expect(messages.length).toBe(1);
});

flockOnly("an expected pane rejects a replacement agent on the same pane before reading or sending", async () => {
  const original = { pane_id: "w1:p1", agent_status: "idle", name: "worker", tokens: { jev_handle: "worker" },
    agent: "claude", terminal_id: "t1", agent_session: { kind: "id", value: "s1" } };
  const calls: string[] = [];
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  for (const change of [{ name: "other" }, { tokens: { jev_handle: "other" } }, { agent: "kimi" },
    { terminal_id: "t2" }, { agent_session: { kind: "id", value: "s2" } }]) {
    const herdr = {
      getAgent: async (target: string) => ok(JSON.stringify({ agent: target === "worker" ? original : { ...original, ...change } })),
      readAgent: async () => { calls.push("read"); return ok(""); },
      prompt: async () => { calls.push("prompt"); return ok(""); },
    } as unknown as HerdrClient;
    await expect(converseWithPeer({ target: "worker", expectedPaneId: "w1:p1", text: "hello" }, herdr))
      .rejects.toThrow("Peer pane identity changed");
  }
  expect(calls).toEqual([]);
});

flockOnly("the first pane lookup pins a session absent from the handle lookup", async () => {
  let session = "s1";
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = {
    getAgent: async (target: string) => ok(JSON.stringify({ agent: {
      pane_id: "w1:p1", agent_status: "idle", name: "worker",
      agent_session: target === "worker" ? undefined : { kind: "id", value: session },
    } })),
    readAgent: async () => { session = "s2"; return ok(""); },
    prompt: async () => { throw new Error("unexpected delivery"); },
  } as unknown as HerdrClient;
  await expect(converseWithPeer({ target: "worker", expectedPaneId: "w1:p1", text: "hello" }, herdr))
    .rejects.toThrow("Peer pane identity changed");
});

flockOnly("a replacement during the screen read cannot receive the previous agent's message", async () => {
  let name = "worker";
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = {
    getAgent: async () => ok(JSON.stringify({ agent: { name, pane_id: "w1:p1", agent_status: "idle" } })),
    readAgent: async () => { name = "replacement"; return ok(""); },
    prompt: async () => { throw new Error("unexpected delivery"); },
  } as unknown as HerdrClient;
  await expect(converseWithPeer({ target: "worker", expectedPaneId: "w1:p1", text: "hello" }, herdr))
    .rejects.toThrow("Peer pane identity changed");
});

flockOnly("simultaneous turns through different handles reserve the same pane", async () => {
  let finish!: () => void;
  let started!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = {
    readAgent: async () => ok("response"),
    getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "test-concurrent-peer", agent_status: "done" } } })),
    prompt: async () => { started(); await pending; return ok(""); },
  } as unknown as HerdrClient;
  const first = converseWithPeer({ target: "named-peer", text: "one" }, herdr);
  await start;
  try {
    expect(JSON.parse(await converseWithPeer({ target: "test-concurrent-peer" }, herdr)).output).toBe("response");
    await expect(converseWithPeer({ target: "test-concurrent-peer", text: " ", wait: true }, herdr)).rejects.toThrow("A nonempty message is required");
    await expect(converseWithPeer({ target: "test-concurrent-peer", text: "two" }, herdr)).rejects.toThrow("reserved");
  }
  finally { finish(); await first; }
});

flockOnly("blocked and unknown replies are not reported as completed answers", async () => {
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  for (const state of ["blocked", "unknown"]) {
    const herdr = {
      getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "test-reply-state", agent_status: "done" } } })),
      readAgent: async () => ok("response"),
      prompt: async () => ok(JSON.stringify({ state })),
      waitFor: async () => ok(JSON.stringify({ state })),
    } as unknown as HerdrClient;
    await expect(converseWithPeer({ target: "peer", text: "turn", wait: true }, herdr)).rejects.toThrow(state);
    await expect(converseWithPeer({ target: "peer", wait: true }, herdr)).rejects.toThrow(state);
  }
});

flockOnly("broadcast fan-out sends sequentially to tracked grid workers and prunes dead panes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-fanout-"));
  const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = dir;
  try {
    const callerPane = "caller-pane";
    writeGridWorkers(callerPane, ["worker-1", "worker-2", "worker-dead", callerPane]);

    const prompted: Array<{ target: string; text: string; wait?: boolean; waitForStart?: boolean; waitForReply?: boolean }> = [];
    const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
    const herdr = {
      paneLayout: async () => ok(JSON.stringify({
        panes: [{ id: callerPane }, { id: "worker-1" }, { id: "worker-2" }]
      })),
      getAgent: async (target: string) => {
        if (target === "worker-1") return ok(JSON.stringify({ result: { agent: { name: "agent-alpha", pane_id: "worker-1", agent_status: "idle" } } }));
        if (target === "worker-2") return ok(JSON.stringify({ result: { agent: { name: "agent-beta", pane_id: "worker-2", agent_status: "done" } } }));
        if (target === "agent-alpha") return ok(JSON.stringify({ result: { agent: { name: "agent-alpha", pane_id: "worker-1", agent_status: "idle" } } }));
        if (target === "agent-beta") return ok(JSON.stringify({ result: { agent: { name: "agent-beta", pane_id: "worker-2", agent_status: "done" } } }));
        return { ok: false, code: 1, stdout: "", stderr: "not found" };
      },
      readAgent: async () => ok("snapshot output"),
      prompt: async (input: any) => {
        prompted.push(input);
        return ok(JSON.stringify({ state: "working" }));
      },
    } as unknown as HerdrClient;

    const result = await converseWithPeer({ all: true, text: "broadcast update", callerPaneId: callerPane }, herdr);
    const parsed = JSON.parse(result);
    expect(parsed).toEqual([
      { agent: "agent-alpha", paneId: "worker-1", acknowledged: true, state: "working" },
      { agent: "agent-beta", paneId: "worker-2", acknowledged: true, state: "working" },
    ]);
    expect(prompted.length).toBe(2);
    expect(prompted[0].target).toBe("agent-alpha");
    expect(prompted[0].text).toBe("broadcast update");
    expect(prompted[1].target).toBe("agent-beta");
    expect(prompted[1].text).toBe("broadcast update");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (savedStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = savedStateDir;
  }
});

flockOnly("broadcast honors --wait waiting on each peer with shared timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-wait-"));
  const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = dir;
  try {
    const callerPane = "caller-pane";
    writeGridWorkers(callerPane, ["worker-1", "worker-2"]);

    const prompted: Array<{ target: string; wait?: boolean; waitForReply?: boolean; timeoutMs?: number }> = [];
    const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
    const herdr = {
      getAgent: async (target: string) => {
        if (target === "worker-1") return ok(JSON.stringify({ result: { agent: { name: "agent-1", pane_id: "worker-1", agent_status: "idle" } } }));
        if (target === "worker-2") return ok(JSON.stringify({ result: { agent: { name: "agent-2", pane_id: "worker-2", agent_status: "idle" } } }));
        if (target === "agent-1") return ok(JSON.stringify({ result: { agent: { name: "agent-1", pane_id: "worker-1", agent_status: "idle" } } }));
        if (target === "agent-2") return ok(JSON.stringify({ result: { agent: { name: "agent-2", pane_id: "worker-2", agent_status: "idle" } } }));
        return { ok: false, code: 1, stdout: "", stderr: "not found" };
      },
      readAgent: async () => ok("worker output"),
      prompt: async (input: any) => {
        prompted.push(input);
        return ok(JSON.stringify({ state: "done" }));
      },
    } as unknown as HerdrClient;

    const result = await converseWithPeer({ all: true, text: "run task", wait: true, timeoutMs: 50000, callerPaneId: callerPane }, herdr);
    const parsed = JSON.parse(result);
    expect(parsed).toEqual([
      { agent: "agent-1", paneId: "worker-1", acknowledged: true, state: "done" },
      { agent: "agent-2", paneId: "worker-2", acknowledged: true, state: "done" },
    ]);
    expect(prompted[0].waitForReply).toBe(true);
    expect(prompted[0].timeoutMs).toBeLessThanOrEqual(50000);
    expect(prompted[1].waitForReply).toBe(true);
    expect(prompted[1].timeoutMs).toBeLessThanOrEqual(50000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (savedStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = savedStateDir;
  }
});

flockOnly("broadcast excludes specified handles by name and paneId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-exclude-"));
  const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = dir;
  try {
    const callerPane = "caller-pane";
    writeGridWorkers(callerPane, ["worker-1", "worker-2", "worker-3"]);

    const prompted: string[] = [];
    const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
    const herdr = {
      getAgent: async (target: string) => {
        if (target === "worker-1" || target === "agent-1") return ok(JSON.stringify({ result: { agent: { name: "agent-1", pane_id: "worker-1", agent_status: "idle" } } }));
        if (target === "worker-2" || target === "agent-2") return ok(JSON.stringify({ result: { agent: { name: "agent-2", pane_id: "worker-2", agent_status: "idle" } } }));
        if (target === "worker-3" || target === "agent-3") return ok(JSON.stringify({ result: { agent: { name: "agent-3", pane_id: "worker-3", agent_status: "idle" } } }));
        return { ok: false, code: 1, stdout: "", stderr: "not found" };
      },
      readAgent: async () => ok("output"),
      prompt: async (input: any) => {
        prompted.push(input.target);
        return ok(JSON.stringify({ state: "working" }));
      },
    } as unknown as HerdrClient;

    const result = await converseWithPeer({ all: true, text: "msg", exclude: "agent-2, worker-3", callerPaneId: callerPane }, herdr);
    const parsed = JSON.parse(result);
    expect(parsed).toEqual([
      { agent: "agent-1", paneId: "worker-1", acknowledged: true, state: "working" },
    ]);
    expect(prompted).toEqual(["agent-1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (savedStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = savedStateDir;
  }
});

flockOnly("broadcast collects per-peer results on partial failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-partial-fail-"));
  const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = dir;
  try {
    const callerPane = "caller-pane";
    writeGridWorkers(callerPane, ["worker-1", "worker-2", "worker-3"]);

    const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
    const herdr = {
      getAgent: async (target: string) => {
        if (target === "worker-1" || target === "agent-1") return ok(JSON.stringify({ result: { agent: { name: "agent-1", pane_id: "worker-1", agent_status: "idle" } } }));
        if (target === "worker-2" || target === "agent-2") return ok(JSON.stringify({ result: { agent: { name: "agent-2", pane_id: "worker-2", agent_status: "working" } } }));
        if (target === "worker-3" || target === "agent-3") return ok(JSON.stringify({ result: { agent: { name: "agent-3", pane_id: "worker-3", agent_status: "idle" } } }));
        return { ok: false, code: 1, stdout: "", stderr: "not found" };
      },
      readAgent: async () => ok("output"),
      prompt: async (input: any) => {
        if (input.target === "agent-3" || input.target === "worker-3") {
          return { ok: false, code: 1, stdout: "", stderr: "connection lost" };
        }
        return ok(JSON.stringify({ state: "working" }));
      },
    } as unknown as HerdrClient;

    const result = await converseWithPeer({ all: true, text: "batch command", callerPaneId: callerPane }, herdr);
    const parsed = JSON.parse(result);
    expect(parsed).toEqual([
      { agent: "agent-1", paneId: "worker-1", acknowledged: true, state: "working" },
      { agent: "agent-2", paneId: "worker-2", acknowledged: false, state: "working" },
      { agent: "agent-3", paneId: "worker-3", acknowledged: false, state: "idle" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (savedStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = savedStateDir;
  }
});

test("mutual exclusivity of target and --all", async () => {
  await expect(converseWithPeer({ target: "some-agent", all: true, text: "msg" })).rejects.toThrow("mutually exclusive");
  await expect(converseWithPeer({ all: true, text: "" })).rejects.toThrow("nonempty message");
});

test("peer-message CLI enforces mutual exclusivity of <agent> and --all", async () => {
  const cliPath = join(import.meta.dir, "../src/cli.ts");
  const child = Bun.spawn([process.execPath, "run", cliPath, "peer-message", "worker-1", "hello", "--all"], {
    env: { ...process.env, ...tempHomeEnv() },
    stderr: "pipe",
    stdout: "pipe",
  });
  const exitCode = await child.exited;
  const stderr = await new Response(child.stderr).text();
  expect(exitCode).toBe(1);
  expect(stderr).toContain("Cannot specify both <agent> and --all");
});

flockOnly("peer-message CLI exits code 1 if any worker send was not acknowledged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-cli-fail-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const mockHerdr = join(binDir, "herdr");
  writeFileSync(mockHerdr, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "agent" && args[1] === "get") {
  const target = args[2];
  if (target === "w1") {
    console.log(JSON.stringify({ result: { agent: { name: "w1", pane_id: "w1", agent_status: "idle" } } }));
    process.exit(0);
  }
  if (target === "w2") {
    console.log(JSON.stringify({ result: { agent: { name: "w2", pane_id: "w2", agent_status: "working" } } }));
    process.exit(0);
  }
}
if (args[0] === "agent" && args[1] === "read") {
  console.log("ok");
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") {
  console.log(JSON.stringify({ state: "working" }));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const callerPane = "caller-pane";
  const stateDir = join(dir, "state");
  const gridDir = join(stateDir, "grid");
  mkdirSync(gridDir, { recursive: true });
  writeFileSync(join(gridDir, `${callerPane}.json`), JSON.stringify({ workerPaneIds: ["w1", "w2"] }));

  const cliPath = join(import.meta.dir, "../src/cli.ts");
  const child = Bun.spawn([process.execPath, "run", cliPath, "peer-message", "--all", "hello"], {
    env: {
      ...process.env,
      PATH: prependPath(binDir, process.env.PATH),
      HERDR_BIN_PATH: windowsShim(mockHerdr),
      HERDR_JEV_STATE_DIR: stateDir,
      HERDR_PANE_ID: callerPane,
      ...tempHomeEnv(),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await child.exited;
  const stdout = await new Response(child.stdout).text();
  expect(exitCode).toBe(1);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed).toEqual([
    { agent: "w1", paneId: "w1", acknowledged: true, state: "working" },
    { agent: "w2", paneId: "w2", acknowledged: false, state: "working" },
  ]);
  rmSync(dir, { recursive: true, force: true });
});

flockOnly("peer-message CLI exits code 0 when all workers acknowledge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-cli-ok-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const mockHerdr = join(binDir, "herdr");
  writeFileSync(mockHerdr, `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "agent" && args[1] === "get") {
  console.log(JSON.stringify({ result: { agent: { name: args[2], pane_id: args[2], agent_status: "idle" } } }));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "read") {
  console.log("ok");
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "prompt") {
  console.log(JSON.stringify({ state: "working" }));
  process.exit(0);
}
process.exit(1);
`, { mode: 0o755 });

  const callerPane = "caller-pane";
  const stateDir = join(dir, "state");
  const gridDir = join(stateDir, "grid");
  mkdirSync(gridDir, { recursive: true });
  writeFileSync(join(gridDir, `${callerPane}.json`), JSON.stringify({ workerPaneIds: ["w1", "w2"] }));

  const cliPath = join(import.meta.dir, "../src/cli.ts");
  const child = Bun.spawn([process.execPath, "run", cliPath, "peer-message", "--all", "hello"], {
    env: {
      ...process.env,
      PATH: prependPath(binDir, process.env.PATH),
      HERDR_BIN_PATH: windowsShim(mockHerdr),
      HERDR_JEV_STATE_DIR: stateDir,
      HERDR_PANE_ID: callerPane,
      ...tempHomeEnv(),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await child.exited;
  const stdout = await new Response(child.stdout).text();
  expect(exitCode).toBe(0);
  const parsed = JSON.parse(stdout.trim());
  expect(parsed).toEqual([
    { agent: "w1", paneId: "w1", acknowledged: true, state: "working" },
    { agent: "w2", paneId: "w2", acknowledged: true, state: "working" },
  ]);
  rmSync(dir, { recursive: true, force: true });
});

flockOnly("broadcast includes --tab workers via listPanes and reconciles moved terminalId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "herdr-tab-fanout-"));
  const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = dir;
  try {
    const callerPane = "caller-pane";
    writeGridWorkers(callerPane, [
      { paneId: "tab-worker-pane", handle: "tab-agent", layout: "tab" },
      { paneId: "old-pane-id", terminalId: "term-moved", handle: "moved-agent", layout: "grid" },
    ]);

    const prompted: string[] = [];
    const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
    const herdr = {
      listPanes: async () => ok(JSON.stringify({
        result: {
          panes: [
            { pane_id: callerPane, terminal_id: "term-caller" },
            { pane_id: "tab-worker-pane", terminal_id: "term-tab" },
            { pane_id: "new-pane-id", terminal_id: "term-moved" },
          ],
        },
      })),
      paneLayout: async () => {
        throw new Error("paneLayout should not be preferred over listPanes");
      },
      getAgent: async (target: string) => {
        if (target === "tab-worker-pane" || target === "tab-agent") {
          return ok(JSON.stringify({ result: { agent: { name: "tab-agent", pane_id: "tab-worker-pane", agent_status: "idle" } } }));
        }
        if (target === "new-pane-id" || target === "moved-agent") {
          return ok(JSON.stringify({ result: { agent: { name: "moved-agent", pane_id: "new-pane-id", agent_status: "idle" } } }));
        }
        return { ok: false, code: 1, stdout: "", stderr: "not found" };
      },
      readAgent: async () => ok("ready"),
      prompt: async (input: any) => {
        prompted.push(input.target);
        return ok(JSON.stringify({ state: "working" }));
      },
    } as unknown as HerdrClient;

    const result = JSON.parse(await converseWithPeer({ all: true, text: "sync", callerPaneId: callerPane }, herdr));
    expect(result).toEqual([
      { agent: "tab-agent", paneId: "tab-worker-pane", acknowledged: true, state: "working" },
      { agent: "moved-agent", paneId: "new-pane-id", acknowledged: true, state: "working" },
    ]);
    expect(prompted).toEqual(["tab-agent", "moved-agent"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (savedStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = savedStateDir;
  }
});

flockOnly("converseWithPeer holds on human draft in ANSI prompt box and allows faint placeholder", async () => {
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  let promptCalls = 0;

  const withHumanDraft = {
    getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "draft-pane", agent_status: "idle" } } })),
    readAgent: async (_t: string, _l?: number, _s?: string, format?: string) => {
      expect(format).toBe("ansi");
      return ok("\x1b[0m❯ unfinished human message\n? for shortcuts");
    },
    prompt: async () => { promptCalls++; return ok(JSON.stringify({ state: "working" })); },
  } as unknown as HerdrClient;

  await expect(converseWithPeer({ target: "draft-peer", text: "hello" }, withHumanDraft)).rejects.toThrow("draft_hold");
  expect(promptCalls).toBe(0);

  const withPlaceholder = {
    getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "placeholder-pane", agent_status: "idle" } } })),
    readAgent: async () => ok("\x1b[0m❯ \x1b[2mAsk Claude to do anything\x1b[0m\n? for shortcuts"),
    prompt: async () => { promptCalls++; return ok(JSON.stringify({ state: "working" })); },
  } as unknown as HerdrClient;

  const sent = JSON.parse(await converseWithPeer({ target: "placeholder-peer", text: "hello" }, withPlaceholder));
  expect(sent.acknowledged).toBe(true);
  expect(promptCalls).toBe(1);
});

flockOnly("converseWithPeer reports classified error category when prompt fails", async () => {
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  const herdr = {
    getAgent: async () => ok(JSON.stringify({ result: { agent: { pane_id: "err-pane", agent_status: "idle" } } })),
    readAgent: async () => ok("ready"),
    prompt: async () => ({ ok: false, code: 1, stdout: JSON.stringify({ error: { code: "agent_not_ready", message: "warming up" } }), stderr: "" }),
  } as unknown as HerdrClient;

  await expect(converseWithPeer({ target: "err-peer", text: "hello" }, herdr)).rejects.toThrow(
    /Message acknowledgement uncertain \(temporary_no_event:agent_not_ready\).*warming up/,
  );
});

flockOnly("broadcastPeerMessage propagates fail-closed caller resolution in HERDR_ENV=1 and excludes by record.handle", async () => {
  const savedHerdrEnv = process.env.HERDR_ENV;
  const savedPaneId = process.env.HERDR_PANE_ID;
  const savedSourcePaneId = process.env.HERDR_JEV_SOURCE_PANE_ID;
  process.env.HERDR_ENV = "1";
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_JEV_SOURCE_PANE_ID;
  try {
    await expect(converseWithPeer({ all: true, text: "hello" })).rejects.toThrow("Caller pane unavailable");
  } finally {
    if (savedHerdrEnv === undefined) delete process.env.HERDR_ENV;
    else process.env.HERDR_ENV = savedHerdrEnv;
    if (savedPaneId === undefined) delete process.env.HERDR_PANE_ID;
    else process.env.HERDR_PANE_ID = savedPaneId;
    if (savedSourcePaneId === undefined) delete process.env.HERDR_JEV_SOURCE_PANE_ID;
    else process.env.HERDR_JEV_SOURCE_PANE_ID = savedSourcePaneId;
  }

  const dir = mkdtempSync(join(tmpdir(), "herdr-handle-excl-"));
  const savedStateDir = process.env.HERDR_JEV_STATE_DIR;
  process.env.HERDR_JEV_STATE_DIR = dir;
  try {
    const callerPane = "caller-pane";
    writeGridWorkers(callerPane, [
      { paneId: "w-keep", handle: "keep-handle" },
      { paneId: "w-skip", handle: "skip-handle" },
    ]);
    const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
    const prompted: string[] = [];
    const herdr = {
      getAgent: async (target: string) => ok(JSON.stringify({ result: { agent: { pane_id: target, agent_status: "idle" } } })),
      readAgent: async () => ok("ready"),
      prompt: async (input: any) => { prompted.push(input.target); return ok(JSON.stringify({ state: "working" })); },
    } as unknown as HerdrClient;
    const result = JSON.parse(await converseWithPeer({ all: true, text: "hi", exclude: "skip-handle", callerPaneId: callerPane }, herdr));
    expect(result).toEqual([{ agent: "w-keep", paneId: "w-keep", acknowledged: true, state: "working" }]);
    expect(prompted).toEqual(["w-keep"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (savedStateDir === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = savedStateDir;
  }
});

flockOnly("converseWithPeer scopes prompt box marker detection using agent clientKind", async () => {
  const ok = (stdout: string) => ({ ok: true, code: 0, stdout, stderr: "" });
  let promptCalls = 0;
  const claudePeer = {
    getAgent: async () => ok(JSON.stringify({ result: { agent: { agent: "claude", pane_id: "claude-pane", agent_status: "idle" } } })),
    readAgent: async () => ok("\x1b[0m› quoted codex line\n❯ \x1b[2mAsk Claude\x1b[0m"),
    prompt: async () => { promptCalls++; return ok(JSON.stringify({ state: "working" })); },
  } as unknown as HerdrClient;

  const res = JSON.parse(await converseWithPeer({ target: "claude-peer", text: "go" }, claudePeer));
  expect(res.acknowledged).toBe(true);
  expect(promptCalls).toBe(1);
});
