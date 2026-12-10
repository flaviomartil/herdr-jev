import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverMcps,
  discoverSkills,
  loadMcpProfilesPolicy,
} from "../src/routing/capability-filter.js";
import {
  applyInteractiveOutcomeToPlan,
  buildPickerItems,
  compileClientCapabilityLaunch,
  findProjectConfigPath,
  formatShellFlagsSummary,
  loadProjectCapabilityConfig,
  MINIMAL_CORE_MCPS,
  resolveCapabilityPlan,
  runInteractiveCapabilityPicker,
  saveProjectCapabilityConfig,
} from "../src/routing/capabilities-config.js";
import { buildAgentCommand, buildInlineCommand } from "../src/herdr/launcher.js";
import { createHerdrClient } from "../src/herdr/client.js";
import { reviewerCommand } from "../src/orchestration/pipeline.js";
import { handleToolCall } from "../src/mcp/server.js";

const REPO_ROOT = join(import.meta.dir, "..");
const TEMP_ROOTS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_ROOTS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TEMP_ROOTS) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeSkill(baseDir: string, id: string, description: string): string {
  const skillDir = join(baseDir, id);
  mkdirSync(skillDir, { recursive: true });
  const file = join(skillDir, "SKILL.md");
  writeFileSync(
    file,
    `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n`,
    "utf8",
  );
  return file;
}

function seedFixtureWorkspace(homeDir: string, cwd: string): {
  profilesPath: string;
} {
  // Policy file at ~/projects/personal/ai-harness-core/catalog/mcp-profiles.yml
  const harnessCatalogDir = join(homeDir, "projects", "personal", "ai-harness-core", "catalog");
  mkdirSync(harnessCatalogDir, { recursive: true });
  const profilesPath = join(harnessCatalogDir, "mcp-profiles.yml");
  writeFileSync(
    profilesPath,
    [
      "schema_version: 1",
      "core:",
      "  - context-mode",
      "  - headroom",
      "  - ruflo-memory",
      "  - learning-loop",
      "tags:",
      "  browser:",
      "    - playwright",
      "  postgres:",
      "    - postgres-mcp",
      "  deploy:",
      "    - dokploy",
      "  design:",
      "    - figma-local",
    ].join("\n"),
    "utf8",
  );

  // 1) ~/.config/ai-harness/mcp.json
  mkdirSync(join(homeDir, ".config", "ai-harness"), { recursive: true });
  writeFileSync(
    join(homeDir, ".config", "ai-harness", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "context-mode": {
          command: "npx",
          args: ["-y", "context-mode"],
          description: "Context compression runtime",
        },
        "ruflo-memory": {
          command: "npx",
          args: ["-y", "ruflo"],
          env: { DUMMY_LOCAL_SETTING: "placeholder-only" },
        },
        headroom: { command: "npx", args: ["-y", "headroom"] },
        "learning-loop": { command: "npx", args: ["-y", "learning-loop"] },
        playwright: { command: "npx", args: ["-y", "@playwright/mcp"] },
      },
    }),
    "utf8",
  );

  // 2) ~/.claude.json (global + project-scoped, plus duplicate context-mode)
  writeFileSync(
    join(homeDir, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        "context-mode": { command: "npx", args: ["-y", "context-mode"] },
        "postgres-mcp": {
          command: "node",
          args: ["pg-mcp.js"],
          env: { DB_PLACEHOLDER: "should-not-leak-in-discovery" },
        },
      },
      projects: {
        [cwd]: {
          mcpServers: {
            "claude-proj-srv": {
              type: "http",
              url: "http://127.0.0.1:4999/mcp",
              headers: { "X-Demo-Header": "should-never-surface" },
            },
          },
        },
      },
    }),
    "utf8",
  );

  // 3) ~/.codex/config.toml
  mkdirSync(join(homeDir, ".codex"), { recursive: true });
  writeFileSync(
    join(homeDir, ".codex", "config.toml"),
    [
      '[mcp_servers.codex_db]',
      'command = "codex-db"',
      '[mcp_servers."dokploy"]',
      'url = "http://127.0.0.1:3001/mcp"',
    ].join("\n"),
    "utf8",
  );

  // 4) ~/.config/opencode/opencode.json
  mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
  writeFileSync(
    join(homeDir, ".config", "opencode", "opencode.json"),
    JSON.stringify({
      mcp: {
        "figma-local": { type: "local", command: ["figma-mcp"], enabled: true },
        "disabled-oc": { type: "local", command: ["skip"], enabled: false },
      },
    }),
    "utf8",
  );

  // 5) ~/.kimi/mcp.json
  mkdirSync(join(homeDir, ".kimi"), { recursive: true });
  writeFileSync(
    join(homeDir, ".kimi", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "kimi-extra": { command: "kimi-mcp" },
      },
    }),
    "utf8",
  );

  // 6) ~/.gemini/config/mcp_config.json
  mkdirSync(join(homeDir, ".gemini", "config"), { recursive: true });
  writeFileSync(
    join(homeDir, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        "agy-extra": { command: "agy-mcp" },
      },
    }),
    "utf8",
  );

  // Skills: global + project-local (.agents/project-skills + .claude/skills)
  const globalSkillsDir = join(homeDir, ".agents", "skills");
  writeSkill(globalSkillsDir, "iron-law-debug", "Structured root cause debugging checklist");
  writeSkill(globalSkillsDir, "postgres-tuning", "Optimize SQL indexes and Postgres queries");
  writeSkill(join(cwd, ".agents", "project-skills"), "proj-release", "Project local release checklist");
  writeSkill(join(cwd, ".claude", "skills"), "proj-lint", "Project lint and format helper");

  return { profilesPath };
}

