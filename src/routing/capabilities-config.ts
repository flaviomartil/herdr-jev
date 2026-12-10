/* eslint-disable security/detect-non-literal-fs-filename --
 * Every path here is derived from the user's own cwd/home/state dir plus fixed file names
 * (.herdr-jev.json, .mcp.json, discovered skill dirs); there is no untrusted path input. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveBaseClientKind } from "../config/aliases.js";
import { resolveStateDir } from "../herdr/state-dir.js";
import type { ClientKind } from "../types/index.js";
import {
  discoverMcps,
  discoverSkills,
  filterCapabilitiesWithJev,
  loadMcpProfilesPolicy,
  readAiHarnessConfiguredServers,
  readClaudeConfiguredServers,
  readCodexConfiguredServers,
  readOpenCodeConfiguredServers,
  asRecord,
  type FilterCapabilitiesResult,
  type McpEntry,
  type SkillEntry,
} from "./capability-filter.js";

export const PROJECT_CONFIG_FILENAME = ".herdr-jev.json";
export const MINIMAL_CORE_MCPS = [
  "context-mode",
  "headroom",
  "ruflo-memory",
  "learning-loop",
] as const;

export type McpSelectionMode = "core" | "filtered" | "all" | "off";
export type SkillSelectionMode = "filtered" | "all" | "off";

export interface HerdrJevProjectConfig {
  version: 1;
  defaultClient?: ClientKind;
  mcp?: {
    mode?: McpSelectionMode;
    alwaysOn?: string[];
    onDemand?: string[];
    tags?: string[];
    exclude?: string[];
  };
  skills?: {
    mode?: SkillSelectionMode;
    pinned?: string[];
    exclude?: string[];
    maxAuto?: number;
  };
}

export interface ResolveCapabilityPlanOptions {
  query?: string;
  cwd?: string;
  homeDir?: string;
  client?: ClientKind;
  mcpCsv?: string;
  mcpTagsCsv?: string;
  skillsCsv?: string;
  allMcps?: boolean;
  allSkills?: boolean;
  noProjectConfig?: boolean;
  useJev?: boolean;
  skillsDirs?: string[];
  mcpConfigPath?: string;
  mcpProfilesPath?: string;
  limit?: number;
  prefetchedJev?: FilterCapabilitiesResult | null;
}

export interface ResolvedCapabilityPlan {
  query: string;
  cwd: string;
  client: ClientKind;
  source: "cli" | "project-config" | "jev" | "lexical-fallback" | "core";
  projectConfigPath: string | null;
  projectConfig: HerdrJevProjectConfig | null;
  mcp: {
    mode: McpSelectionMode;
    selected: string[];
    alwaysOn: string[];
    onDemand: string[];
    tags: string[];
    excluded: string[];
    available: McpEntry[];
  };
  skills: {
    mode: SkillSelectionMode;
    selected: string[];
    pinned: string[];
    suggested: string[];
    excluded: string[];
    maxAuto: number;
    available: SkillEntry[];
  };
  jev: FilterCapabilitiesResult | null;
}

export interface CompiledClientCapabilityLaunch {
  client: string;
  flags: string[];
  env: Record<string, string>;
  notes: string[];
  profilePath?: string;
  skillsDir?: string;
}

const VALID_ID = /^[A-Za-z0-9._:@/-]+$/;
const SAFE_CODEX_SERVER = /^[A-Za-z0-9_-]+$/;
const MAX_CONFIG_BYTES = 64 * 1024;

export function parseCsvList(raw?: string): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed && VALID_ID.test(trimmed)) seen.add(trimmed);
  }
  return [...seen];
}

function sanitizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed && VALID_ID.test(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function uniqueOrdered(lists: ReadonlyArray<readonly string[]>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

export function findProjectConfigPath(cwd: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, PROJECT_CONFIG_FILENAME);
    if (existsSync(candidate)) {
      try {
        const st = lstatSync(candidate);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_CONFIG_BYTES) {
          return candidate;
        }
      } catch {
        // Ignore unreadable candidate and continue upward.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function normalizeProjectCapabilityConfig(raw: unknown): HerdrJevProjectConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== undefined && record.version !== 1) return null;

  const config: HerdrJevProjectConfig = { version: 1 };
  if (typeof record.defaultClient === "string" && record.defaultClient.trim()) {
    config.defaultClient = record.defaultClient.trim();
  }

  if (record.mcp && typeof record.mcp === "object" && !Array.isArray(record.mcp)) {
    const mcpRaw = record.mcp as Record<string, unknown>;
    const mode = mcpRaw.mode;
    const alwaysOn = sanitizeStringList(mcpRaw.alwaysOn);
    const onDemand = sanitizeStringList(mcpRaw.onDemand);
    const tags = sanitizeStringList(mcpRaw.tags);
    const exclude = sanitizeStringList(mcpRaw.exclude);
    config.mcp = {
      ...(mode === "core" || mode === "filtered" || mode === "all" || mode === "off" ? { mode } : {}),
      ...(alwaysOn ? { alwaysOn } : {}),
      ...(onDemand ? { onDemand } : {}),
      ...(tags ? { tags } : {}),
      ...(exclude ? { exclude } : {}),
    };
  }

  if (record.skills && typeof record.skills === "object" && !Array.isArray(record.skills)) {
    const skillsRaw = record.skills as Record<string, unknown>;
    const mode = skillsRaw.mode;
    const pinned = sanitizeStringList(skillsRaw.pinned);
    const exclude = sanitizeStringList(skillsRaw.exclude);
    const maxAuto =
      typeof skillsRaw.maxAuto === "number" && Number.isInteger(skillsRaw.maxAuto) && skillsRaw.maxAuto >= 0 && skillsRaw.maxAuto <= 100
        ? skillsRaw.maxAuto
        : undefined;
    config.skills = {
      ...(mode === "filtered" || mode === "all" || mode === "off" ? { mode } : {}),
      ...(pinned ? { pinned } : {}),
      ...(exclude ? { exclude } : {}),
      ...(maxAuto !== undefined ? { maxAuto } : {}),
    };
  }

  return config;
}

export function loadProjectCapabilityConfig(cwd: string): { path: string; config: HerdrJevProjectConfig } | null {
  const path = findProjectConfigPath(cwd);
  if (!path) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const normalized = normalizeProjectCapabilityConfig(parsed);
    return normalized ? { path, config: normalized } : null;
  } catch {
    return null;
  }
}

export function buildProjectConfigFromPlan(plan: ResolvedCapabilityPlan): HerdrJevProjectConfig {
  const alwaysOn = new Set(plan.mcp.alwaysOn);
  const onDemand = plan.mcp.selected.filter((id) => !alwaysOn.has(id));
  return {
    version: 1,
    defaultClient: plan.client,
    mcp: {
      mode: plan.mcp.mode,
      alwaysOn: [...plan.mcp.alwaysOn],
      onDemand,
      tags: [...plan.mcp.tags],
      exclude: [...plan.mcp.excluded],
    },
    skills: {
      mode: plan.skills.mode,
      pinned: [...plan.skills.selected],
      exclude: [...plan.skills.excluded],
      maxAuto: plan.skills.maxAuto,
    },
  };
}

export function saveProjectCapabilityConfig(cwd: string, config: HerdrJevProjectConfig): string {
  const dir = resolve(cwd);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, PROJECT_CONFIG_FILENAME);
  const normalized = normalizeProjectCapabilityConfig(config) ?? { version: 1 };
  const tmp = join(dir, `${PROJECT_CONFIG_FILENAME}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
  return target;
}

function expandMcpTags(
  tags: readonly string[],
  availableMcps: readonly McpEntry[],
  policyTagServers: ReadonlyMap<string, string[]>,
): string[] {
  const wanted = new Set(tags);
  const servers: string[] = [];
  for (const tag of wanted) {
    for (const server of policyTagServers.get(tag) ?? []) {
      servers.push(server);
    }
  }
  for (const mcp of availableMcps) {
    if (mcp.tags.some((t) => wanted.has(t))) {
      servers.push(mcp.id);
    }
  }
  return uniqueOrdered([servers]);
}

export async function resolveCapabilityPlan(options: ResolveCapabilityPlanOptions): Promise<ResolvedCapabilityPlan> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const homeDir = options.homeDir ?? homedir();
  const query = String(options.query ?? "").trim();

  const loadedProject = options.noProjectConfig ? null : loadProjectCapabilityConfig(cwd);
  const projectConfig = loadedProject?.config ?? null;
  const projectConfigPath = loadedProject?.path ?? null;

  const client: ClientKind = (options.client?.trim() || projectConfig?.defaultClient || "claude") as ClientKind;

  const availableSkills = discoverSkills(cwd, homeDir, options.skillsDirs);
  const availableMcps = discoverMcps(homeDir, options.mcpConfigPath, options.mcpProfilesPath, cwd);
  const policy = loadMcpProfilesPolicy(homeDir, options.mcpProfilesPath);

  const cliMcp = parseCsvList(options.mcpCsv);
  const cliMcpTags = parseCsvList(options.mcpTagsCsv);
  const cliSkills = parseCsvList(options.skillsCsv);
  const hasCliMcpOverride = Boolean(options.allMcps || options.mcpCsv !== undefined || options.mcpTagsCsv !== undefined);
  const hasCliSkillOverride = Boolean(options.allSkills || options.skillsCsv !== undefined);

  const needJev =
    Boolean(query) &&
    options.useJev !== false &&
    !(options.allMcps && options.allSkills);

  let jevResult: FilterCapabilitiesResult | null = options.prefetchedJev ?? null;
  if (options.prefetchedJev === undefined && needJev) {
    const limit = Math.max(1, Math.min(20, options.limit ?? projectConfig?.skills?.maxAuto ?? 8));
    jevResult = await filterCapabilitiesWithJev({
      query,
      cwd,
      homeDir,
      kind: "both",
      limit,
      useJev: options.useJev,
      skillsDirs: options.skillsDirs,
      mcpConfigPath: options.mcpConfigPath,
      mcpProfilesPath: options.mcpProfilesPath,
    });
  }

  // --- Resolve MCPs: CLI > .herdr-jev.json > Jev suggestions > minimal core ---
  const alwaysOn = projectConfig?.mcp?.alwaysOn !== undefined
    ? [...projectConfig.mcp.alwaysOn]
    : [...MINIMAL_CORE_MCPS];
  const projectExcludedMcps = new Set(projectConfig?.mcp?.exclude ?? []);
  const activeTags = cliMcpTags.length > 0 ? cliMcpTags : [...(projectConfig?.mcp?.tags ?? [])];
  const tagServers = expandMcpTags(activeTags, availableMcps, policy.tagServers);

  let mcpMode: McpSelectionMode;
  let selectedMcps: string[];
  let onDemandMcps: string[] = [];

  if (options.allMcps) {
    mcpMode = "all";
    selectedMcps = availableMcps.map((m) => m.id);
    onDemandMcps = selectedMcps.filter((id) => !alwaysOn.includes(id));
  } else if (cliMcp.length > 0 || cliMcpTags.length > 0) {
    mcpMode = "filtered";
    const cliOverrideSet = new Set([...cliMcp, ...tagServers]);
    const baseAllowed = alwaysOn.filter((id) => !projectExcludedMcps.has(id) || cliOverrideSet.has(id));
    const projectOnDemand = (projectConfig?.mcp?.onDemand ?? []).filter((id) => !projectExcludedMcps.has(id) || cliOverrideSet.has(id));
    selectedMcps = uniqueOrdered([baseAllowed, projectOnDemand, cliMcp, tagServers]);
    onDemandMcps = selectedMcps.filter((id) => !alwaysOn.includes(id));
  } else if (projectConfig?.mcp?.mode === "all") {
    mcpMode = "all";
    selectedMcps = availableMcps.map((m) => m.id);
    onDemandMcps = selectedMcps.filter((id) => !alwaysOn.includes(id));
  } else if (projectConfig?.mcp?.mode === "off") {
    mcpMode = "off";
    selectedMcps = [];
  } else {
    mcpMode = projectConfig?.mcp?.mode ?? "core";
    const jevMcps = jevResult?.mcps.map((m) => m.id) ?? [];
    const candidate = uniqueOrdered([
      alwaysOn,
      projectConfig?.mcp?.onDemand ?? [],
      tagServers,
      jevMcps,
    ]);
    selectedMcps = candidate.filter((id) => !projectExcludedMcps.has(id));
    onDemandMcps = selectedMcps.filter((id) => !alwaysOn.includes(id));
  }

  // --- Resolve Skills: CLI > .herdr-jev.json > Jev suggestions > project skills ---
  const maxAuto = projectConfig?.skills?.maxAuto ?? 12;
  const projectExcludedSkills = new Set(projectConfig?.skills?.exclude ?? []);
  const pinnedSkills = [...(projectConfig?.skills?.pinned ?? [])];
  const jevSkillIds = jevResult?.skills.map((s) => s.id) ?? [];
  const projectLocalSkillIds = availableSkills.filter((s) => s.scope === "project").map((s) => s.id);

  let skillsMode: SkillSelectionMode;
  let selectedSkills: string[];

  if (options.allSkills) {
    skillsMode = "all";
    selectedSkills = availableSkills.map((s) => s.id);
  } else if (cliSkills.length > 0) {
    skillsMode = "filtered";
    selectedSkills = [...cliSkills];
  } else if (projectConfig?.skills?.mode === "all") {
    skillsMode = "all";
    selectedSkills = availableSkills.map((s) => s.id);
  } else if (projectConfig?.skills?.mode === "off") {
    skillsMode = "off";
    selectedSkills = [];
  } else {
    skillsMode = "filtered";
    const pinnedAllowed = pinnedSkills.filter((id) => !projectExcludedSkills.has(id));
    const autoPool = uniqueOrdered([projectLocalSkillIds, jevSkillIds])
      .filter((id) => !projectExcludedSkills.has(id) && !pinnedAllowed.includes(id));
    const combined = [...pinnedAllowed, ...autoPool];
    const cap = Math.max(maxAuto, pinnedAllowed.length);
    selectedSkills = combined.slice(0, cap);
  }

  let source: ResolvedCapabilityPlan["source"] = "core";
  if (hasCliMcpOverride || hasCliSkillOverride) {
    source = "cli";
  } else if (jevResult) {
    source = jevResult.source === "jev" ? "jev" : "lexical-fallback";
  } else if (projectConfig) {
    source = "project-config";
  }

  return {
    query,
    cwd,
    client,
    source,
    projectConfigPath,
    projectConfig,
    mcp: {
      mode: mcpMode,
      selected: selectedMcps,
      alwaysOn,
      onDemand: onDemandMcps,
      tags: activeTags,
      excluded: [...projectExcludedMcps],
      available: availableMcps,
    },
    skills: {
      mode: skillsMode,
      selected: selectedSkills,
      pinned: pinnedSkills,
      suggested: jevSkillIds,
      excluded: [...projectExcludedSkills],
      maxAuto,
      available: availableSkills,
    },
    jev: jevResult,
  };
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function writeAtomicPrivate(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  chmodSync(dirname(targetPath), 0o700);
  const tmp = `${targetPath}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, targetPath);
}

function buildFilteredSkillSymlinkDir(
  skillsRoot: string,
  selectedIds: readonly string[],
  availableSkills: readonly SkillEntry[],
): void {
  rmSync(skillsRoot, { recursive: true, force: true });
  mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  const byId = new Map(availableSkills.map((s) => [s.id, s]));
  for (const id of selectedIds) {
    const entry = byId.get(id);
    if (!entry) continue;
    const sourceDir = dirname(entry.path);
    if (!existsSync(sourceDir)) continue;
    const linkName = /^[A-Za-z0-9._-]+$/.test(id) ? id : basename(sourceDir);
    if (!/^[A-Za-z0-9._-]+$/.test(linkName)) continue;
    const dest = join(skillsRoot, linkName);
    try {
      symlinkSync(sourceDir, dest, "dir");
    } catch {
      // Ignore duplicate or filesystem symlink issues cleanly.
    }
  }
}

export function compileClientCapabilityLaunch(options: {
  client: ClientKind;
  plan: ResolvedCapabilityPlan;
  homeDir?: string;
  outDir?: string;
  existingEnv?: NodeJS.ProcessEnv;
}): CompiledClientCapabilityLaunch {
  const base = resolveBaseClientKind(options.client);
  const homeDir = options.homeDir ?? homedir();
  const outDir = options.outDir ?? join(resolveStateDir(), "capabilities");
  const flags: string[] = [];
  const env: Record<string, string> = {};
  const notes: string[] = [];
  let profilePath: string | undefined;
  let skillsDir: string | undefined;

  if (base === "claude") {
    if (options.plan.mcp.mode !== "all") {
      const claudeServers = readClaudeConfiguredServers(homeDir, options.plan.cwd);
      const harnessServers = readAiHarnessConfiguredServers(homeDir);
      let projectMcpServers: Record<string, unknown> = {};
      const projectMcpPath = join(options.plan.cwd, ".mcp.json");
      if (existsSync(projectMcpPath)) {
        try {
          const parsed = JSON.parse(readFileSync(projectMcpPath, "utf8"));
          if (parsed?.mcpServers && typeof parsed.mcpServers === "object") {
            projectMcpServers = parsed.mcpServers;
          }
        } catch {}
      }
      const selectedServers: Record<string, unknown> = {};
      for (const id of options.plan.mcp.selected) {
        if (Object.hasOwn(projectMcpServers, id)) selectedServers[id] = projectMcpServers[id];
        else if (Object.hasOwn(claudeServers, id)) selectedServers[id] = claudeServers[id];
        else if (Object.hasOwn(harnessServers, id)) selectedServers[id] = harnessServers[id];
      }
      const digest = shortHash(JSON.stringify({ client: "claude", selected: options.plan.mcp.selected, servers: selectedServers }));
      profilePath = join(outDir, `claude-mcp-${digest}.json`);
      writeAtomicPrivate(profilePath, `${JSON.stringify({ mcpServers: selectedServers }, null, 2)}\n`);
      flags.push("--mcp-config", profilePath, "--strict-mcp-config");
    }
    if (options.plan.skills.mode === "off") {
      flags.push("--disable-slash-commands");
    } else if (options.plan.skills.mode === "filtered") {
      if (options.plan.skills.selected.length === 0) {
        notes.push("claude_user_skills_preserved_for_hooks");
      } else {
        const digest = shortHash(JSON.stringify({ client: "claude", skills: options.plan.skills.selected, cwd: options.plan.cwd }));
        const addDirRoot = join(outDir, `claude-skills-${digest}`);
        skillsDir = join(addDirRoot, ".claude", "skills");
        buildFilteredSkillSymlinkDir(skillsDir, options.plan.skills.selected, options.plan.skills.available);
        flags.push("--add-dir", addDirRoot);
        notes.push("claude_user_skills_preserved_for_hooks");
      }
    }
    return { client: base, flags, env, notes, ...(profilePath ? { profilePath } : {}), ...(skillsDir ? { skillsDir } : {}) };
  }

  if (base === "codex") {
    if (options.plan.mcp.mode !== "all") {
      const keep = new Set(options.plan.mcp.selected);
      const codexNames = Object.keys(readCodexConfiguredServers(homeDir));
      const allNames = codexNames.length > 0
        ? codexNames
        : options.plan.mcp.available.map((m) => m.id);
      for (const name of allNames) {
        if (SAFE_CODEX_SERVER.test(name) && !keep.has(name)) {
          flags.push("-c", `mcp_servers.${name}.enabled=false`);
        }
      }
    }
    if (options.plan.skills.mode !== "all") {
      notes.push("codex_skills_filter_advisory_only");
    }
    return { client: base, flags, env, notes };
  }

  if (base === "opencode") {
    if (options.plan.mcp.mode !== "all") {
      const keep = new Set(options.plan.mcp.selected);
      const ocServers = readOpenCodeConfiguredServers(homeDir);
      const ocNames = Object.keys(ocServers);
      const allNames = ocNames.length > 0
        ? ocNames
        : options.plan.mcp.available.map((m) => m.id);
      const mcpOverride: Record<string, { enabled: boolean }> = {};
      for (const name of allNames) {
        if (!keep.has(name)) mcpOverride[name] = { enabled: false };
        else if (asRecord(ocServers[name])?.enabled === false) mcpOverride[name] = { enabled: true };
      }
      if (Object.keys(mcpOverride).length > 0) {
        let existing: Record<string, unknown> = {};
        const rawExisting = options.existingEnv?.OPENCODE_CONFIG_CONTENT;
        if (rawExisting) {
          try {
            const parsed = JSON.parse(rawExisting);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
          } catch {}
        }
        env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
          ...existing,
          mcp: {
            ...(existing.mcp && typeof existing.mcp === "object" ? existing.mcp : {}),
            ...mcpOverride,
          },
        });
      }
    }
    if (options.plan.skills.mode !== "all") {
      notes.push("opencode_skills_filter_advisory_only");
    }
    return { client: base, flags, env, notes };
  }

  if (base === "kimi") {
    if (options.plan.skills.mode === "off") {
      const digest = shortHash(JSON.stringify({ client: "kimi", skills: [] }));
      skillsDir = join(outDir, `kimi-skills-${digest}`);
      rmSync(skillsDir, { recursive: true, force: true });
      mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
      flags.push("--skills-dir", skillsDir);
    } else if (options.plan.skills.mode === "filtered") {
      const digest = shortHash(JSON.stringify({ client: "kimi", skills: options.plan.skills.selected, cwd: options.plan.cwd }));
      skillsDir = join(outDir, `kimi-skills-${digest}`);
      buildFilteredSkillSymlinkDir(skillsDir, options.plan.skills.selected, options.plan.skills.available);
      flags.push("--skills-dir", skillsDir);
    }
    if (options.plan.mcp.mode !== "all") {
      notes.push("kimi_mcp_cli_flag_unsupported");
    }
    return { client: base, flags, env, notes, ...(skillsDir ? { skillsDir } : {}) };
  }

  if (base === "antigravity") {
    if (options.plan.skills.mode === "off") {
      flags.push("--disable-slash-commands");
    } else if (options.plan.skills.mode === "filtered") {
      notes.push("agy_skills_filter_advisory_only");
    }
    if (options.plan.mcp.mode !== "all") {
      notes.push("agy_mcp_cli_flag_unsupported");
    }
    return { client: base, flags, env, notes };
  }

  if (options.plan.mcp.mode !== "all" || options.plan.skills.mode !== "all") {
    notes.push(`${base}_capability_filter_advisory_only`);
  }
  return { client: base, flags, env, notes };
}

export interface PickerItem {
  pickerKey: string;
  kind: "mcp" | "skill";
  group: "core" | "on-demand" | "skill";
  id: string;
  selected: boolean;
  label: string;
}

export function buildPickerItems(plan: ResolvedCapabilityPlan): PickerItem[] {
  const alwaysOn = new Set(plan.mcp.alwaysOn);
  const selectedMcps = new Set(plan.mcp.selected);
  const selectedSkills = new Set(plan.skills.selected);
  const items: PickerItem[] = [];

  for (const id of plan.mcp.alwaysOn) {
    const meta = plan.mcp.available.find((m) => m.id === id);
    const desc = meta?.description ?? "minimal core MCP";
    items.push({
      pickerKey: `mcp:${id}`,
      kind: "mcp",
      group: "core",
      id,
      selected: selectedMcps.has(id),
      label: `[CORE - always on] ${selectedMcps.has(id) ? "[x]" : "[ ]"} ${id} — ${desc.slice(0, 90)}`,
    });
  }

  const onDemandAvailable = [...plan.mcp.available]
    .filter((m) => !alwaysOn.has(m.id))
    .sort((a, b) => Number(selectedMcps.has(b.id)) - Number(selectedMcps.has(a.id)) || a.id.localeCompare(b.id));
  for (const mcp of onDemandAvailable) {
    const sel = selectedMcps.has(mcp.id);
    const tagNote = mcp.tags.length ? ` (${mcp.tags.join(",")})` : "";
    items.push({
      pickerKey: `mcp:${mcp.id}`,
      kind: "mcp",
      group: "on-demand",
      id: mcp.id,
      selected: sel,
      label: `[ON-DEMAND MCPs] ${sel ? "[x]" : "[ ]"} ${mcp.id}${tagNote} — ${mcp.description.slice(0, 80)}`,
    });
  }

  const skillsSorted = [...plan.skills.available].sort(
    (a, b) =>
      Number(selectedSkills.has(b.id)) - Number(selectedSkills.has(a.id)) ||
      Number(b.scope === "project") - Number(a.scope === "project") ||
      a.id.localeCompare(b.id),
  );
  for (const skill of skillsSorted) {
    const sel = selectedSkills.has(skill.id);
    items.push({
      pickerKey: `skill:${skill.id}`,
      kind: "skill",
      group: "skill",
      id: skill.id,
      selected: sel,
      label: `[SKILLS] ${sel ? "[x]" : "[ ]"} ${skill.id} (${skill.scope}) — ${skill.description.slice(0, 80)}`,
    });
  }

  return items;
}

export interface InteractivePickerOutcome {
  cancelled: boolean;
  saveRequested: boolean;
  selectedMcps: string[];
  selectedSkills: string[];
  mode: "fzf" | "tty";
}

export interface InteractivePickerDeps {
  hasFzf?: () => boolean;
  runFzf?: (rows: readonly string[]) => { status: number | null; stdout: string };
  runTty?: (items: PickerItem[]) => Promise<InteractivePickerOutcome>;
}

function detectFzfBinary(): boolean {
  const probe = spawnSync("which", ["fzf"], { encoding: "utf8", timeout: 1500 });
  return probe.status === 0;
}

async function defaultTtyPicker(items: PickerItem[]): Promise<InteractivePickerOutcome> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("Interactive selector requires a TTY when fzf is unavailable; pass --json or --print-flags");
  }
  const state = items.map((item) => ({ ...item }));
  let cursor = 0;
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Node types say `rows: number`, but it is undefined at runtime when stdout is not a TTY
  const pageSize = Math.max(8, Math.min(20, (stdout.rows ?? 24) - 6));

  const render = () => {
    const start = Math.max(0, Math.min(cursor - Math.floor(pageSize / 2), Math.max(0, state.length - pageSize)));
    const slice = state.slice(start, start + pageSize);
    const lines = [
      "\x1b[2J\x1b[Hherdr-jev capabilities select (Up/Down: move | Space: toggle | Enter: confirm | s: save .herdr-jev.json | q: cancel)",
      "─".repeat(88),
      ...slice.map((item, idx) => {
        const active = start + idx === cursor;
        const mark = item.selected ? "[x]" : "[ ]";
        const tag = item.group === "core" ? "[CORE]" : item.group === "on-demand" ? "[MCP]" : "[SKILL]";
        return `${active ? ">" : " "} ${mark} ${tag} ${item.id} (${item.label.split(" — ")[1] ?? ""})`.slice(0, 120);
      }),
    ];
    stdout.write(`${lines.join("\n")}\n`);
  };

  return await new Promise<InteractivePickerOutcome>((resolvePromise) => {
    const wasRaw = Boolean(stdin.isRaw);
    stdin.setRawMode(true);
    stdin.resume();
    render();

    const finish = (outcome: InteractivePickerOutcome) => {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(wasRaw);
      } catch {}
      stdin.pause();
      stdout.write("\n");
      resolvePromise(outcome);
    };

    const onData = (buf: Buffer) => {
      const key = buf.toString("utf8");
      if (key === "\x03" || key === "\x1b" || key === "q" || key === "Q") {
        finish({ cancelled: true, saveRequested: false, selectedMcps: [], selectedSkills: [], mode: "tty" });
        return;
      }
      if (key === "\x1b[A" || key === "k") {
        cursor = (cursor - 1 + state.length) % Math.max(1, state.length);
        render();
        return;
      }
      if (key === "\x1b[B" || key === "j") {
        cursor = (cursor + 1) % Math.max(1, state.length);
        render();
        return;
      }
      const current = state.at(cursor);
      if (key === " " && current) {
        current.selected = !current.selected;
        render();
        return;
      }
      if (key === "\r" || key === "\n" || key === "s" || key === "S" || key === "\x13") {
        const saveRequested = key === "s" || key === "S" || key === "\x13";
        finish({
          cancelled: false,
          saveRequested,
          selectedMcps: state.filter((i) => i.kind === "mcp" && i.selected).map((i) => i.id),
          selectedSkills: state.filter((i) => i.kind === "skill" && i.selected).map((i) => i.id),
          mode: "tty",
        });
      }
    };

    stdin.on("data", onData);
  });
}

export function applyInteractiveOutcomeToPlan(
  plan: ResolvedCapabilityPlan,
  outcome: InteractivePickerOutcome,
): ResolvedCapabilityPlan {
  if (outcome.cancelled) return plan;
  const alwaysSet = new Set(plan.mcp.alwaysOn);
  return {
    ...plan,
    mcp: {
      ...plan.mcp,
      mode: outcome.selectedMcps.length === 0 ? "off" : "filtered",
      selected: outcome.selectedMcps,
      onDemand: outcome.selectedMcps.filter((id) => !alwaysSet.has(id)),
    },
    skills: {
      ...plan.skills,
      mode: outcome.selectedSkills.length === 0 ? "off" : "filtered",
      selected: outcome.selectedSkills,
      pinned: outcome.selectedSkills,
    },
  };
}

export async function runInteractiveCapabilityPicker(
  plan: ResolvedCapabilityPlan,
  deps: InteractivePickerDeps = {},
): Promise<InteractivePickerOutcome> {
  const items = buildPickerItems(plan);
  if (items.length === 0) {
    return {
      cancelled: false,
      saveRequested: false,
      selectedMcps: [...plan.mcp.selected],
      selectedSkills: [...plan.skills.selected],
      mode: "fzf",
    };
  }

  const useFzf = (deps.hasFzf ?? detectFzfBinary)();
  if (!useFzf) {
    return (deps.runTty ?? defaultTtyPicker)(items);
  }

  const rows = items.map((item) => `${item.pickerKey}\t${item.label}`);
  const fzfResult = deps.runFzf
    ? deps.runFzf(rows)
    : spawnSync(
        "fzf",
        [
          "--multi",
          "--delimiter",
          "\t",
          "--with-nth",
          "2..",
          "--expect",
          "ctrl-s",
          "--header",
          "TAB: toggle item · ENTER: confirm (core kept) · CTRL-S: save .herdr-jev.json",
        ],
        { input: rows.join("\n"), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] },
      );

  if (fzfResult.status === 1 || fzfResult.status === 130) {
    return { cancelled: true, saveRequested: false, selectedMcps: [], selectedSkills: [], mode: "fzf" };
  }
  if (fzfResult.status !== 0) {
    return (deps.runTty ?? defaultTtyPicker)(items);
  }

  const rawLines = fzfResult.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  const keyLine = rawLines[0] ?? "";
  const saveRequested = keyLine === "ctrl-s";
  const pickedLines = (keyLine === "" || keyLine === "ctrl-s" ? rawLines.slice(1) : rawLines).filter(Boolean);

  const pickedMcps: string[] = [];
  const pickedSkills: string[] = [];
  for (const line of pickedLines) {
    const pickerKey = line.split("\t")[0]?.trim() ?? "";
    if (pickerKey.startsWith("mcp:")) pickedMcps.push(pickerKey.slice(4));
    else if (pickerKey.startsWith("skill:")) pickedSkills.push(pickerKey.slice(6));
  }

  const selectedMcps = uniqueOrdered([plan.mcp.alwaysOn, plan.mcp.selected, pickedMcps]);
  const selectedSkills = pickedSkills.length > 0 ? uniqueOrdered([pickedSkills]) : [...plan.skills.selected];
  return {
    cancelled: false,
    saveRequested,
    selectedMcps,
    selectedSkills,
    mode: "fzf",
  };
}

export function formatShellFlagsSummary(compiled: CompiledClientCapabilityLaunch): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(compiled.env)) {
    parts.push(`${key}=${JSON.stringify(value)}`);
  }
  for (const flag of compiled.flags) {
    parts.push(/^[A-Za-z0-9_./:=,-]+$/.test(flag) ? flag : JSON.stringify(flag));
  }
  return parts.join(" ");
}
