import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyWorkerProfile as applyRaw, buildAgentCommand, buildInlineCommand, launchStageInHerdr, runAgentCaptured } from "../src/herdr/launcher";
import { redactCommand, SLIM_PROMPT, SLIM_READONLY_PROMPT } from "../src/panes/slim-prompt";
import type { StageSpec } from "../src/types/index";

const GUARD = [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }];
const BRIEF = "SECRET-BRIEF-LINE-1\nSECRET-BRIEF-LINE-2\n";
const origTmp = process.env.TMPDIR;
let dir = "";
let env: NodeJS.ProcessEnv;
let briefFile = "";

const owned: string[] = [];
const applyWorkerProfile: typeof applyRaw = (...args) => {
  const applied = applyRaw(...args);
  if (applied.capabilityLaunch?.slimCleanup) owned.push(applied.capabilityLaunch.slimCleanup);
  return applied;
};
afterEach(() => {
  for (const path of owned.splice(0)) rmSync(path, { recursive: true, force: true });
});
const leftovers = () => readdirSync(dir).filter((name) => name.startsWith("herdr-jev-slim-"));
const stage = (over: Partial<StageSpec> = {}): StageSpec => ({ role: "implementer", model: "sonnet-5", effort: "high", extraFlags: [], description: "t", ...over });
const flagValue = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]!;
const count = (argv: string[], flag: string) => argv.filter((a) => a === flag).length;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "slim-profile-"));
  mkdirSync(join(dir, "account"));
  writeFileSync(join(dir, "account", "settings.json"), JSON.stringify({ hooks: { PreToolUse: GUARD }, permissions: { deny: ["Bash(rm -rf:*)"] } }));
  briefFile = join(dir, "brief.md");
  writeFileSync(briefFile, BRIEF);
  process.env.TMPDIR = dir;
  env = { ...process.env, CLAUDE_CONFIG_DIR: join(dir, "account") };
});
afterAll(() => {
  if (origTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = origTmp;
  rmSync(dir, { recursive: true, force: true });
});

test("applyWorkerProfile leaves the stage alone for default and for non-claude clients, even with an invalid env profile", () => {
  const s = stage();
  expect(applyWorkerProfile("claude", s, {}, { ...env, HERDR_JEV_WORKER_PROFILE: "default" })).toBe(s);
  expect(applyWorkerProfile("codex", s, { briefFile }, { ...env, HERDR_JEV_WORKER_PROFILE: "bogus" })).toBe(s);
  expect(applyWorkerProfile("kimi", s, { profile: "slim" }, env)).toBe(s);
  expect(() => applyWorkerProfile("claude", s, {}, { ...env, HERDR_JEV_WORKER_PROFILE: "bogus" })).toThrow("invalid worker profile");
});

test("applyWorkerProfile warns when a brief is given without the slim profile", () => {
  const writes: string[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    applyWorkerProfile("claude", stage(), { briefFile }, env);
    applyWorkerProfile("codex", stage(), { briefFile }, env);
  } finally {
    process.stderr.write = orig;
  }
  expect(writes.filter((w) => w.includes("--brief-file ignored"))).toHaveLength(2);
});

test("slim drops capability MCP and skills flags and emits one strict flag with no MCP config", () => {
  const capped = stage({ capabilityLaunch: { flags: ["--mcp-config", "/tmp/m.json", "--strict-mcp-config", "--add-dir", "/tmp/skills", "--disable-slash-commands"], env: { X: "1" } } });
  const applied = applyWorkerProfile("claude", capped, { profile: "slim", briefFile }, env);
  const argv = buildInlineCommand("claude", applied, "do it", true);
  expect(count(argv, "--strict-mcp-config")).toBe(1);
  for (const gone of ["--mcp-config", "--add-dir", "--disable-slash-commands"]) expect(argv).not.toContain(gone);
  expect(applied.capabilityLaunch?.env).toEqual({ X: "1" });
});

test("slim builds exactly one --settings for inline, interactive and agent commands", () => {
  const applied = applyWorkerProfile("claude", stage({ extraFlags: ["--settings", '{"old":true}'] }), { profile: "slim", briefFile }, env);
  for (const argv of [buildInlineCommand("claude", applied, "p", true), buildInlineCommand("claude", applied, "p", false), buildAgentCommand("claude", applied)]) {
    expect(count(argv, "--settings")).toBe(1);
    expect(count(argv, "--strict-mcp-config")).toBe(1);
    expect(argv.join(" ")).not.toContain('"old"');
    const settings = JSON.parse(flagValue(argv, "--settings"));
    expect(settings.hooks.PreToolUse).toEqual(GUARD);
    expect(settings.permissions.deny).toEqual(["Bash(rm -rf:*)"]);
    expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    expect(argv).toContain("--dangerously-skip-permissions");
  }
});

test("slim keeps the brief out of argv and puts it in a private prompt file", () => {
  const applied = applyWorkerProfile("claude", stage(), { profile: "slim", briefFile }, env);
  const argv = buildInlineCommand("claude", applied, "p", true);
  expect(argv.join("\n")).not.toContain("SECRET-BRIEF");
  expect(argv).not.toContain("--system-prompt");
  const text = readFileSync(flagValue(argv, "--system-prompt-file"), "utf8");
  expect(text.startsWith(SLIM_PROMPT)).toBe(true);
  expect(text.endsWith(BRIEF)).toBe(true);
});

test("slim read-only roles get the read-only prompt and the read-only tool set once", () => {
  const applied = applyWorkerProfile("claude", stage({ role: "reviewer" }), { profile: "slim" }, env);
  const argv = buildInlineCommand("claude", applied, "p", true);
  expect(count(argv, "--tools")).toBe(1);
  expect(flagValue(argv, "--tools")).toBe("Read,Glob,Grep");
  expect(argv).not.toContain("--dangerously-skip-permissions");
  expect(readFileSync(flagValue(argv, "--system-prompt-file"), "utf8")).toBe(SLIM_READONLY_PROMPT);
  expect(JSON.parse(flagValue(argv, "--settings")).skipDangerousModePermissionPrompt).toBeUndefined();
});

test("slim fails closed when the account has no PreToolUse guards", () => {
  const empty = join(dir, "empty");
  mkdirSync(empty);
  expect(() => applyWorkerProfile("claude", stage(), { profile: "slim" }, { ...env, CLAUDE_CONFIG_DIR: empty })).toThrow("no PreToolUse guard hooks");
});

test("a captured slim run never returns the brief or hooks in commandText and removes the prompt file", () => {
  const applied = applyWorkerProfile("claude", stage(), { profile: "slim", briefFile }, env);
  const file = flagValue(buildInlineCommand("claude", applied, "p", true), "--system-prompt-file");
  expect(existsSync(file)).toBe(true);
  const res = runAgentCaptured({ client: "claude", stage: applied, promptText: "do it" });
  expect(res.error).toBe("blocked_by_test_guard");
  expect(res.commandText).not.toContain("SECRET-BRIEF");
  expect(res.commandText).not.toContain("PreToolUse");
  expect(res.commandText).toContain("--settings <guards>");
  expect(existsSync(file)).toBe(false);
});

test("default commandText keeps the plain bypass settings and slim masks only guard settings", () => {
  const plain = buildInlineCommand("claude", stage(), "p", false);
  expect(plain.join(" ")).toContain('--settings {"skipDangerousModePermissionPrompt":true}');
  expect(redactCommand(plain).join(" ")).toBe(plain.join(" "));
  const applied = applyWorkerProfile("claude", stage(), { profile: "slim" }, env);
  expect(redactCommand(buildInlineCommand("claude", applied, "p", false)).join(" ")).toContain("--settings <guards>");
});

test("failed launches remove the slim prompt file", async () => {
  const outside = applyWorkerProfile("claude", stage(), { profile: "slim" }, env);
  const file = flagValue(buildInlineCommand("claude", outside, "p", true), "--system-prompt-file");
  const saved = process.env.HERDR_ENV;
  try {
    delete process.env.HERDR_ENV;
    const res = await launchStageInHerdr({ client: "claude", stage: outside, handoffPrompt: "p", herdr: {} as never, layout: "split" });
    expect(res.paneCreated).toBe(false);
    expect(existsSync(file)).toBe(false);

    const named = applyWorkerProfile("claude", stage(), { profile: "slim" }, env);
    const file2 = flagValue(buildInlineCommand("claude", named, "p", true), "--system-prompt-file");
    process.env.HERDR_ENV = "1";
    const bad = await launchStageInHerdr({ client: "claude", stage: named, handoffPrompt: "p", herdr: {} as never, layout: "split", agentName: "bad name!" });
    expect(bad.ok).toBe(false);
    expect(existsSync(file2)).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.HERDR_ENV;
    else process.env.HERDR_ENV = saved;
  }
});

test("no slim temp dirs are left behind", () => {
  for (const path of owned.splice(0)) rmSync(path, { recursive: true, force: true });
  expect(leftovers()).toEqual([]);
});