test("unifies all 6 MCP sources + ai-harness-core mcp-profiles.yml without exposing env/headers", () => {
  const root = makeTempDir("herdr-cap-catalog-");
  const homeDir = join(root, "home");
  const cwd = join(root, "repo");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const { profilesPath } = seedFixtureWorkspace(homeDir, cwd);

  const prevRoot = process.env.AI_HARNESS_ROOT;
  const prevCorePath = process.env.AI_HARNESS_CORE_PATH;
  let policy: ReturnType<typeof loadMcpProfilesPolicy>;
  try {
    delete process.env.AI_HARNESS_ROOT;
    delete process.env.AI_HARNESS_CORE_PATH;
    policy = loadMcpProfilesPolicy(homeDir);
  } finally {
    if (prevRoot === undefined) delete process.env.AI_HARNESS_ROOT;
    else process.env.AI_HARNESS_ROOT = prevRoot;
    if (prevCorePath === undefined) delete process.env.AI_HARNESS_CORE_PATH;
    else process.env.AI_HARNESS_CORE_PATH = prevCorePath;
  }
  expect([...policy.core]).toEqual(["context-mode", "headroom", "ruflo-memory", "learning-loop"]);
  expect(policy.tagServers.get("browser")).toContain("playwright");
  expect(policy.tagServers.get("postgres")).toContain("postgres-mcp");

  const mcps = discoverMcps(homeDir, undefined, profilesPath, cwd);
  const byId = new Map(mcps.map((m) => [m.id, m]));

  // All 6 sources merged & deduplicated
  expect(byId.get("context-mode")?.sources).toEqual(["ai-harness", "claude"]);
  expect(byId.get("playwright")?.tags).toContain("browser");
  expect(byId.has("claude-proj-srv")).toBe(true);
  expect(byId.has("codex_db")).toBe(true);
  expect(byId.has("dokploy")).toBe(true);
  expect(byId.has("figma-local")).toBe(true);
  expect(byId.has("disabled-oc")).toBe(true);
  expect(byId.has("kimi-extra")).toBe(true);
  expect(byId.has("agy-extra")).toBe(true);

  const serialized = JSON.stringify(mcps);
  expect(serialized).not.toContain("should-not-leak-in-discovery");
  expect(serialized).not.toContain("should-never-surface");

  const skills = discoverSkills(cwd, homeDir);
  const skillById = new Map(skills.map((s) => [s.id, s]));
  expect(skillById.get("proj-release")?.scope).toBe("project");
  expect(skillById.get("proj-lint")?.scope).toBe("project");
  expect(skillById.get("iron-law-debug")?.scope).toBe("global");
});

