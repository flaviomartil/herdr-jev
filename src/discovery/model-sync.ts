import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHarnessRoot } from "../harness/bridge.js";
import {
  loadModelsLocal,
  loadRoutingConfig,
  resolveModelAlias,
  resolveModelsLocalPath,
  type ModelsLocalCatalog,
  type ModelsLocalRoleEntry,
  type RoutingConfig,
} from "../config/pins.js";
import {
  classifyModelOffline,
  classifyModelWithJev,
  type ModelClassificationResult,
} from "../triage/model-classifier.js";
import {
  CANONICAL_TIERS,
  normalizeRoleToTier,
  type CanonicalTier,
  type ClientKind,
  type ReasoningEffort,
  type RoleKind,
} from "../types/index.js";

export type SyncClient = "codex" | "antigravity" | "kimi" | "opencode" | "claude" | "cursor" | "kiro";

export interface Discovery {
  client: SyncClient;
  ok: boolean;
  reason?: string;
  ids: string[];
  efforts?: Record<string, string[]>;
  source?: "live" | "harness-catalog" | "cache";
  warning?: string;
}

export interface RoleRepair {
  client: string;
  role: string;
  from: string;
  to: string;
}

export interface StaleCodexProfileWarning {
  file: string;
  model: string;
}

export interface StalePinWarning {
  key: string;
  client: string;
  model: string;
  reason: string;
}

export interface SyncReport {
  applied: boolean;
  status: "in_sync" | "drift" | "unknown" | "validation_failed";
  profileIssues: Array<{ profile: string; role: string; client: string; model: string; effort?: string; status: "drift" | "unknown"; reason: string }>;
  discoveries: Discovery[];
  missingInHarness: Record<string, string[]>;
  staleInHarness: Record<string, string[]>;
  repairs: RoleRepair[];
  unresolved: Array<{ client: string; role: string; model: string }>;
  invalidOverrides: Array<{ key: string; model: string }>;
  staleCodexProfiles?: StaleCodexProfileWarning[];
  harnessPath: string;
  matrixPath: string;
  validation?: { ok: boolean; output: string };
}

export interface SyncDeps {
  run: (command: string, args: string[], timeoutMs: number) => { ok: boolean; stdout: string; stderr: string };
  read: (path: string) => string | undefined;
  write: (path: string, text: string) => void;
  listDir?: (dir: string) => string[];
  home: string;
  harnessRoot: string;
  matrixPath: string;
  overridesPath: string;
  modelsLocalPath?: string;
  configDir?: string;
  loadRouting?: () => RoutingConfig;
  writeAtomic?: (path: string, text: string) => void;
}

export interface UserSyncOptions {
  clients?: SyncClient[];
  probeClaude?: boolean;
  dryRun?: boolean;
  offline?: boolean;
  updateRepo?: boolean;
  configDir?: string;
  now?: string;
  classify?: (client: string, modelId: string) => Promise<ModelClassificationResult>;
}

export interface UserSyncReport {
  status: "synced" | "partial" | "dry_run" | "validation_failed";
  applied: boolean;
  modelsLocalPath: string;
  updatedAt: string;
  discoveries: Discovery[];
  newlyClassified: Array<{ client: string; model: string; role: CanonicalTier; effort: ReasoningEffort; tier: string }>;
  stalePins: StalePinWarning[];
  staleCodexProfiles: StaleCodexProfileWarning[];
  catalog: ModelsLocalCatalog;
  repoSync?: SyncReport;
}

const MATRIX_PATH = join(dirname(fileURLToPath(import.meta.url)), "../../config/models.json");
const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;
const DISCOVERABLE: SyncClient[] = ["codex", "antigravity", "kimi", "opencode", "claude", "cursor", "kiro"];
const USER_SYNC_CLIENTS: SyncClient[] = ["codex", "antigravity", "kimi", "opencode", "claude"];
const HARNESS_PATCHED: SyncClient[] = ["codex", "antigravity", "kimi"];

