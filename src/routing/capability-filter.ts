/* eslint-disable security/detect-non-literal-fs-filename --
 * Paths are the user's own home/harness config locations (mcp-profiles.yml, client MCP configs)
 * built from fixed file names; there is no untrusted path input. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";
import { choice, noul, type ChoiceQuestion, type NoulQuestion } from "@typesafe-ai/sdk";
import { getGlobalJevClient, JevError, type ResilientJevClient } from "../triage/jev-client.js";
import { normalizeDiacritics } from "./router.js";

export type CapabilityKind = "both" | "skills" | "mcps";

export interface SkillEntry {
  id: string;
  name: string;
  description: string;
  path: string;
  scope: "project" | "global";
}

export interface McpEntry {
  id: string;
  description: string;
  tags: string[];
  core: boolean;
  type: string;
  sources?: string[];
}

export interface RankedSkill {
  id: string;
  description: string;
  path: string;
  scope: "project" | "global";
  score: number;
  jevScore: number | null;
  lexicalScore: number;
  bestPick: boolean;
}

export interface RankedMcp {
  id: string;
  description: string;
  tags: string[];
  core: boolean;
  sources?: string[];
  score: number;
  jevScore: number | null;
  lexicalScore: number;
}

export interface FilterCapabilitiesOptions {
  query: string;
  cwd?: string;
  kind?: CapabilityKind;
  limit?: number;
  candidatePool?: number;
  minScore?: number;
  homeDir?: string;
  skillsDirs?: string[];
  mcpConfigPath?: string;
  mcpProfilesPath?: string;
  jevClient?: ResilientJevClient;
  useJev?: boolean;
  signal?: AbortSignal;
}

export interface FilterCapabilitiesResult {
  query: string;
  cwd: string;
  kind: CapabilityKind;
  source: "jev" | "lexical-fallback";
  fallbackReason?: string;
  totalScanned: { skills: number; mcps: number };
  candidatesEvaluated: { skills: number; mcps: number };
  skills: RankedSkill[];
  mcps: RankedMcp[];
  latencyMs: number;
  jevMs: number;
}

const STOPWORDS = new Set([
  "a", "o", "as", "os", "um", "uma", "de", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas",
  "para", "pra", "por", "com", "sem", "que", "se", "me", "eu", "vc", "voce", "ele", "ela", "isso",
  "the", "and", "for", "with", "from", "that", "this", "into", "over", "how", "can", "you", "my",
  "are", "not", "all", "use", "run", "get", "set", "new", "our", "sua", "seu", "como", "fazer",
]);

const MCP_FALLBACK_DESCRIPTIONS: Readonly<Partial<Record<string, string>>> = {
  "ruflo-memory": "Persistent cross-session memory store and semantic recall for lessons, facts, decisions, and architecture.",
  "context-mode": "Sandboxed code execution, batch command runner, and large-output indexing to save context tokens.",
  "headroom": "Context compression and output pruning to keep long sessions compact.",
  "graphify": "Repository code knowledge graph for callers, imports, architecture impact, and symbol navigation.",
  "context7": "Up-to-date external library and framework documentation lookup.",
  "herdr-jev": "Multi-CLI triad orchestration, Jev fast triage/classification, subagents, consensus, and review gates.",
  "vm-control": "Manage local libvirt VMs and VM lifecycle.",
  "whatsapp": "Read and send WhatsApp messages, chats, audio transcripts, and contacts.",
  "crawlio-browser": "Browser automation, web scraping, DOM inspection, and page capture.",
  "teams": "Microsoft Teams messages, channels, chats, and meeting notes.",
  "learning-loop": "Capture, audit, and promote reusable session learnings and skill updates.",
  "powershell-mcp": "Execute PowerShell commands on Windows host / WSL bridge.",
  "comfyui": "Local ComfyUI image/video generation workflows.",
  "comfy-pod": "Remote GPU ComfyUI pod image/video generation workflows.",
};

function tokenize(text: string): string[] {
  const clean = normalizeDiacritics(text.toLowerCase())
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!clean) return [];
  return [...new Set(clean.split(/\s+/).filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok)))];
}

export function parseSkillFrontmatter(content: string): { name?: string; description?: string } | null {
  if (!content.startsWith("---")) return null;
  const end = content.indexOf("\n---", 3);
  if (end < 0) return null;
  const fm = content.slice(3, end);
  const nameMatch = /^\s*name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(fm);
  let desc: string | undefined;
  const descBlock = /^\s*description:\s*[>|]-?\s*\r?\n((?:[ \t]+[^\r\n]*\r?\n?)+)/m.exec(fm);
  if (descBlock) {
    desc = descBlock[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join(" ");
  } else {
    const descInline = /^\s*description:\s*["']?(.+?)["']?\s*$/m.exec(fm);
    if (descInline) desc = descInline[1].trim();
  }
  if (!nameMatch && !desc) return null;
  return { name: nameMatch?.[1]?.trim(), description: desc };
}

function scanSkillDir(dir: string, scope: "project" | "global"): SkillEntry[] {
  if (!existsSync(dir)) return [];
  const entries: SkillEntry[] = [];
  let items: string[] = [];
  try {
    items = readdirSync(dir);
  } catch {
    return [];
  }
  for (const item of items) {
    if (item.startsWith(".") || item.endsWith(".bak") || item.endsWith("-disabled") || item === "archive" || item === "node_modules") {
      continue;
    }
    const skillPath = join(dir, item, "SKILL.md");
    if (!existsSync(skillPath)) continue;
    try {
      const st = statSync(skillPath);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      const head = readFileSync(skillPath, "utf8").slice(0, 4096);
      const fm = parseSkillFrontmatter(head);
      if (!fm?.description) continue;
      const id = fm.name || item;
      entries.push({
        id,
        name: id,
        description: fm.description.replace(/\s+/g, " ").slice(0, 260),
        path: skillPath,
        scope,
      });
    } catch {
      // Skip unreadable or malformed skill files cleanly.
    }
  }
  return entries;
}

export function discoverSkills(cwd: string, homeDir: string, overrideDirs?: string[]): SkillEntry[] {
  const dirs: Array<{ path: string; scope: "project" | "global" }> = overrideDirs
    ? overrideDirs.map((d) => ({ path: d, scope: "global" as const }))
    : [
        { path: join(cwd, ".agents", "skills"), scope: "project" },
        { path: join(cwd, ".claude", "skills"), scope: "project" },
        { path: join(cwd, ".agents", "project-skills"), scope: "project" },
        { path: join(homeDir, ".agents", "skills"), scope: "global" },
        { path: join(homeDir, ".agents", "project-skills"), scope: "global" },
      ];
  const byId = new Map<string, SkillEntry>();
  for (const dir of dirs) {
    for (const entry of scanSkillDir(dir.path, dir.scope)) {
      if (!byId.has(entry.id)) byId.set(entry.id, entry);
    }
  }
  return [...byId.values()];
}

export interface McpProfilesPolicy {
  core: Set<string>;
  serverTags: Map<string, string[]>;
  tagServers: Map<string, string[]>;
}

function parseMcpProfilesYaml(content: string): McpProfilesPolicy {
  const core = new Set<string>();
  const serverTags = new Map<string, string[]>();
  const tagServers = new Map<string, string[]>();
  let section: "none" | "core" | "tags" = "none";
  let currentTag = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!line.trim()) continue;
    if (/^core:\s*$/.test(line)) { section = "core"; currentTag = ""; continue; }
    if (/^tags:\s*$/.test(line)) { section = "tags"; currentTag = ""; continue; }
    if (/^[a-zA-Z0-9_-]+:/.test(line)) { section = "none"; currentTag = ""; continue; }
    if (section === "core") {
      const m = /^\s*-\s*(\S+)\s*$/.exec(line);
      if (m) core.add(m[1]);
    } else if (section === "tags") {
      const tagM = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
      if (tagM) { currentTag = tagM[1]; continue; }
      const itemM = /^\s*-\s*(\S+)\s*$/.exec(line);
      if (itemM && currentTag) {
        const list = serverTags.get(itemM[1]) ?? [];
        if (!list.includes(currentTag)) list.push(currentTag);
        serverTags.set(itemM[1], list);
        const serversForTag = tagServers.get(currentTag) ?? [];
        if (!serversForTag.includes(itemM[1])) serversForTag.push(itemM[1]);
        tagServers.set(currentTag, serversForTag);
      }
    }
  }
  return { core, serverTags, tagServers };
}

export function resolveMcpProfilesPath(homeDir: string, mcpProfilesPath?: string): string | undefined {
  if (mcpProfilesPath) return existsSync(mcpProfilesPath) ? mcpProfilesPath : undefined;
  const envHarnessRoot = process.env.AI_HARNESS_ROOT?.trim() || process.env.AI_HARNESS_CORE_PATH?.trim();
  const candidates = [
    envHarnessRoot ? join(envHarnessRoot, "catalog", "mcp-profiles.yml") : "",
    join(homeDir, ".config", "ai-harness", "mcp-profiles.yml"),
    join(homeDir, "projects", "personal", "ai-harness-core", "catalog", "mcp-profiles.yml"),
    join(homeDir, "projects", "ai-harness-core", "catalog", "mcp-profiles.yml"),
  ];
  return candidates.find((candidate) => candidate.length > 0 && existsSync(candidate));
}

export function loadMcpProfilesPolicy(homeDir: string, mcpProfilesPath?: string): McpProfilesPolicy {
  const profPath = resolveMcpProfilesPath(homeDir, mcpProfilesPath);
  if (!profPath) return { core: new Set(), serverTags: new Map(), tagServers: new Map() };
  try {
    return parseMcpProfilesYaml(readFileSync(profPath, "utf8"));
  } catch {
    return { core: new Set(), serverTags: new Map(), tagServers: new Map() };
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseCodexTomlMcpServers(tomlText: string): Record<string, unknown> {
  if (typeof Bun !== "undefined" && Bun.TOML) {
    try {
      const parsed = Bun.TOML.parse(tomlText) as Record<string, unknown>;
      const servers = asRecord(parsed.mcp_servers);
      if (servers) return servers;
    } catch {}
  }
  const found: Record<string, unknown> = {};
  for (const line of tomlText.split(/\r?\n/)) {
    // eslint-disable-next-line security/detect-unsafe-regex -- safe-regex flags the optional trailing `# comment`; measured linear (100k chars < 1 ms)
    const m = /^\s*\[mcp_servers\.([^\].\s]+|"[^"]+")\]\s*(?:#.*)?$/.exec(line);
    if (m) {
      const name = m[1].replace(/^"|"$/g, "");
      if (name) found[name] = {};
    }
  }
  return found;
}

export function readCodexConfiguredServers(homeDir: string): Record<string, unknown> {
  const configPath = join(homeDir, ".codex", "config.toml");
  if (!existsSync(configPath)) return {};
  try {
    return parseCodexTomlMcpServers(readFileSync(configPath, "utf8"));
  } catch {
    return {};
  }
}

export function readOpenCodeConfiguredServers(homeDir: string): Record<string, unknown> {
  const data = readJsonSafe(join(homeDir, ".config", "opencode", "opencode.json"));
  return asRecord(data?.mcp) ?? {};
}

export function readAiHarnessConfiguredServers(homeDir: string): Record<string, unknown> {
  const data = readJsonSafe(join(homeDir, ".config", "ai-harness", "mcp.json"));
  return asRecord(data?.servers ?? data?.mcpServers) ?? {};
}

export function readClaudeConfiguredServers(homeDir: string, cwd?: string): Record<string, unknown> {
  const data = readJsonSafe(join(homeDir, ".claude.json"));
  const globalServers = data?.mcpServers;
  const projectServers = cwd ? asRecord(asRecord(data?.projects)?.[cwd])?.mcpServers : undefined;
  const merged: Record<string, unknown> = {};
  if (globalServers && typeof globalServers === "object" && !Array.isArray(globalServers)) {
    Object.assign(merged, globalServers);
  }
  if (projectServers && typeof projectServers === "object" && !Array.isArray(projectServers)) {
    Object.assign(merged, projectServers);
  }
  return merged;
}

function sanitizeServerType(spec: unknown): string {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return "stdio";
  const record = spec as Record<string, unknown>;
  if (typeof record.type === "string" && record.type) return record.type;
  if (typeof record.url === "string" && record.url) return "http";
  return "stdio";
}

function serverToolHint(spec: unknown): string {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return "";
  const record = spec as Record<string, unknown>;
  if (typeof record.description === "string" && record.description.trim()) {
    return record.description.trim().slice(0, 140);
  }
  if (typeof record.command === "string" && record.command.trim()) {
    return `cmd:${basename(record.command.trim())}`;
  }
  if (Array.isArray(record.command) && typeof record.command[0] === "string") {
    return `cmd:${basename(record.command[0])}`;
  }
  if (typeof record.url === "string" && record.url.trim()) {
    try {
      return `url:${new URL(record.url.trim()).host}`;
    } catch {
      return "remote";
    }
  }
  return "";
}

export function discoverMcps(homeDir: string, mcpConfigPath?: string, mcpProfilesPath?: string, cwd?: string): McpEntry[] {
  const merged = new Map<string, { type: string; sources: string[]; hint: string }>();
  const addSource = (source: string, servers: Record<string, unknown> | null | undefined) => {
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
    for (const [id, spec] of Object.entries(servers)) {
      if (!id || id.startsWith("_")) continue;
      const existing = merged.get(id);
      const hint = serverToolHint(spec);
      const type = sanitizeServerType(spec);
      if (existing) {
        if (!existing.sources.includes(source)) existing.sources.push(source);
        if (!existing.hint && hint) existing.hint = hint;
        if (existing.type === "stdio" && type !== "stdio") existing.type = type;
      } else {
        merged.set(id, { type, sources: [source], hint });
      }
    }
  };

  if (mcpConfigPath) {
    const explicit = readJsonSafe(mcpConfigPath);
    addSource("custom", asRecord(explicit?.servers ?? explicit?.mcpServers));
  } else {
    const aiHarness = readJsonSafe(join(homeDir, ".config", "ai-harness", "mcp.json"));
    addSource("ai-harness", asRecord(aiHarness?.servers ?? aiHarness?.mcpServers));
    addSource("claude", readClaudeConfiguredServers(homeDir, cwd));
    addSource("codex", readCodexConfiguredServers(homeDir));
    addSource("opencode", readOpenCodeConfiguredServers(homeDir));
    const kimi = readJsonSafe(join(homeDir, ".kimi", "mcp.json"));
    addSource("kimi", asRecord(kimi?.mcpServers ?? kimi?.servers));
    const gemini = readJsonSafe(join(homeDir, ".gemini", "config", "mcp_config.json"));
    addSource("gemini", asRecord(gemini?.mcpServers ?? gemini?.servers));
  }

  if (merged.size === 0) return [];
  const { core, serverTags } = loadMcpProfilesPolicy(homeDir, mcpProfilesPath);

  return [...merged.entries()].map(([id, meta]) => {
    const tags = serverTags.get(id) ?? [];
    const parts: string[] = [];
    const known = MCP_FALLBACK_DESCRIPTIONS[id];
    parts.push(known ?? `MCP server "${id}"`);
    if (meta.hint && !known) parts.push(`(${meta.hint})`);
    if (tags.length) parts.push(`[tags: ${tags.join(", ")}]`);
    if (meta.sources.length && !meta.sources.every((s) => s === "custom")) {
      parts.push(`[clients: ${meta.sources.join(",")}]`);
    }
    return {
      id,
      description: parts.join(" "),
      tags,
      core: core.has(id),
      type: meta.type,
      sources: meta.sources,
    };
  });
}

function lexicalScore(queryTokens: string[], rawQueryNorm: string, projectName: string, id: string, text: string, scopeBoost = 0): number {
  const idNorm = normalizeDiacritics(id.toLowerCase());
  const hayNorm = normalizeDiacritics(`${id} ${text}`.toLowerCase());
  const hayTokens = new Set(tokenize(`${id} ${text}`));
  let score = scopeBoost;
  if (rawQueryNorm.includes(idNorm) && idNorm.length >= 3) score += 0.55;
  if (projectName.length >= 3 && idNorm.includes(projectName)) score += 0.25;
  if (queryTokens.length > 0) {
    let matched = 0;
    for (const tok of queryTokens) {
      if (idNorm.includes(tok)) {
        matched += 1.3;
      } else if (hayTokens.has(tok) || (tok.length >= 4 && hayNorm.includes(tok))) {
        matched += 1;
      }
    }
    score += Math.min(0.85, (matched / Math.max(1, Math.min(queryTokens.length, 6))) * 0.65);
  }
  return Math.min(1, Number(score.toFixed(4)));
}

export async function filterCapabilitiesWithJev(options: FilterCapabilitiesOptions): Promise<FilterCapabilitiesResult> {
  const t0 = performance.now();
  const query = String(options.query ?? "").trim();
  const cwd = resolve(options.cwd ?? process.cwd());
  const homeDir = options.homeDir ?? homedir();
  const kind: CapabilityKind = options.kind ?? "both";
  const limit = Math.max(1, Math.min(20, options.limit ?? 5));
  const candidatePool = Math.max(limit, Math.min(12, options.candidatePool ?? 8));
  const minScore = options.minScore ?? 0.35;

  const allSkills = kind === "mcps" ? [] : discoverSkills(cwd, homeDir, options.skillsDirs);
  const allMcps = kind === "skills" ? [] : discoverMcps(homeDir, options.mcpConfigPath, options.mcpProfilesPath);

  const queryTokens = tokenize(query);
  const rawQueryNorm = normalizeDiacritics(query.toLowerCase());
  const projectName = normalizeDiacritics(basename(cwd).toLowerCase());

  const preSkills = allSkills
    .map((s) => ({
      entry: s,
      lex: lexicalScore(queryTokens, rawQueryNorm, projectName, s.id, s.description, s.scope === "project" ? 0.12 : 0),
    }))
    .sort((a, b) => b.lex - a.lex || a.entry.id.localeCompare(b.entry.id))
    .slice(0, candidatePool);

  const preMcps = allMcps
    .map((m) => ({
      entry: m,
      lex: lexicalScore(queryTokens, rawQueryNorm, projectName, m.id, `${m.description} ${m.tags.join(" ")}`, m.core ? 0.05 : 0),
    }))
    .sort((a, b) => b.lex - a.lex || a.entry.id.localeCompare(b.entry.id))
    .slice(0, Math.min(6, candidatePool));

  const buildFallback = (reason?: string): FilterCapabilitiesResult => ({
    query,
    cwd,
    kind,
    source: "lexical-fallback",
    ...(reason ? { fallbackReason: reason } : {}),
    totalScanned: { skills: allSkills.length, mcps: allMcps.length },
    candidatesEvaluated: { skills: preSkills.length, mcps: preMcps.length },
    skills: preSkills
      .filter((s) => s.lex >= Math.min(minScore, 0.15))
      .slice(0, limit)
      .map((s) => ({
        id: s.entry.id,
        description: s.entry.description,
        path: s.entry.path,
        scope: s.entry.scope,
        score: s.lex,
        jevScore: null,
        lexicalScore: s.lex,
        bestPick: false,
      })),
    mcps: preMcps
      .filter((m) => m.lex >= Math.min(minScore, 0.15))
      .slice(0, limit)
      .map((m) => ({
        id: m.entry.id,
        description: m.entry.description,
        tags: m.entry.tags,
        core: m.entry.core,
        ...(m.entry.sources ? { sources: m.entry.sources } : {}),
        score: m.lex,
        jevScore: null,
        lexicalScore: m.lex,
      })),
    latencyMs: Math.round(performance.now() - t0),
    jevMs: 0,
  });

  if (!query || options.useJev === false || (preSkills.length === 0 && preMcps.length === 0)) {
    return buildFallback(options.useJev === false ? "jev_disabled" : !query ? "empty_query" : "no_candidates");
  }

  const shortDesc = (text: string) => text.slice(0, 140);
  const questions: Record<string, NoulQuestion | ChoiceQuestion> = {};
  if (preSkills.length > 0) {
    const skillChoices: Record<string, string> = {
      none: "None of these skills directly fit.",
    };
    for (const s of preSkills) {
      const desc = shortDesc(s.entry.description);
      questions[`skill::${s.entry.id}`] = noul(
        `Is skill "${s.entry.id}" (${desc}) explicitly requested or directly required by user_request?`,
      );
      skillChoices[s.entry.id] = desc;
    }
    questions["skill::best"] = choice(
      "Which single skill best fits user_request, or none?",
      skillChoices,
    );
  }
  if (preMcps.length > 0) {
    const mcpChoices: Record<string, string> = {
      none: "No MCP server needed; standard CLI/file/git tools suffice.",
    };
    for (const m of preMcps) {
      const desc = shortDesc(m.entry.description);
      questions[`mcp::${m.entry.id}`] = noul(
        `Is MCP "${m.entry.id}" (${desc}) explicitly required by user_request instead of standard shell/git tools?`,
      );
      mcpChoices[m.entry.id] = desc;
    }
    questions["mcp::best"] = choice(
      "Which single MCP server is most directly needed for user_request, or none?",
      mcpChoices,
    );
  }

  const client = options.jevClient ?? getGlobalJevClient();
  try {
    const outcome = await client.ask(
      {
        user_request: query.slice(0, 1200),
      },
      questions,
      options.signal,
    );
    const answers = (outcome.answers ?? {}) as Record<string, any>;
    const bestSkill = typeof answers["skill::best"]?.choice === "string" ? answers["skill::best"].choice : "none";
    const skillProbs = (answers["skill::best"]?.probabilities ?? {}) as Record<string, number>;
    const bestMcp = typeof answers["mcp::best"]?.choice === "string" ? answers["mcp::best"].choice : "none";
    const mcpProbs = (answers["mcp::best"]?.probabilities ?? {}) as Record<string, number>;

    const rankedSkills: RankedSkill[] = preSkills
      .map((s) => {
        const raw = answers[`skill::${s.entry.id}`]?.noul;
        const jevNoul = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
        const choiceProb = typeof skillProbs[s.entry.id] === "number" && Number.isFinite(skillProbs[s.entry.id])
          ? skillProbs[s.entry.id]
          : null;
        const jevScore = jevNoul !== null
          ? Number(Math.max(jevNoul, choiceProb ?? 0).toFixed(4))
          : (choiceProb !== null ? Number(choiceProb.toFixed(4)) : null);
        const bestPick = bestSkill === s.entry.id;
        const combined = jevScore !== null
          ? Math.min(1, Number((jevScore * 0.72 + s.lex * 0.28 + (bestPick ? 0.2 : 0)).toFixed(4)))
          : s.lex;
        return {
          id: s.entry.id,
          description: s.entry.description,
          path: s.entry.path,
          scope: s.entry.scope,
          score: combined,
          jevScore,
          lexicalScore: s.lex,
          bestPick,
        };
      })
      .filter((s) => s.score >= minScore || s.bestPick)
      .sort((a, b) => Number(b.bestPick) - Number(a.bestPick) || b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, limit);

    const rankedMcps: RankedMcp[] = preMcps
      .map((m) => {
        const raw = answers[`mcp::${m.entry.id}`]?.noul;
        const jevNoul = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
        const choiceProb = typeof mcpProbs[m.entry.id] === "number" && Number.isFinite(mcpProbs[m.entry.id])
          ? mcpProbs[m.entry.id]
          : null;
        const jevScore = jevNoul !== null
          ? Number(Math.max(jevNoul, choiceProb ?? 0).toFixed(4))
          : (choiceProb !== null ? Number(choiceProb.toFixed(4)) : null);
        const isBestMcp = bestMcp === m.entry.id;
        const combined = jevScore !== null
          ? Math.min(1, Number((jevScore * 0.78 + m.lex * 0.22 + (isBestMcp ? 0.15 : 0)).toFixed(4)))
          : m.lex;
        return {
          id: m.entry.id,
          description: m.entry.description,
          tags: m.entry.tags,
          core: m.entry.core,
          ...(m.entry.sources ? { sources: m.entry.sources } : {}),
          score: combined,
          jevScore,
          lexicalScore: m.lex,
        };
      })
      .filter((m) => m.score >= minScore || bestMcp === m.id)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, limit);

    return {
      query,
      cwd,
      kind,
      source: "jev",
      totalScanned: { skills: allSkills.length, mcps: allMcps.length },
      candidatesEvaluated: { skills: preSkills.length, mcps: preMcps.length },
      skills: rankedSkills,
      mcps: rankedMcps,
      latencyMs: Math.round(performance.now() - t0),
      jevMs: outcome.jevMs ?? 0,
    };
  } catch (err) {
    const reason = err instanceof JevError ? err.failure : "jev_unavailable";
    return buildFallback(reason);
  }
}