test("resolves precedence: CLI flags > .herdr-jev.json (upward discovery) > Jev/lexical > minimal core", async () => {
  const root = makeTempDir("herdr-cap-prec-");
  const homeDir = join(root, "home");
  const repoRoot = join(root, "repo");
  const nestedCwd = join(repoRoot, "packages", "api");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(nestedCwd, { recursive: true });
  const { profilesPath } = seedFixtureWorkspace(homeDir, repoRoot);

  // 1) Bare repo defaults to minimal core MCPs when no query/config/CLI override
  const barePlan = await resolveCapabilityPlan({
    cwd: nestedCwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    useJev: false,
  });
  expect(barePlan.source).toBe("core");
  expect(barePlan.mcp.selected).toEqual([...MINIMAL_CORE_MCPS]);

  // 2) Upward .herdr-jev.json discovery + config rules
  const savedPath = saveProjectCapabilityConfig(repoRoot, {
    version: 1,
    defaultClient: "codex",
    mcp: {
      mode: "filtered",
      alwaysOn: ["context-mode", "headroom"],
      onDemand: ["figma-local"],
      tags: ["postgres"],
      exclude: ["learning-loop"],
    },
    skills: {
      mode: "filtered",
      pinned: ["iron-law-debug"],
      exclude: ["proj-lint"],
      maxAuto: 3,
    },
  });
  expect(findProjectConfigPath(nestedCwd)).toBe(savedPath);
  expect(loadProjectCapabilityConfig(nestedCwd)?.config.defaultClient).toBe("codex");

  const projectPlan = await resolveCapabilityPlan({
    cwd: nestedCwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    useJev: false,
  });
  expect(projectPlan.client).toBe("codex");
  expect(projectPlan.source).toBe("project-config");
  expect(projectPlan.mcp.selected).toContain("context-mode");
  expect(projectPlan.mcp.selected).toContain("figma-local");
  expect(projectPlan.mcp.selected).toContain("postgres-mcp");
  expect(projectPlan.mcp.selected).not.toContain("learning-loop");
  expect(projectPlan.skills.selected).toContain("iron-law-debug");
  expect(projectPlan.skills.selected).not.toContain("proj-lint");

  // 3) CLI overrides beat .herdr-jev.json
  const cliPlan = await resolveCapabilityPlan({
    cwd: nestedCwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    mcpCsv: "playwright",
    skillsCsv: "postgres-tuning",
    useJev: false,
  });
  expect(cliPlan.source).toBe("cli");
  expect(cliPlan.mcp.selected).toContain("playwright");
  expect(cliPlan.skills.selected).toEqual(["postgres-tuning"]);

  // 4) --no-project-config ignores .herdr-jev.json
  const ignoredPlan = await resolveCapabilityPlan({
    cwd: nestedCwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    noProjectConfig: true,
    useJev: false,
  });
  expect(ignoredPlan.projectConfigPath).toBeNull();
  expect(ignoredPlan.client).toBe("claude");
  expect(ignoredPlan.mcp.selected).toEqual([...MINIMAL_CORE_MCPS]);

  // 5) Explicit empty alwaysOn: [] in .herdr-jev.json is respected (not overridden by MINIMAL_CORE_MCPS)
  saveProjectCapabilityConfig(repoRoot, {
    version: 1,
    mcp: { mode: "core", alwaysOn: [] },
  });
  const emptyAlwaysOnPlan = await resolveCapabilityPlan({
    cwd: nestedCwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    useJev: false,
  });
  expect(emptyAlwaysOnPlan.mcp.alwaysOn).toEqual([]);
  expect(emptyAlwaysOnPlan.mcp.selected).toEqual([]);
});