function writeFileAtomicPrivate(filePath: string, text: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    void 0;
  }
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      throw new Error(`Refusing unsafe target path: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      void 0;
    }
    throw err;
  }
}

export function defaultSyncDeps(configDir?: string): SyncDeps {
  const home = process.env.HOME?.trim() || homedir();
  return {
    run: (command, args, timeoutMs) => {
      const result = spawnSync(command, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
      return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? String(result.error ?? "") };
    },
    read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined),
    write: (path, text) => writeFileSync(path, text),
    listDir: (dir) => (existsSync(dir) ? readdirSync(dir) : []),
    home,
    harnessRoot: resolveHarnessRoot(),
    matrixPath: MATRIX_PATH,
    overridesPath: join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "herdr", "herdr-jev-models.json"),
    configDir,
    modelsLocalPath: resolveModelsLocalPath(configDir),
    loadRouting: () => loadRoutingConfig(configDir),
    writeAtomic: writeFileAtomicPrivate,
  };
}

export function parseCodexCache(text: string): string[] {
  const parsed = JSON.parse(text) as { models?: Array<{ slug?: string; visibility?: string }> };
  return (parsed.models ?? [])
    .filter((model) => typeof model.slug === "string" && model.visibility === "list" && /^gpt-/.test(model.slug))
    .map((model) => model.slug as string);
}

export function parseTabbedList(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.split("\t")[0]!.trim())
    .filter((id) => /^[a-z0-9][\w.-]*(?:-(?:low|medium|high|xhigh|max)|-orchestrator(?:-[a-z0-9-]+)?)$/i.test(id));
}

export function parseKimiConfig(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (id: string | undefined) => {
    const clean = id?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };

  // Support TOML section headers: [models."kimi-code/..."], [models.'kimi-code/...'], or [models.kimi-code/...]
  for (const match of text.matchAll(/^\s*\[models\.(?:"(kimi-code\/[^"]+)"|'(kimi-code\/[^']+)'|(kimi-code\/[^\]\s]+))\]/gm)) {
    add(match[1] ?? match[2] ?? match[3]);
  }
  // Support inline table definitions: "kimi-code/..." = { ... }
  for (const match of text.matchAll(/"(kimi-code\/[^"]+)"\s*=\s*\{/g)) {
    add(match[1]);
  }
  return found;
}

export function parseOpencodeList(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => /^[\w.-]+\/\S+$/.test(line));
}

export function parseHarnessCatalogModels(rawJson: string, client: string): string[] {
  if (!rawJson.trim()) return [];
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const ids = new Set<string>();
    const collectList = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (typeof item === "string" && item.trim()) {
          ids.add(item.trim());
        } else if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          if (typeof obj.cli_id === "string" && obj.cli_id.trim()) ids.add(obj.cli_id.trim());
          else if (typeof obj.id === "string" && obj.id.trim()) ids.add(obj.id.trim());
          if (obj.effort_cli_ids && typeof obj.effort_cli_ids === "object") {
            for (const val of Object.values(obj.effort_cli_ids as Record<string, unknown>)) {
              if (typeof val === "string" && val.trim()) ids.add(val.trim());
            }
          }
        }
      }
    };
    collectList(parsed.models);
    collectList(parsed.ids);
    const clientsObj = parsed.clients as Record<string, Record<string, unknown>> | undefined;
    if (clientsObj && typeof clientsObj === "object") {
      collectList(clientsObj[client]?.models);
    }
    const clientBlockObj = parsed[client] as Record<string, unknown> | undefined;
    if (clientBlockObj && typeof clientBlockObj === "object") {
      collectList(clientBlockObj.models);
    }
    return [...ids];
  } catch {
    return [];
  }
}

export function scanStaleCodexProfiles(
  home: string,
  liveIds: readonly string[],
  deps: Pick<SyncDeps, "read" | "listDir">,
): StaleCodexProfileWarning[] {
  if (!liveIds.length || !deps.listDir) return [];
  const codexDir = join(home, ".codex");
  let entries: string[];
  try {
    entries = deps.listDir(codexDir);
  } catch {
    return [];
  }
  const liveSet = new Set(liveIds);
  const warnings: StaleCodexProfileWarning[] = [];
  const seen = new Set<string>();
  const profileFiles = entries.filter((name) => name === "config.toml" || name.endsWith(".config.toml")).sort();

  for (const file of profileFiles) {
    const content = deps.read(join(codexDir, file));
    if (!content) continue;
    for (const match of content.matchAll(/^\s*model\s*=\s*["']([^"']+)["']/gm)) {
      const model = match[1]?.trim();
      if (!model || liveSet.has(model)) continue;
      const key = `${file}:${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      warnings.push({ file, model });
    }
  }
  return warnings;
}

function queryHarnessModelCatalog(client: SyncClient, deps: SyncDeps): string[] {
  try {
    const args = ["model-catalog", "--client", client, ...(deps.harnessRoot ? ["--root", deps.harnessRoot] : [])];
    const res = deps.run("ai-harness", args, 10_000);
    if (!res.ok || !res.stdout.trim()) return [];
    return parseHarnessCatalogModels(res.stdout, client);
  } catch {
    return [];
  }
}

