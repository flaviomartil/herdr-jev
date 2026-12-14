import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { applyWorkerProfile as applyRaw, buildAgentCommand, buildInlineCommand, launchStageInHerdr, runAgentCaptured, shouldRemoveSlimAfterLaunch, stripFlags, sweepStaleSlimDirs } from "../src/herdr/launcher";
import { guardSettings, MAX_BRIEF_BYTES, readBrief, redactCommand, SLIM_PROMPT, SLIM_READONLY_PROMPT } from "../src/panes/slim-prompt";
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
const readSettings = (argv: string[]) => JSON.parse(readFileSync(flagValue(argv, "--settings"), "utf8"));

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
  const capped = stage({ capabilityLaunch: { flags: ["--mcp-config", "/tmp/m.json", "--strict-mcp-config", "--add-dir", "/tmp/skills"], env: { X: "1" } } });
  const applied = applyWorkerProfile("claude", capped, { profile: "slim", briefFile }, env);
  const argv = buildInlineCommand("claude", applied, "do it", true);
  expect(count(argv, "--strict-mcp-config")).toBe(1);
  for (const gone of ["--mcp-config", "--add-dir", "--disable-slash-commands", "/tmp/m.json", "/tmp/skills"]) expect(argv).not.toContain(gone);
  expect(applied.capabilityLaunch?.env).toEqual({ X: "1" });
});

test("slim re-emits --disable-slash-commands exactly once when skills.mode is off", () => {
  const off = stage({ extraFlags: ["--disable-slash-commands"], capabilityLaunch: { flags: ["--disable-slash-commands"] } });
  const applied = applyWorkerProfile("claude", off, { profile: "slim", briefFile }, env);
  for (const argv of [buildInlineCommand("claude", applied, "p", true), buildInlineCommand("claude", applied, "p", false), buildAgentCommand("claude", applied)]) {
    expect(count(argv, "--disable-slash-commands")).toBe(1);
  }
  const reader = applyWorkerProfile("claude", stage({ role: "reviewer", capabilityLaunch: { flags: ["--disable-slash-commands"] } }), { profile: "slim" }, env);
  expect(count(buildInlineCommand("claude", reader, "p", true), "--disable-slash-commands")).toBe(1);
});

test("slim strips forbidden flags from stage extraFlags and capability flags without swallowing neighbours", () => {
  const extraFlags = [
    "--mcp-config", "a.json", "b.json", "--verbose", "--add-dir", "/x", "--tools", "Bash,Write", "--system-prompt", "evil",
    "--append-system-prompt=more", "--plugin-dir", "/p", "--agents", "{}", "--permission-mode", "acceptEdits",
    "--allowedTools", "Bash(curl:*)", "--settings", "--strict-mcp-config", "--keep-me",
  ];
  const capabilityFlags = ["--add-dir=/skills", "--settings", "--debug", "--mcp-config", "c.json"];
  const applied = applyWorkerProfile("claude", stage({ extraFlags, capabilityLaunch: { flags: capabilityFlags } }), { profile: "slim", briefFile }, env);
  expect(applied.extraFlags).toEqual(["--verbose", "--keep-me"]);
  expect(applied.capabilityLaunch?.flags.slice(0, 1)).toEqual(["--debug"]);
  const argv = buildInlineCommand("claude", applied, "p", true);
  for (const gone of ["a.json", "b.json", "c.json", "/x", "--add-dir=/skills", "evil", "--append-system-prompt=more", "/p", "--agents", "--permission-mode", "--allowedTools", "Bash,Write"]) {
    expect(argv).not.toContain(gone);
  }
  expect(count(argv, "--settings")).toBe(1);
  expect(count(argv, "--tools")).toBe(1);
  expect(flagValue(argv, "--tools")).toBe("Bash,Read,Edit");
  expect(argv).toContain("--verbose");
  expect(argv).toContain("--debug");
  expect(stripFlags(["--settings", "--verbose", "--tools", "--x"], new Set(["--settings", "--tools"]), new Set())).toEqual({ kept: ["--verbose", "--x"], dropped: ["--settings", "--tools"] });
  expect(stripFlags(["--setting-sources", "", "--y"], new Set(["--setting-sources"]), new Set()).kept).toEqual(["--y"]);
});

test("the guard settings are a 0600 file next to the prompt in a private 0700 dir, removed together", () => {
  const applied = applyWorkerProfile("claude", stage(), { profile: "slim", briefFile }, env);
  const argv = buildInlineCommand("claude", applied, "p", true);
  const settingsFile = flagValue(argv, "--settings");
  const promptFile = flagValue(argv, "--system-prompt-file");
  expect(dirname(settingsFile)).toBe(dirname(promptFile));
  expect(dirname(settingsFile)).toBe(applied.capabilityLaunch!.slimCleanup!);
  expect(argv.join(" ")).not.toContain("PreToolUse");
  if (process.platform !== "win32") {
    expect(statSync(settingsFile).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(settingsFile)).mode & 0o777).toBe(0o700);
  }
  expect(readSettings(argv).hooks.PreToolUse).toEqual(GUARD);
  rmSync(applied.capabilityLaunch!.slimCleanup!, { recursive: true, force: true });
  expect(existsSync(settingsFile)).toBe(false);
  expect(existsSync(promptFile)).toBe(false);
});