test("interactive selector supports fzf (CTRL-S save + ESC cancel) and pure-TTY fallback", async () => {
  const root = makeTempDir("herdr-cap-picker-");
  const homeDir = join(root, "home");
  const cwd = join(root, "repo");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const { profilesPath } = seedFixtureWorkspace(homeDir, cwd);

  const basePlan = await resolveCapabilityPlan({
    query: "debug sql",
    cwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    useJev: false,
  });

  const items = buildPickerItems(basePlan);
  expect(items.some((i) => i.group === "core" && i.label.includes("[CORE - always on]"))).toBe(true);
  expect(items.some((i) => i.group === "on-demand" && i.label.includes("[ON-DEMAND MCPs]"))).toBe(true);
  expect(items.some((i) => i.group === "skill" && i.label.includes("[SKILLS]"))).toBe(true);

  const saveOutcome = await runInteractiveCapabilityPicker(basePlan, {
    hasFzf: () => true,
    runFzf: () => ({
      status: 0,
      stdout: "ctrl-s\nmcp:codex_db\tsome label\nskill:proj-release\tsome label\n",
    }),
  });
  expect(saveOutcome.cancelled).toBe(false);
  expect(saveOutcome.saveRequested).toBe(true);
  expect(saveOutcome.selectedMcps).toContain("context-mode");
  expect(saveOutcome.selectedMcps).toContain("codex_db");
  expect(saveOutcome.selectedSkills).toEqual(["proj-release"]);

  const applied = applyInteractiveOutcomeToPlan(basePlan, saveOutcome);
  expect(applied.mcp.selected).toContain("codex_db");
  expect(applied.skills.selected).toEqual(["proj-release"]);

  const cancelOutcome = await runInteractiveCapabilityPicker(basePlan, {
    hasFzf: () => true,
    runFzf: () => ({ status: 130, stdout: "" }),
  });
  expect(cancelOutcome.cancelled).toBe(true);

  const ttyOutcome = await runInteractiveCapabilityPicker(basePlan, {
    hasFzf: () => false,
    runTty: async () => ({
      cancelled: false,
      saveRequested: false,
      selectedMcps: ["context-mode", "playwright"],
      selectedSkills: ["iron-law-debug"],
      mode: "tty",
    }),
  });
  expect(ttyOutcome.mode).toBe("tty");
  expect(ttyOutcome.selectedMcps).toEqual(["context-mode", "playwright"]);
});