export function discover(
  client: SyncClient,
  deps: SyncDeps,
  probeClaude: string[] = [],
  cachedIds: readonly string[] = [],
): Discovery {
  const fail = (reason: string): Discovery => ({ client, ok: false, reason, ids: [] });
  const done = (
    ids: string[],
    empty: string,
    source: Discovery["source"] = "live",
    warning?: string,
  ): Discovery => (ids.length ? { client, ok: true, ids, source, ...(warning ? { warning } : {}) } : fail(empty));
  try {
    if (client === "codex") {
      const cache = deps.read(join(deps.home, ".codex", "models_cache.json"));
      if (!cache) return fail("models_cache_missing");
      const found = done(parseCodexCache(cache), "empty_models_cache");
      const parsed = JSON.parse(cache) as { models?: Array<{ slug?: string; supported_reasoning_levels?: Array<{ effort?: string }> }> };
      found.efforts = Object.fromEntries(
        (parsed.models ?? [])
          .filter((model) => model.slug && Array.isArray(model.supported_reasoning_levels))
          .map((model) => [
            model.slug!,
            model.supported_reasoning_levels!.map((level) => level.effort).filter((level): level is string => typeof level === "string"),
          ]),
      );
      return found;
    }
    if (client === "antigravity") {
      const result = deps.run("agy", ["models"], 45_000);
      return result.ok
        ? done(parseTabbedList(result.stdout), "empty_model_list")
        : fail(firstLine(result.stderr || result.stdout));
    }
    if (client === "kimi") {
      const config =
        deps.read(join(deps.home, ".kimi-code", "config.toml"))
        ?? deps.read(join(deps.home, ".kimi", "config.toml"));
      return config ? done(parseKimiConfig(config), "no_models_in_config") : fail("config_missing");
    }
    if (client === "opencode") {
      const result = deps.run("opencode", ["models"], 15_000);
      if (result.ok) {
        const parsed = parseOpencodeList(result.stdout);
        if (parsed.length) return done(parsed, "empty_model_list", "live");
      }
      const errReason = firstLine(result.stderr || result.stdout);
      const fromCatalog = queryHarnessModelCatalog("opencode", deps);
      if (fromCatalog.length) {
        return done(fromCatalog, "empty_model_list", "harness-catalog", `opencode models fallback (${errReason})`);
      }
      if (cachedIds.length) {
        return done([...cachedIds], "empty_model_list", "cache", `opencode models cached fallback (${errReason})`);
      }
      return fail(errReason);
    }
    if (client === "claude") {
      const catalogIds = queryHarnessModelCatalog("claude", deps);
      if (!probeClaude.length) {
        if (catalogIds.length) {
          return done(catalogIds, "empty_model_list", "harness-catalog");
        }
        if (cachedIds.length) {
          return done([...cachedIds], "empty_model_list", "cache");
        }
        return fail("no_list_command_use_probe");
      }
      const probePool = [...new Set([...probeClaude, ...catalogIds])];
      const alive = probePool.filter((id) =>
        deps.run("claude", ["-p", "--model", id, "--tools", "", "--strict-mcp-config", "Reply with the single word ok"], 90_000).ok,
      );
      return done(alive, "no_model_answered", "live");
    }
    if (client === "cursor") {
      const result = deps.run("cursor-agent", ["models"], 20_000);
      return result.ok ? done(parseOpencodeList(result.stdout), "empty_model_list") : fail(firstLine(result.stderr || result.stdout));
    }
    return fail("no_list_command");
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line.length > 0)?.slice(0, 160) ?? "command_failed";
}

interface Block { start: number; end: number; lines: string[] }

function clientBlock(lines: string[], client: string): Block | undefined {
  const root = lines.findIndex((line) => line === "models:");
  if (root < 0) return undefined;
  let start = -1;
  for (let index = root + 1; index < lines.length; index++) {
    if (/^\S/.test(lines[index]!)) break;
    if (lines[index] === `  ${client}:`) { start = index; break; }
  }
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && (lines[end]!.trim() === "" || /^ {3,}\S/.test(lines[end]!))) end++;
  while (end > start + 1 && lines[end - 1]!.trim() === "") end--;
  return { start, end, lines: lines.slice(start, end) };
}

export function catalogTokens(yaml: string, client: string): Set<string> {
  const block = clientBlock(yaml.split("\n"), client);
  const tokens = new Set<string>();
  if (!block) return tokens;
  const from = block.lines.findIndex((line) => /^ {4}models:/.test(line));
  for (const line of block.lines.slice(from < 0 ? 0 : from)) for (const token of line.match(/[A-Za-z0-9][\w./-]*/g) ?? []) tokens.add(token);
  return tokens;
}

export function catalogCliIds(yaml: string, client: string): string[] {
  const block = clientBlock(yaml.split("\n"), client);
  if (!block) return [];
  const ids: string[] = [];
  let current: { id: string; cli?: string; mapped: string[] } | undefined;
  const flush = () => { if (current) ids.push(...(current.mapped.length ? current.mapped : [current.cli ?? current.id])); };
  for (const line of block.lines) {
    const id = line.match(/^ {6}- id: (\S+)/);
    if (id) { flush(); current = { id: id[1]!, mapped: [] }; continue; }
    if (!current) continue;
    const cli = line.match(/^ {8}cli_id: (\S+)/);
    if (cli) current.cli = cli[1]!;
    const mapped = line.match(/^ {8}effort_cli_ids: \{(.*)\}/);
    if (mapped) current.mapped = mapped[1]!.split(",").map((pair) => pair.split(":")[1]!.trim());
  }
  flush();
  return ids;
}