test("PreToolUse entries without a real command hook do not count as guards", () => {
  for (const hooks of [[], [{}], [null], [{ type: "command" }], [{ type: "command", command: "   " }], [{ type: "prompt", command: "x" }]]) {
    const files = { settings: JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks }] } }) };
    expect(() => guardSettings(files, {})).toThrow("no PreToolUse guard hooks");
  }
  for (const entry of [{}, null, "x", { matcher: "Bash" }]) {
    expect(() => guardSettings({ settings: JSON.stringify({ hooks: { PreToolUse: [entry] } }) }, {})).toThrow("no PreToolUse guard hooks");
  }
  const mixed = { settings: JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [] }, null, ...GUARD] } }) };
  expect(guardSettings(mixed, {})).toEqual({ hooks: { PreToolUse: GUARD } });
});

test("stale slim temp dirs older than 24h are swept, fresh and foreign ones are kept", () => {
  const old = join(dir, "herdr-jev-slim-old1");
  const fresh = join(dir, "herdr-jev-slim-fresh1");
  const other = join(dir, "not-slim-old");
  for (const p of [old, fresh, other]) mkdirSync(p);
  const past = (Date.now() - 25 * 3600 * 1000) / 1000;
  utimesSync(old, past, past);
  utimesSync(other, past, past);
  expect(sweepStaleSlimDirs(Date.now(), dir)).toEqual([old]);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  expect(existsSync(other)).toBe(true);
  rmSync(fresh, { recursive: true });
  rmSync(other, { recursive: true });
  // applyWorkerProfile sweeps os.tmpdir(), which may not follow a TMPDIR changed at runtime.
  const old2 = mkdtempSync(join(tmpdir(), "herdr-jev-slim-sweeptest-"));
  utimesSync(old2, past, past);
  applyWorkerProfile("claude", stage(), { profile: "slim" }, env);
  expect(existsSync(old2)).toBe(false);
});

test("slim temp files are kept only while a pane prompt is pending", () => {
  expect(shouldRemoveSlimAfterLaunch({ ok: true, promptDelivered: true, paneCreated: true })).toBe(true);
  expect(shouldRemoveSlimAfterLaunch({ ok: false, paneCreated: true })).toBe(true);
  expect(shouldRemoveSlimAfterLaunch({ ok: false, paneCreated: true, promptPending: true })).toBe(false);
  expect(shouldRemoveSlimAfterLaunch({ ok: false, paneCreated: true, promptPending: true, trustRequired: true })).toBe(false);
  expect(shouldRemoveSlimAfterLaunch({ ok: true, paneCreated: false })).toBe(true);
  expect(shouldRemoveSlimAfterLaunch({ ok: false })).toBe(true);
});

test("readBrief rejects FIFOs without blocking, bounds the read and still follows a symlinked path", () => {
  const big = join(dir, "big.md");
  writeFileSync(big, "x".repeat(MAX_BRIEF_BYTES + 1));
  expect(() => readBrief(big)).toThrow("too large");
  const exact = join(dir, "exact.md");
  writeFileSync(exact, "y".repeat(MAX_BRIEF_BYTES));
  expect(readBrief(exact)).toHaveLength(MAX_BRIEF_BYTES);
  expect(() => readBrief(join(dir, "missing.md"))).toThrow("brief file unreadable");
  expect(() => readBrief(dir)).toThrow("not a regular file");
  if (process.platform !== "win32") {
    const link = join(dir, "brief-link.md");
    symlinkSync(briefFile, link);
    expect(readBrief(link)).toBe(BRIEF);
    const fifo = join(dir, "brief.fifo");
    if (spawnSync("mkfifo", [fifo]).status === 0) expect(() => readBrief(fifo)).toThrow("not a regular file");
  }
});

test("slim builds exactly one --settings for inline, interactive and agent commands", () => {
  const applied = applyWorkerProfile("claude", stage({ extraFlags: ["--settings", '{"old":true}'] }), { profile: "slim", briefFile }, env);
  for (const argv of [buildInlineCommand("claude", applied, "p", true), buildInlineCommand("claude", applied, "p", false), buildAgentCommand("claude", applied)]) {
    expect(count(argv, "--settings")).toBe(1);
    expect(count(argv, "--strict-mcp-config")).toBe(1);
    expect(argv.join(" ")).not.toContain('"old"');
    const settings = readSettings(argv);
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
  expect(readSettings(argv).skipDangerousModePermissionPrompt).toBeUndefined();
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
  expect(res.commandText).toContain(`--settings ${join(dirname(file), "settings.json")}`);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(dirname(file))).toBe(false);
});

test("default commandText keeps the plain bypass settings; slim passes only a settings path and inline guards stay masked", () => {
  const plain = buildInlineCommand("claude", stage(), "p", false);
  expect(plain.join(" ")).toContain('--settings {"skipDangerousModePermissionPrompt":true}');
  expect(redactCommand(plain).join(" ")).toBe(plain.join(" "));
  const applied = applyWorkerProfile("claude", stage(), { profile: "slim" }, env);
  const argv = buildInlineCommand("claude", applied, "p", false);
  expect(flagValue(argv, "--settings").endsWith("settings.json")).toBe(true);
  expect(redactCommand(argv)).toEqual(argv);
  expect(redactCommand(["--settings", JSON.stringify({ hooks: { PreToolUse: GUARD } })])).toEqual(["--settings", "<guards>"]);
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