test("compiles per-client flags/env for claude, codex, opencode, kimi, and agy", async () => {
  const root = makeTempDir("herdr-cap-compile-");
  const homeDir = join(root, "home");
  const cwd = join(root, "repo");
  const outDir = join(root, "out");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const { profilesPath } = seedFixtureWorkspace(homeDir, cwd);

  const plan = await resolveCapabilityPlan({
    cwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    mcpCsv: "playwright,disabled-oc",
    skillsCsv: "iron-law-debug,proj-release",
    useJev: false,
  });

  // 1) Claude: --mcp-config <file> --strict-mcp-config + --add-dir <skillsDir> (keeps user hooks/settings active)
  const claude = compileClientCapabilityLaunch({ client: "claude", plan, homeDir, outDir });
  expect(claude.flags).toContain("--strict-mcp-config");
  expect(claude.flags).toContain("--mcp-config");
  expect(claude.flags).not.toContain("--setting-sources");
  expect(claude.flags).toContain("--add-dir");
  expect(claude.notes).toContain("claude_user_skills_preserved_for_hooks");
  expect(claude.profilePath && existsSync(claude.profilePath)).toBe(true);
  const parsedProfile = JSON.parse(readFileSync(claude.profilePath!, "utf8"));
  expect(Object.keys(parsedProfile.mcpServers)).toEqual(["context-mode", "headroom", "ruflo-memory", "learning-loop", "playwright"]);
  expect(claude.skillsDir && existsSync(join(claude.skillsDir, "iron-law-debug"))).toBe(true);
  expect(lstatSync(join(claude.skillsDir!, "proj-release")).isSymbolicLink()).toBe(true);

  // Filtered mode with 0 selected skills must NOT emit --disable-slash-commands
  const emptyFilteredPlan = await resolveCapabilityPlan({
    cwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    skillsCsv: "",
    useJev: false,
  });
  const claudeEmptySkills = compileClientCapabilityLaunch({ client: "claude", plan: emptyFilteredPlan, homeDir, outDir });
  expect(claudeEmptySkills.flags).not.toContain("--disable-slash-commands");
  expect(claudeEmptySkills.notes).toContain("claude_user_skills_preserved_for_hooks");

  // 2) Codex: disables unselected MCP servers via -c mcp_servers.<id>.enabled=false
  const codex = compileClientCapabilityLaunch({ client: "codex", plan, homeDir, outDir });
  expect(codex.flags).toContain("mcp_servers.codex_db.enabled=false");
  expect(codex.flags).toContain("mcp_servers.dokploy.enabled=false");
  expect(codex.notes).toContain("codex_skills_filter_advisory_only");

  // 3) OpenCode: merges OPENCODE_CONFIG_CONTENT disabling unselected MCPs and enabling selected disabled ones
  const opencode = compileClientCapabilityLaunch({
    client: "opencode",
    plan,
    homeDir,
    outDir,
    existingEnv: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark" }) },
  });
  const ocJson = JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT!);
  expect(ocJson.theme).toBe("dark");
  expect(ocJson.mcp["figma-local"].enabled).toBe(false);
  expect(ocJson.mcp["disabled-oc"].enabled).toBe(true);
  expect(formatShellFlagsSummary(opencode)).toContain("OPENCODE_CONFIG_CONTENT=");

  // 4) Kimi: uses --skills-dir symlinks and never passes --mcp-config-file
  const kimi = compileClientCapabilityLaunch({ client: "kimi", plan, homeDir, outDir });
  expect(kimi.flags).toContain("--skills-dir");
  expect(kimi.flags.join(" ")).not.toContain("--mcp-config-file");
  expect(kimi.notes).toContain("kimi_mcp_cli_flag_unsupported");
  expect(kimi.skillsDir && existsSync(join(kimi.skillsDir, "proj-release"))).toBe(true);

  // 5) Agy: advisory notes by default, --disable-slash-commands when skills.mode === "off"
  const agy = compileClientCapabilityLaunch({ client: "agy", plan, homeDir, outDir });
  expect(agy.notes).toContain("agy_skills_filter_advisory_only");
  expect(agy.notes).toContain("agy_mcp_cli_flag_unsupported");

  saveProjectCapabilityConfig(cwd, {
    version: 1,
    skills: { mode: "off" },
  });
  const offPlan = await resolveCapabilityPlan({
    cwd,
    homeDir,
    mcpProfilesPath: profilesPath,
    useJev: false,
  });
  const agyOff = compileClientCapabilityLaunch({ client: "agy", plan: offPlan, homeDir, outDir });
  expect(agyOff.flags).toEqual(["--disable-slash-commands"]);
  const claudeOff = compileClientCapabilityLaunch({ client: "claude", plan: offPlan, homeDir, outDir });
  expect(claudeOff.flags).toContain("--disable-slash-commands");
});