export function harnessEntries(client: string, missing: string[]): { entries: string[]; names: string[] } {
  const entries: string[] = [];
  const names: string[] = [];
  if (client === "antigravity") {
    const bases = [...new Set(missing.map((id) => id.replace(EFFORT_SUFFIX, "")))];
    for (const base of bases) {
      if (base.includes("-orchestrator") && missing.includes(base)) {
        names.push(base);
        entries.push(`      - id: ${base}`, "        effort_style: none", "        efforts: [standard]");
        continue;
      }
      const has = (suffix: string) => missing.includes(`${base}-${suffix}`);
      const id = base.replace(/\./g, "-");
      if (has("medium")) {
        const efforts = ["standard", ...(has("high") ? ["high"] : []), ...(has("xhigh") ? ["xhigh"] : [])];
        const cliIds = [`standard: ${base}-medium`, ...(has("high") ? [`high: ${base}-high`] : []), ...(has("xhigh") ? [`xhigh: ${base}-xhigh`] : [])];
        names.push(id);
        entries.push(
          `      - id: ${id}`,
          `        cli_id: ${base}-medium`,
          `        efforts: [${efforts.join(", ")}]`,
          `        effort_cli_ids: {${cliIds.join(", ")}}`,
        );
      }
      if (has("low")) {
        names.push(`${base}-low`);
        entries.push(`      - id: ${base}-low`, "        effort_style: none", "        efforts: [standard]");
      }
    }
    return { entries, names };
  }
  for (const id of missing) {
    names.push(id);
    entries.push(`      - id: ${id}`);
    if (client === "kimi") entries.push("        efforts: [standard]");
  }
  return { entries, names };
}

export function insertCatalogEntries(yaml: string, client: string, entries: string[]): string {
  if (!entries.length) return yaml;
  const lines = yaml.split("\n");
  const block = clientBlock(lines, client);
  if (!block) throw new Error(`harness_client_block_missing:${client}`);
  const empty = block.lines.findIndex((line) => /^ {4}models: \[\]\s*$/.test(line));
  if (empty >= 0) lines[block.start + empty] = "    models:";
  lines.splice(block.end, 0, ...entries);
  return lines.join("\n");
}

interface MatrixRole { model: string; fallbackChain: string[]; [key: string]: unknown }
interface Matrix { updatedAt?: string; clients: Record<string, Record<string, MatrixRole>> }

export function repairMatrix(matrix: Matrix, valid: Record<string, Set<string>>): { repairs: RoleRepair[]; unresolved: SyncReport["unresolved"] } {
  const repairs: RoleRepair[] = [];
  const unresolved: SyncReport["unresolved"] = [];
  for (const [client, roles] of Object.entries(matrix.clients)) {
    const names = valid[client];
    if (!names) continue;
    for (const [role, entry] of Object.entries(roles)) {
      const chain = entry.fallbackChain.filter((model) => names.has(model));
      if (names.has(entry.model)) {
        entry.fallbackChain = chain.includes(entry.model) ? chain : [entry.model, ...chain];
        continue;
      }
      const next = chain[0];
      if (!next) {
        unresolved.push({ client, role, model: entry.model });
        continue;
      }
      repairs.push({ client, role, from: entry.model, to: next });
      entry.model = next;
      entry.fallbackChain = chain;
    }
  }
  return { repairs, unresolved };
}

type Effort = "standard" | "high" | "xhigh" | "max";
type ProfileTarget = { client?: string; model: string; effort?: Effort };
type ProfileModel = { id: string; cli_id?: string; aliases?: string[]; efforts?: Effort[]; effort_style?: "suffix" | "flag" | "config" | "none"; effort_cli_ids?: Partial<Record<Effort, string>> };
type HarnessYaml = {
  clients?: Record<string, { enabled?: boolean }>;
  models?: Record<string, { effort_style?: ProfileModel["effort_style"]; models?: ProfileModel[] }>;
  delegation?: { profiles?: Array<{ id: string; client: string; advisor: string; executor: ProfileTarget; reviewer: ProfileTarget; consult?: ProfileTarget; grounded_response?: { presenter: string }; routes?: Record<string, { executor?: ProfileTarget[]; reviewer?: ProfileTarget[] }> }> };
};

function checkProfiles(yaml: string, discoveries: Discovery[]): SyncReport["profileIssues"] {
  const data = Bun.YAML.parse(yaml) as HarnessYaml;
  const issues: SyncReport["profileIssues"] = [];
  const checked = new Set<string>();
  for (const profile of data.delegation?.profiles ?? []) {
    if (data.clients?.[profile.client]?.enabled !== true) continue;
    const check = (role: string, target: ProfileTarget | undefined) => {
      if (!target?.model) return;
      const client = target.client ?? profile.client;
      const effort = target.effort;
      const key = JSON.stringify([profile.id, role, client, target.model, effort]);
      if (checked.has(key)) return;
      checked.add(key);
      const entry = (data.models?.[client]?.models ?? []).find((model) =>
        [model.id, model.cli_id, ...(model.aliases ?? []), ...Object.values(model.effort_cli_ids ?? {})].includes(target.model),
      );
      const issue = (status: "drift" | "unknown", reason: string) =>
        issues.push({ profile: profile.id, role, client, model: target.model, ...(effort ? { effort } : {}), status, reason });
      if (!entry) { issue("drift", "model_not_cataloged"); return; }
      if (effort && !(entry.efforts ?? ["standard", "high", "xhigh"]).includes(effort)) { issue("drift", "unsupported_effort"); return; }
      const discovery = discoveries.find((found) => found.client === client);
      if (!discovery?.ok) { issue("unknown", "discovery_unavailable"); return; }
      const style = entry.effort_style ?? data.models?.[client]?.effort_style ?? "none";
      const named = target.model === entry.id || entry.aliases?.includes(target.model);
      const encoded = named ? undefined : (Object.entries(entry.effort_cli_ids ?? {}) as Array<[Effort, string]>).find(([, id]) => id === target.model)?.[0];
      const level = effort ?? encoded;
      const cliId = style === "suffix" && level ? entry.effort_cli_ids?.[level] ?? entry.cli_id ?? entry.id : entry.cli_id ?? entry.id;
      if (!cliId || !discovery.ids.includes(cliId)) { issue("drift", "model_or_effort_not_discovered"); return; }
      if (effort && (style === "config" || style === "flag")) {
        const levels = discovery.efforts?.[cliId];
        if (!levels) issue("unknown", "effort_discovery_unavailable");
        else if (!levels.includes(effort === "standard" ? "medium" : effort)) issue("drift", "effort_not_discovered");
      }
    };
    check("advisor", { model: profile.advisor });
    for (const role of ["executor", "reviewer", "consult"] as const) check(role, profile[role]);
    if (profile.grounded_response?.presenter) check("presenter", { model: profile.grounded_response.presenter });
    for (const [route, value] of Object.entries(profile.routes ?? {}))
      for (const role of ["executor", "reviewer"] as const)
        for (const target of value[role] ?? []) check(`routes.${route}.${role}`, target);
  }
  return issues;
}

function syncStatus(report: SyncReport): SyncReport["status"] {
  if (report.validation?.ok === false) return "validation_failed";
  if ((Object.keys(report.missingInHarness).length || (!report.applied && report.repairs.length))
    || Object.keys(report.staleInHarness).length
    || report.unresolved.length
    || report.invalidOverrides.length
    || report.profileIssues.some((issue) => issue.status === "drift")) return "drift";
  if (report.discoveries.some((found) => !found.ok) || report.profileIssues.some((issue) => issue.status === "unknown")) return "unknown";
  return "in_sync";
}