test("buildAgentCommand, buildInlineCommand, and HerdrClient forward capabilityLaunch flags and --env", async () => {
  const cmd = buildAgentCommand("claude", {
    role: "implementer",
    client: "claude",
    model: "claude-sonnet-4-6",
    effort: "high",
    extraFlags: [],
    description: "test",
    capabilityLaunch: {
      flags: ["--mcp-config", "/tmp/demo.json", "--strict-mcp-config"],
    },
  }, "fix bug");
  expect(cmd).toContain("--strict-mcp-config");
  expect(cmd).toContain("/tmp/demo.json");

  const inlineCmd = buildInlineCommand("codex", {
    role: "reviewer",
    client: "codex",
    model: "gpt-5.4",
    effort: "high",
    extraFlags: [],
    description: "test",
    capabilityLaunch: {
      flags: ["-c", "mcp_servers.dokploy.enabled=false"],
    },
  }, "review change", true);
  expect(inlineCmd).toContain("mcp_servers.dokploy.enabled=false");

  // Backward compatibility: no capabilityLaunch leaves default argv untouched
  const legacyCmd = buildAgentCommand("claude", {
    role: "implementer",
    client: "claude",
    model: "claude-sonnet-4-6",
    effort: "high",
    extraFlags: [],
    description: "test",
  }, "fix bug");
  expect(legacyCmd.slice(0, 5)).toEqual(["claude", "--model", "claude-sonnet-4-6", "--effort", "high"]);
  expect(legacyCmd).not.toContain("--mcp-config");
  expect(legacyCmd).not.toContain("--strict-mcp-config");
  expect(legacyCmd).not.toContain("--setting-sources");

  // Verify HerdrClient passes --env KEY=VALUE to herdr CLI on splitCurrent / createTab
  const binDir = makeTempDir("herdr-shim-");
  const argsLog = join(binDir, "argv.jsonl");
  const shim = join(binDir, "herdr");
  writeFileSync(
    shim,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}\nprintf '{"result":{"pane_id":"pane-1"}}\\n'\n`,
    "utf8",
  );
  chmodSync(shim, 0o755);

  const prevHerdrBin = process.env.HERDR_BIN_PATH;
  try {
    process.env.HERDR_BIN_PATH = shim;
    const client = createHerdrClient();
    await client.splitCurrent({ direction: "right", cwd: binDir, env: { OPENCODE_CONFIG_CONTENT: '{"mcp":{}}' } });
    await client.createTab({ label: "opencode", cwd: binDir, env: { FOO: "bar" } });
  } finally {
    if (prevHerdrBin === undefined) delete process.env.HERDR_BIN_PATH;
    else process.env.HERDR_BIN_PATH = prevHerdrBin;
  }
  const logged = readFileSync(argsLog, "utf8");
  expect(logged).toContain('--env OPENCODE_CONFIG_CONTENT={"mcp":{}}');
  expect(logged).toContain("--env FOO=bar");

  const revCmd = reviewerCommand(
    "codex",
    {
      role: "reviewer",
      client: "codex",
      model: "gpt-5.4",
      effort: "high",
      extraFlags: [],
      description: "rev",
      capabilityLaunch: { flags: ["-c", "mcp_servers.dokploy.enabled=false"] },
    },
    "check code",
  );
  expect(revCmd).toContain("mcp_servers.dokploy.enabled=false");
});

test("CLI capabilities select, --help flags, and MCP herdr_filter_capabilities recommendedMcpFlags", async () => {
  const root = makeTempDir("herdr-cap-cli-");
  const homeDir = join(root, "home");
  const cwd = join(root, "repo");
  const stateDir = join(root, "state");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  seedFixtureWorkspace(homeDir, cwd);

  const cleanEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    HERDR_JEV_STATE_DIR: stateDir,
    HERDR_JEV_TEST_GUARD: "1",
    AI_HARNESS_ROOT: join(homeDir, "projects", "personal", "ai-harness-core"),
  };

  // 1) capabilities select --save-project --print-flags --json
  const selectProc = Bun.spawn(
    [
      "bun",
      join(REPO_ROOT, "bin/herdr-jev.js"),
      "capabilities",
      "select",
      "--cwd",
      cwd,
      "--client",
      "claude",
      "--task",
      "run playwright browser check",
      "--mcp-tags",
      "browser",
      "--save-project",
      "--print-flags",
      "--json",
      "--no-jev",
    ],
    { stdout: "pipe", stderr: "pipe", env: cleanEnv },
  );
  const [selectOut, selectErr] = await Promise.all([
    new Response(selectProc.stdout).text(),
    new Response(selectProc.stderr).text(),
  ]);
  expect(await selectProc.exited).toBe(0);
  expect(selectErr).toBe("");
  const payload = JSON.parse(selectOut);
  expect(payload.client).toBe("claude");
  expect(payload.mcp.selected).toContain("playwright");
  expect(payload.recommendedMcpFlags.flags).toContain("--strict-mcp-config");
  expect(realpathSync(payload.savedProjectConfigPath)).toBe(realpathSync(join(cwd, ".herdr-jev.json")));
  expect(existsSync(join(cwd, ".herdr-jev.json"))).toBe(true);

  // 2) Non-TTY capabilities select --print-flags (codex)
  const codexProc = Bun.spawn(
    [
      "bun",
      join(REPO_ROOT, "bin/herdr-jev.js"),
      "capabilities",
      "select",
      "--cwd",
      cwd,
      "--client",
      "codex",
      "--mcp",
      "playwright",
      "--print-flags",
      "--no-jev",
    ],
    { stdout: "pipe", stderr: "pipe", env: cleanEnv },
  );
  const codexOut = await new Response(codexProc.stdout).text();
  expect(await codexProc.exited).toBe(0);
  expect(codexOut).toContain("mcp_servers.codex_db.enabled=false");

  // 3) Check help output exposes capability flags on route & subagent and registers capabilities in commands
  for (const args of [["commands", "--json"], ["capabilities", "--help"], ["route", "--help"], ["subagent", "--help"], ["capabilities", "select", "--help"]]) {
    const p = Bun.spawn(["bun", join(REPO_ROOT, "bin/herdr-jev.js"), ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: cleanEnv,
    });
    const out = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    if (args[0] === "commands") {
      const inv = JSON.parse(out) as { internal: Array<{ name: string }> };
      expect(inv.internal.some((c) => c.name === "capabilities")).toBe(true);
    } else if (args[0] === "capabilities" && args[1] === "--help") {
      expect(out).toContain("select");
    } else if (args[0] === "route" || args[0] === "subagent") {
      expect(out).toContain("--pick");
      expect(out).toContain("--mcp <csv>");
      expect(out).toContain("--mcp-tags <csv>");
      expect(out).toContain("--skills <csv>");
      expect(out).toContain("--all-mcps");
      expect(out).toContain("--all-skills");
      expect(out).toContain("--no-project-config");
    } else {
      expect(out).toContain("--save-project");
      expect(out).toContain("--print-flags");
    }
  }

  // 4) MCP tool herdr_filter_capabilities includes recommendedMcpFlags
  const prevHome = process.env.HOME;
  const prevHarnessRoot = process.env.AI_HARNESS_ROOT;
  const prevCorePath = process.env.AI_HARNESS_CORE_PATH;
  const prevState = process.env.HERDR_JEV_STATE_DIR;
  try {
    process.env.HOME = homeDir;
    process.env.AI_HARNESS_ROOT = join(homeDir, "projects", "personal", "ai-harness-core");
    delete process.env.AI_HARNESS_CORE_PATH;
    process.env.HERDR_JEV_STATE_DIR = stateDir;
    const raw = await handleToolCall("herdr_filter_capabilities", {
      query: "debug postgres database query",
      cwd,
      client: "codex",
      limit: 5,
    });
    const mcpResult = JSON.parse(raw);
    expect(Array.isArray(mcpResult.skills)).toBe(true);
    expect(Array.isArray(mcpResult.mcps)).toBe(true);
    expect(mcpResult.recommendedMcpFlags).toBeDefined();
    expect(mcpResult.recommendedMcpFlags.client).toBe("codex");
    expect(Array.isArray(mcpResult.recommendedMcpFlags.flags)).toBe(true);
    expect(mcpResult.recommendedMcpFlags.mcps).toContain("context-mode");
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevHarnessRoot === undefined) delete process.env.AI_HARNESS_ROOT;
    else process.env.AI_HARNESS_ROOT = prevHarnessRoot;
    if (prevCorePath === undefined) delete process.env.AI_HARNESS_CORE_PATH;
    else process.env.AI_HARNESS_CORE_PATH = prevCorePath;
    if (prevState === undefined) delete process.env.HERDR_JEV_STATE_DIR;
    else process.env.HERDR_JEV_STATE_DIR = prevState;
  }
});