export function syncModels(options: { apply?: boolean; probeClaude?: boolean; clients?: SyncClient[] } = {}, deps: SyncDeps = defaultSyncDeps()): SyncReport {
  const harnessPath = join(deps.harnessRoot, "harness.yml");
  const original = deps.read(harnessPath);
  if (original === undefined) throw new Error(`harness_yml_missing:${harnessPath}`);
  const matrixText = deps.read(deps.matrixPath);
  if (matrixText === undefined) throw new Error(`matrix_missing:${deps.matrixPath}`);
  const matrix = JSON.parse(matrixText) as Matrix;
  const clients = options.clients ?? DISCOVERABLE;
  const discoveries = clients.map((client) => discover(client, deps, options.probeClaude ? catalogCliIds(original, "claude") : []));

  const codexDisc = discoveries.find((d) => d.client === "codex" && d.ok);
  const staleCodexProfiles = codexDisc ? scanStaleCodexProfiles(deps.home, codexDisc.ids, deps) : [];

  let yaml = original;
  const missingInHarness: Record<string, string[]> = {};
  const staleInHarness: Record<string, string[]> = {};
  const valid: Record<string, Set<string>> = {};
  for (const found of discoveries) {
    if (!found.ok) continue;
    const cataloged = catalogCliIds(yaml, found.client);
    const stale = cataloged.filter((id) => !found.ids.includes(id));
    if (stale.length && found.client !== "opencode") staleInHarness[found.client] = stale;
    const names = new Set(found.ids);
    if (HARNESS_PATCHED.includes(found.client)) {
      const tokens = catalogTokens(yaml, found.client);
      const missing = found.ids.filter((id) => !tokens.has(id));
      const { entries } = harnessEntries(found.client, missing);
      if (missing.length) missingInHarness[found.client] = missing;
      yaml = insertCatalogEntries(yaml, found.client, entries);
    }
    if (found.client !== "opencode") {
      const dead = new Set(stale);
      for (const token of catalogTokens(yaml, found.client)) if (!dead.has(token)) names.add(token);
    }
    valid[found.client] = names;
  }

  const { repairs, unresolved } = repairMatrix(matrix, valid);
  const overridesText = deps.read(deps.overridesPath);
  const invalidOverrides: SyncReport["invalidOverrides"] = [];
  if (overridesText) {
    try {
      for (const [key, model] of Object.entries(JSON.parse(overridesText) as Record<string, string>)) {
        const names = valid[key.split(".")[0]!];
        if (names && !names.has(model)) invalidOverrides.push({ key, model });
      }
    } catch {
      invalidOverrides.push({ key: "*", model: "unreadable_overrides_file" });
    }
  }

  const report: SyncReport = {
    applied: false,
    status: "unknown",
    profileIssues: checkProfiles(original, discoveries),
    discoveries,
    missingInHarness,
    staleInHarness,
    repairs,
    unresolved,
    invalidOverrides,
    ...(staleCodexProfiles.length ? { staleCodexProfiles } : {}),
    harnessPath,
    matrixPath: deps.matrixPath,
  };
  report.status = syncStatus(report);
  if (!options.apply) return report;

  if (yaml !== original) {
    deps.write(harnessPath, yaml);
    const checksums = join(deps.harnessRoot, "scripts", "update-checksums.py");
    if (deps.read(checksums) !== undefined) deps.run("python3", [checksums, "--write"], 120_000);
    const check = deps.run("ai-harness", ["validate", "--root", deps.harnessRoot], 120_000);
    report.validation = { ok: check.ok, output: firstLine(check.stderr || check.stdout) };
    if (!check.ok) {
      deps.write(harnessPath, original);
      if (deps.read(checksums) !== undefined) deps.run("python3", [checksums, "--write"], 120_000);
      report.status = syncStatus(report);
      return report;
    }
  }
  if (repairs.length) {
    matrix.updatedAt = new Date().toISOString();
    deps.write(deps.matrixPath, `${JSON.stringify(matrix, null, 2)}\n`);
  }
  report.applied = true;
  for (const found of discoveries) {
    if (!found.ok || !HARNESS_PATCHED.includes(found.client)) continue;
    const missing = found.ids.filter((id) => !catalogTokens(yaml, found.client).has(id));
    if (missing.length) report.missingInHarness[found.client] = missing;
    else delete report.missingInHarness[found.client];
  }
  report.profileIssues = checkProfiles(yaml, discoveries);
  report.status = syncStatus(report);
  return report;
}

function readExistingLocalCatalog(modelsLocalPath: string, deps: SyncDeps): ModelsLocalCatalog | null {
  const raw = deps.read(modelsLocalPath);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ModelsLocalCatalog;
    if (parsed && typeof parsed === "object" && parsed.clients && typeof parsed.clients === "object") {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeModelForClient(client: SyncClient, rawId: string): string {
  if (client === "antigravity") {
    return rawId.replace(EFFORT_SUFFIX, "");
  }
  return rawId;
}

function defaultEffortForTier(tier: CanonicalTier): ReasoningEffort {
  if (tier === "advisor") return "max";
  if (tier === "reviewer") return "high";
  return "xhigh";
}

function modelMatchesDiscovery(client: string, candidate: string, discoveredIds: readonly string[]): boolean {
  if (discoveredIds.includes(candidate)) return true;
  if (client === "antigravity") {
    const stripped = candidate.replace(EFFORT_SUFFIX, "");
    return discoveredIds.some((id) => id === stripped || id.replace(EFFORT_SUFFIX, "") === stripped);
  }
  return false;
}

function computeStalePins(
  routing: RoutingConfig,
  discoveries: readonly Discovery[],
  configDir?: string,
): StalePinWarning[] {
  const warnings: StalePinWarning[] = [];
  for (const [key, pin] of Object.entries(routing.pins ?? {})) {
    const normalizedClient = pin.client === "agy" ? "antigravity" : String(pin.client).toLowerCase();
    const found = discoveries.find((d) => d.client === normalizedClient);
    if (!found || !found.ok || found.ids.length === 0) continue;
    const resolved = resolveModelAlias(normalizedClient as ClientKind, pin.model, configDir);
    const alive =
      modelMatchesDiscovery(normalizedClient, pin.model, found.ids)
      || modelMatchesDiscovery(normalizedClient, resolved, found.ids);
    if (!alive) {
      warnings.push({
        key,
        client: normalizedClient,
        model: pin.model,
        reason: "pin_not_in_live_discovery",
      });
    }
  }
  return warnings;
}

export async function syncUserModels(
  options: UserSyncOptions = {},
  depsOverride: Partial<SyncDeps> = {},
): Promise<UserSyncReport> {
  const deps: SyncDeps = { ...defaultSyncDeps(options.configDir ?? depsOverride.configDir), ...depsOverride };
  const now = options.now ?? new Date().toISOString();
  const modelsLocalPath = depsOverride.modelsLocalPath ?? resolveModelsLocalPath(options.configDir ?? deps.configDir);
  const existing = readExistingLocalCatalog(modelsLocalPath, deps)
    ?? (deps.modelsLocalPath ? null : loadModelsLocal(options.configDir));

  const routing: RoutingConfig = deps.loadRouting
    ? deps.loadRouting()
    : (() => {
        try {
          return loadRoutingConfig(options.configDir ?? deps.configDir);
        } catch {
          return { pins: {}, overrides: {} };
        }
      })();

  const clients = options.clients ?? USER_SYNC_CLIENTS;
  let claudeProbeIds: string[] = [];
  if (options.probeClaude) {
    const harnessYaml = deps.harnessRoot ? deps.read(join(deps.harnessRoot, "harness.yml")) : undefined;
    claudeProbeIds = harnessYaml ? catalogCliIds(harnessYaml, "claude") : [];
    if (!claudeProbeIds.length) {
      claudeProbeIds = existing?.discovered?.claude?.ids ?? ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
    }
  }

  const discoveries = clients.map((client) => {
    const cachedIds = existing?.discovered?.[client]?.ids ?? [];
    return discover(client, deps, client === "claude" && options.probeClaude ? claudeProbeIds : [], cachedIds);
  });

  const codexDisc = discoveries.find((d) => d.client === "codex" && d.ok);
  const staleCodexProfiles = codexDisc ? scanStaleCodexProfiles(deps.home, codexDisc.ids, deps) : [];

  const nextClassified: NonNullable<ModelsLocalCatalog["classified"]> = {
    ...(existing?.classified ?? {}),
  };
  const nextDiscovered: NonNullable<ModelsLocalCatalog["discovered"]> = {
    ...(existing?.discovered ?? {}),
  };
  const nextClients: ModelsLocalCatalog["clients"] = {
    ...(existing?.clients ?? {}),
  };
  const newlyClassified: UserSyncReport["newlyClassified"] = [];

  const classifyFn =
    options.classify
    ?? (async (client: string, modelId: string) =>
      options.offline ? classifyModelOffline(client, modelId) : classifyModelWithJev(client, modelId));

  for (const found of discoveries) {
    if (!found.ok || !found.ids.length) continue;
    nextDiscovered[found.client] = {
      ids: [...found.ids],
      ...(found.efforts ? { efforts: found.efforts } : {}),
      syncedAt: now,
    };

    const uniqueModels = [...new Set(found.ids.map((id) => normalizeModelForClient(found.client, id)))];
    const roleBuckets: Record<CanonicalTier, Array<{ model: string; effort: ReasoningEffort; promote: boolean }>> = {
      advisor: [],
      reviewer: [],
      implementer: [],
      bulk: [],
    };

    for (const modelId of uniqueModels) {
      const cacheKey = `${found.client}/${modelId}`;
      let entry = nextClassified[cacheKey];
      let promote = false;
      if (!entry) {
        const res = await classifyFn(found.client, modelId);
        const role = normalizeRoleToTier(res.role);
        entry = {
          role,
          effort: res.effort,
          tier: res.tier,
          classifiedAt: now,
        };
        promote = res.replacePrimary;
        nextClassified[cacheKey] = entry;
        newlyClassified.push({
          client: found.client,
          model: modelId,
          role,
          effort: res.effort,
          tier: res.tier,
        });
      }
      const tierRole = normalizeRoleToTier(entry.role);
      roleBuckets[tierRole].push({
        model: modelId,
        effort: entry.effort || defaultEffortForTier(tierRole),
        promote,
      });
    }

    const clientRoles: Partial<Record<RoleKind, ModelsLocalRoleEntry>> = {
      ...(nextClients[found.client] ?? {}),
    };
    for (const tier of CANONICAL_TIERS) {
      const bucket = roleBuckets[tier];
      if (!bucket.length) continue;
      const existingPrimary = existing?.clients?.[found.client]?.[tier]?.model;
      const promoted = bucket.filter((b) => b.promote);
      const rest = bucket.filter((b) => !b.promote);
      let ordered = [...promoted, ...rest];
      if (!promoted.length && existingPrimary) {
        const idx = ordered.findIndex((b) => b.model === existingPrimary);
        if (idx > 0) {
          const [kept] = ordered.splice(idx, 1);
          ordered = [kept!, ...ordered];
        }
      }
      const primary = ordered[0]!;
      const chain = ordered.map((b) => b.model);
      clientRoles[tier] = {
        model: primary.model,
        fallbackChain: chain,
        defaultEffort: primary.effort,
      };
    }
    nextClients[found.client] = clientRoles;
  }

  // Strictly read-only check against user routing.json pins.
  const stalePins = computeStalePins(routing, discoveries, options.configDir ?? deps.configDir);

  const catalog: ModelsLocalCatalog = {
    schemaVersion: 1,
    updatedAt: now,
    clients: nextClients,
    discovered: nextDiscovered,
    classified: nextClassified,
    ...(stalePins.length ? { stalePins } : {}),
  };

  let repoSync: SyncReport | undefined;
  if (options.updateRepo) {
    repoSync = syncModels(
      { apply: !options.dryRun, probeClaude: options.probeClaude, clients: options.clients },
      deps,
    );
  }

  let applied = false;
  if (!options.dryRun && !(repoSync?.validation && !repoSync.validation.ok)) {
    const serialized = `${JSON.stringify(catalog, null, 2)}\n`;
    if (deps.writeAtomic) {
      deps.writeAtomic(modelsLocalPath, serialized);
    } else {
      deps.write(modelsLocalPath, serialized);
    }
    applied = true;
  }

  const allSucceeded = discoveries.every((d) => d.ok);
  const status: UserSyncReport["status"] =
    repoSync?.validation && !repoSync.validation.ok
      ? "validation_failed"
      : options.dryRun
        ? "dry_run"
        : allSucceeded
          ? "synced"
          : "partial";

  return {
    status,
    applied,
    modelsLocalPath,
    updatedAt: now,
    discoveries,
    newlyClassified,
    stalePins,
    staleCodexProfiles,
    catalog,
    ...(repoSync ? { repoSync } : {}),
  };
}

export function formatSyncReport(report: SyncReport): string {
  const lines: string[] = [];
  for (const found of report.discoveries) {
    lines.push(found.ok ? `${found.client}: ${found.ids.length} live models` : `${found.client}: skipped (${found.reason})`);
  }
  for (const [client, ids] of Object.entries(report.missingInHarness)) lines.push(`missing in harness.yml [${client}]: ${ids.join(", ")}`);
  for (const [client, ids] of Object.entries(report.staleInHarness)) lines.push(`cataloged but not live [${client}]: ${ids.join(", ")}`);
  for (const fix of report.repairs) lines.push(`${report.applied ? "repaired" : "would repair"} ${fix.client}.${fix.role}: ${fix.from} -> ${fix.to}`);
  for (const item of report.unresolved) lines.push(`needs manual choice ${item.client}.${item.role}: ${item.model} is not live and no fallback is`);
  for (const item of report.invalidOverrides) lines.push(`user override not live: ${item.key} = ${item.model}`);
  for (const stale of report.staleCodexProfiles ?? []) lines.push(`stale codex profile [${stale.file}]: ${stale.model} is not in live cache`);
  if (report.validation) lines.push(`harness validate: ${report.validation.ok ? "ok" : `failed, harness.yml restored (${report.validation.output})`}`);
  for (const issue of report.profileIssues) lines.push(`profile ${issue.profile}.${issue.role}: ${issue.client}/${issue.model}${issue.effort ? `/${issue.effort}` : ""}: ${issue.status} (${issue.reason})`);
  lines.push(`sync status: ${report.status}`);
  return lines.join("\n");
}

export function formatUserSyncReport(report: UserSyncReport): string {
  const lines: string[] = [];
  for (const found of report.discoveries) {
    if (found.ok) {
      const via = found.source && found.source !== "live" ? ` (${found.source})` : "";
      const warn = found.warning ? ` [warn: ${found.warning}]` : "";
      lines.push(`${found.client}: ${found.ids.length} models${via}${warn}`);
    } else {
      lines.push(`${found.client}: skipped (${found.reason ?? "unavailable"})`);
    }
  }
  if (report.newlyClassified.length) {
    lines.push(`classified ${report.newlyClassified.length} new model(s):`);
    for (const item of report.newlyClassified) {
      lines.push(`  ${item.client}/${item.model} -> ${item.role} (${item.effort}, ${item.tier})`);
    }
  }
  for (const warn of report.staleCodexProfiles) {
    lines.push(`warning: stale Codex profile ${warn.file} references ${warn.model}`);
  }
  for (const pin of report.stalePins) {
    lines.push(`warning: stale pin ${pin.key} -> ${pin.client}/${pin.model} (${pin.reason})`);
  }
  lines.push(`models.local.json: ${report.status === "validation_failed" ? "not updated (repo validation failed)" : report.applied ? "updated" : "dry run"} (${report.modelsLocalPath})`);
  if (report.repoSync) {
    lines.push("--- repo sync (--update-repo) ---");
    lines.push(formatSyncReport(report.repoSync));
  }
  return lines.join("\n");
}
