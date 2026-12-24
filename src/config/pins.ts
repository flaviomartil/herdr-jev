import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseAccounts, type AccountsConfig } from "./accounts.js";
import { resolveBaseClientKind } from "./aliases.js";
import { isTestGuardActive, resolveConfigDir, resolveConfigDirs } from "../herdr/state-dir.js";
import { parseModelOverrides } from "../judge/index.js";
import {
  normalizeRoleToTier,
  type CanonicalTier,
  type ClientKind,
  type ReasoningEffort,
  type RoleKind,
} from "../types/index.js";

export type RoutingPin = {
  client: ClientKind;
  model: string;
  effort?: ReasoningEffort;
  fallback?: "auto" | "strict";
};

export type RoutingConfig = {
  pins: Record<string, RoutingPin>;
  overrides: Record<string, string>;
  crossHarness?: { mode: "auto" | "mapped" | "disabled"; peers?: ClientKind[] };
  accounts?: AccountsConfig;
};

export interface ModelsLocalRoleEntry {
  model: string;
  fallbackChain: string[];
  defaultEffort?: ReasoningEffort;
  extraFlags?: string[];
  description?: string;
}

export interface ModelsLocalCatalog {
  schemaVersion?: number;
  updatedAt: string;
  clients: Record<string, Partial<Record<RoleKind, ModelsLocalRoleEntry>>>;
  discovered?: Record<string, { ids: string[]; efforts?: Record<string, string[]>; syncedAt?: string }>;
  classified?: Record<string, { role: RoleKind; effort: ReasoningEffort; tier?: string; classifiedAt?: string }>;
  stalePins?: Array<{ key: string; client: string; model: string; reason: string }>;
}

const VALID_PIN_EFFORTS = new Set<string>(["standard", "high", "xhigh", "max"]);
const VALID_CROSS_MODES = new Set<string>(["auto", "mapped", "disabled"]);

const FAMILY_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  claude: {
    fable: "claude-fable-5-2",
    "fable-5": "claude-fable-5-2",
    "fable-5-2": "claude-fable-5-2",
    "fable-5-1": "claude-fable-5-1",
    opus: "claude-opus-5-5",
    "opus-5": "claude-opus-5-5",
    "opus-5-5": "claude-opus-5-5",
    sonnet: "claude-sonnet-5-5",
    "sonnet-5": "claude-sonnet-5-5",
    "claude-sonnet-5": "claude-sonnet-5-5",
    "sonnet-5-5": "claude-sonnet-5-5",
    haiku: "claude-haiku-5-5",
    "haiku-5": "claude-haiku-5-5",
    "haiku-5-5": "claude-haiku-5-5",
  },
  codex: {
    astra: "gpt-6.2-astra",
    sol: "gpt-6.2-sol",
    terra: "gpt-6.1-terra",
    luna: "gpt-6-luna",
  },
  antigravity: {
    orchestrator: "gemini-pro-orchestrator",
    neon: "gemini-4-neon",
    carbon: "gemini-4-carbon",
    hydrogen: "gemini-4-hydrogen",
    pro: "gemini-4-neon",
    flash: "gemini-4-hydrogen",
  },
  kimi: {
    pro: "kimi-code/k3.1-pro",
    "k3.1-pro": "kimi-code/k3.1-pro",
    coding: "kimi-code/kimi-for-coding",
    "kimi-for-coding": "kimi-code/kimi-for-coding",
    fast: "kimi-code/kimi-for-coding-highspeed",
    "kimi-for-coding-highspeed": "kimi-code/kimi-for-coding-highspeed",
    k3: "kimi-code/k3",
  },
  opencode: {
    pro: "opencode-go/gpt-6-luna",
    coding: "opencode-go/gpt-6-luna",
    fast: "opencode-go/glm-5.3-flash",
  },
};

function defaultUserHerdrJevConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HERDR_JEV_CONFIG_DIR?.trim();
  if (explicit) return resolveConfigDir(env);
  if (isTestGuardActive(env)) return resolveConfigDir(env);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg.startsWith("/") ? xdg : join(env.HOME?.trim() || homedir(), ".config");
  return join(base, "herdr-jev");
}

function effectiveConfigDir(configDir?: string): string {
  if (configDir && configDir.trim()) return configDir.trim();
  return defaultUserHerdrJevConfigDir();
}

export function resolveRoutingConfigPath(configDir?: string): string {
  return join(effectiveConfigDir(configDir), "routing.json");
}

export function resolveModelsLocalPath(configDir?: string): string {
  return join(effectiveConfigDir(configDir), "models.local.json");
}

export function assertNotSymlink(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink config path: ${filePath}`);
    }
    if (st.isDirectory()) {
      throw new Error(`Refusing directory config path: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
}

function writeAtomicJson(target: string, data: unknown): void {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    void 0;
  }
  assertNotSymlink(target);
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      void 0;
    }
    throw err;
  }
}

export function normalizePinKey(sourceTier: string): string {
  const cleaned = sourceTier.trim().toLowerCase().replace(":", ".");
  const parts = cleaned.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid pin key "${sourceTier}". Expected <client>.<tier> (e.g. claude.implementer)`);
  }
  const client = parts[0] === "*" ? "*" : parts[0];
  const role = parts[1];
  return `${client}.${role}`;
}

function sanitizeEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === "medium") return "standard";
  return VALID_PIN_EFFORTS.has(lower) ? (lower as ReasoningEffort) : undefined;
}

function sanitizePin(raw: unknown): RoutingPin | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const client = typeof record.client === "string" ? record.client.trim().toLowerCase() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (!client || !model) return null;
  const effort = sanitizeEffort(record.effort);
  const fallback = record.fallback === "strict" ? "strict" : record.fallback === "auto" ? "auto" : undefined;
  return {
    client: client as ClientKind,
    model,
    ...(effort ? { effort } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

type JsonFileRead =
  | { kind: "missing" }
  | { kind: "ok"; value: Record<string, unknown> }
  | { kind: "corrupt"; error: string };

function readJsonFile(path: string): JsonFileRead {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "corrupt", error: (err as Error).message };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { kind: "ok", value: parsed as Record<string, unknown> };
    }
    return { kind: "corrupt", error: "not a JSON object" };
  } catch (err) {
    return { kind: "corrupt", error: (err as Error).message };
  }
}

const warnedCorrupt = new Set<string>();

/** Missing means "no config"; an unreadable file is also ignored, but never silently. */
function readJsonObject(path: string): Record<string, unknown> | null {
  const read = readJsonFile(path);
  if (read.kind === "ok") return read.value;
  if (read.kind === "corrupt" && !warnedCorrupt.has(path)) {
    warnedCorrupt.add(path);
    process.stderr.write(`herdr-jev: ignoring unreadable config ${path} (${read.error}); it is kept and backed up before the next write\n`);
  }
  return null;
}

/** Copy an unreadable config aside so a rewrite cannot destroy what was in it. */
export function backupIfCorrupt(path: string): void {
  if (readJsonFile(path).kind !== "corrupt") return;
  const backup = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(path, backup);
  process.stderr.write(`herdr-jev: saved the unreadable ${path} to ${backup} before rewriting it\n`);
}

export function readExistingJsonObject(path: string): Record<string, unknown> | null {
  const read = readJsonFile(path);
  return read.kind === "ok" ? read.value : null;
}

export function loadModelsLocal(configDir?: string): ModelsLocalCatalog | null {
  const candidates: string[] = [resolveModelsLocalPath(configDir)];
  if (!configDir && !process.env.HERDR_JEV_CONFIG_DIR?.trim() && !isTestGuardActive()) {
    for (const dir of resolveConfigDirs()) {
      const p = join(dir, "models.local.json");
      if (!candidates.includes(p)) candidates.push(p);
    }
  }
  for (const path of candidates) {
    const raw = readJsonObject(path);
    if (raw && raw.clients && typeof raw.clients === "object" && !Array.isArray(raw.clients)) {
      return raw as unknown as ModelsLocalCatalog;
    }
  }
  return null;
}

function readLegacyJevModelsYml(homeDir: string): Record<string, string> {
  const path = join(homeDir, ".config", "jev", "models.local.yml");
  if (!existsSync(path)) return {};
  try {
    const parsed = parseModelOverrides(readFileSync(path, "utf-8"));
    const out: Record<string, string> = {};
    if (parsed.claude?.fable) out["claude.advisor"] = parsed.claude.fable;
    if (parsed.claude?.opus) out["claude.reviewer"] = parsed.claude.opus;
    if (parsed.claude?.sonnet) out["claude.implementer"] = parsed.claude.sonnet;
    if (parsed.claude?.haiku) {
      out["claude.bulk"] = parsed.claude.haiku;
      out["claude.reader"] = parsed.claude.haiku;
    }
    if (parsed.codex?.astra) out["codex.advisor"] = parsed.codex.astra;
    if (parsed.codex?.sol) out["codex.reviewer"] = parsed.codex.sol;
    if (parsed.codex?.terra) out["codex.implementer"] = parsed.codex.terra;
    if (parsed.codex?.luna) {
      out["codex.bulk"] = parsed.codex.luna;
      out["codex.reader"] = parsed.codex.luna;
    }
    if (parsed.agy?.orchestrator) out["antigravity.advisor"] = parsed.agy.orchestrator;
    if (parsed.agy?.carbon) out["antigravity.reviewer"] = parsed.agy.carbon;
    if (parsed.agy?.neon || parsed.agy?.pro) out["antigravity.implementer"] = (parsed.agy.neon ?? parsed.agy.pro)!;
    if (parsed.agy?.hydrogen || parsed.agy?.flash) {
      const bulkModel = (parsed.agy.hydrogen ?? parsed.agy.flash)!;
      out["antigravity.bulk"] = bulkModel;
      out["antigravity.reader"] = bulkModel;
    }
    return out;
  } catch {
    return {};
  }
}

export function loadRoutingConfig(configDir?: string): RoutingConfig {
  const overrides: Record<string, string> = {};
  const pins: Record<string, RoutingPin> = {};
  let crossHarness: RoutingConfig["crossHarness"];
  let accounts: AccountsConfig | undefined;

  const allowHostLegacy = !configDir && !process.env.HERDR_JEV_CONFIG_DIR?.trim() && !isTestGuardActive();

  // 1. Lowest fallback: legacy ~/.config/jev/models.local.yml (host-only, non-destructive)
  if (allowHostLegacy) {
    Object.assign(overrides, readLegacyJevModelsYml(process.env.HOME?.trim() || homedir()));
  }

  // 2. Legacy herdr-jev-models.json (same configDir first, then host legacy config dirs)
  const legacyModelFiles: string[] = [];
  if (configDir) {
    legacyModelFiles.push(join(configDir, "herdr-jev-models.json"));
  } else {
    for (const dir of [...resolveConfigDirs()].reverse()) {
      legacyModelFiles.push(join(dir, "herdr-jev-models.json"));
    }
    const primaryLegacy = join(effectiveConfigDir(), "herdr-jev-models.json");
    if (!legacyModelFiles.includes(primaryLegacy)) legacyModelFiles.push(primaryLegacy);
  }
  for (const file of legacyModelFiles) {
    const raw = readJsonObject(file);
    if (!raw) continue;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v.trim()) overrides[k] = v.trim();
    }
  }

  // 3. Canonical routing.json (primary dir wins over fallback dirs)
  const routingPaths: string[] = [];
  if (!configDir && allowHostLegacy) {
    for (const dir of [...resolveConfigDirs()].reverse()) {
      routingPaths.push(join(dir, "routing.json"));
    }
  }
  const primaryPath = resolveRoutingConfigPath(configDir);
  if (!routingPaths.includes(primaryPath)) routingPaths.push(primaryPath);

  for (const path of routingPaths) {
    const raw = readJsonObject(path);
    if (!raw) continue;
    if (raw.overrides && typeof raw.overrides === "object" && !Array.isArray(raw.overrides)) {
      for (const [k, v] of Object.entries(raw.overrides as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) overrides[k] = v.trim();
      }
    }
    if (raw.pins && typeof raw.pins === "object" && !Array.isArray(raw.pins)) {
      for (const [k, v] of Object.entries(raw.pins as Record<string, unknown>)) {
        const sanitized = sanitizePin(v);
        if (sanitized) {
          try {
            pins[normalizePinKey(k)] = sanitized;
          } catch {
            // Skip malformed key
          }
        }
      }
    }
    if (raw.accounts !== undefined) {
      const parsed = parseAccounts(raw.accounts);
      if ("error" in parsed) {
        if (!warnedCorrupt.has(`${path}#accounts`)) {
          warnedCorrupt.add(`${path}#accounts`);
          process.stderr.write(`herdr-jev: ignoring invalid accounts in ${path} (${parsed.error}); no accounts are declared\n`);
        }
      } else if (Object.keys(parsed.accounts).length > 0) {
        accounts = parsed.accounts;
      }
    }
    if (raw.crossHarness && typeof raw.crossHarness === "object" && !Array.isArray(raw.crossHarness)) {
      const ch = raw.crossHarness as Record<string, unknown>;
      const mode = typeof ch.mode === "string" && VALID_CROSS_MODES.has(ch.mode)
        ? (ch.mode as "auto" | "mapped" | "disabled")
        : undefined;
      if (mode) {
        const peers = Array.isArray(ch.peers)
          ? ch.peers.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim().toLowerCase() as ClientKind)
          : undefined;
        crossHarness = { mode, ...(peers && peers.length > 0 ? { peers } : {}) };
      }
    }
  }

  return {
    pins,
    overrides,
    ...(crossHarness ? { crossHarness } : {}),
    ...(accounts ? { accounts } : {}),
  };
}

export function saveRoutingConfig(cfg: RoutingConfig, configDir?: string): void {
  const sanitizedPins: Record<string, RoutingPin> = {};
  for (const [k, v] of Object.entries(cfg.pins ?? {})) {
    const clean = sanitizePin(v);
    if (clean) sanitizedPins[normalizePinKey(k)] = clean;
  }
  const sanitizedOverrides: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.overrides ?? {})) {
    if (typeof v === "string" && v.trim()) sanitizedOverrides[k] = v.trim();
  }
  const payload: RoutingConfig = {
    pins: sanitizedPins,
    overrides: sanitizedOverrides,
    ...(cfg.crossHarness && VALID_CROSS_MODES.has(cfg.crossHarness.mode)
      ? {
          crossHarness: {
            mode: cfg.crossHarness.mode,
            ...(cfg.crossHarness.peers?.length ? { peers: [...cfg.crossHarness.peers] } : {}),
          },
        }
      : {}),
  };
  const target = resolveRoutingConfigPath(configDir);
  assertNotSymlink(target);
  backupIfCorrupt(target);
  const keptAccounts = cfg.accounts ?? readExistingJsonObject(target)?.accounts;
  if (keptAccounts !== undefined) (payload as Record<string, unknown>).accounts = keptAccounts;
  writeAtomicJson(target, payload);
}

export function resolveModelAlias(client: ClientKind, modelOrAlias: string, configDir?: string): string {
  const trimmed = modelOrAlias.trim();
  if (!trimmed) return trimmed;
  const base = resolveBaseClientKind(client);
  const lower = trimmed.toLowerCase();

  // Check synced live models.local.json first for newer family matches (e.g. gpt-6.3-luna)
  const local = loadModelsLocal(configDir);
  const discoveredIds = local?.discovered?.[client]?.ids ?? local?.discovered?.[base]?.ids ?? [];
  if (discoveredIds.length > 0) {
    if (discoveredIds.includes(trimmed)) return trimmed;
    const familyRe = new RegExp(`(?:^|[-/.])${lower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[-/.])`, "i");
    const matchedLive = discoveredIds.find((id) => familyRe.test(id));
    if (matchedLive) return matchedLive;
  }

  return resolveDeclaredAlias(base, trimmed);
}

export function resolveDeclaredAlias(client: ClientKind, modelOrAlias: string): string {
  const trimmed = modelOrAlias.trim();
  const clientAliases = FAMILY_ALIASES[resolveBaseClientKind(client)];
  const lower = trimmed.toLowerCase();
  return clientAliases && Object.hasOwn(clientAliases, lower) ? clientAliases[lower]! : trimmed;
}

export function setPin(sourceTier: string, pin: RoutingPin, configDir?: string): RoutingConfig {
  const key = normalizePinKey(sourceTier);
  const targetClient = (pin.client === "agy" ? "antigravity" : pin.client.trim().toLowerCase()) as ClientKind;
  const resolvedModel = resolveModelAlias(targetClient, pin.model, configDir);
  if (!resolvedModel) {
    throw new Error("Pin model must be non-empty");
  }
  const effort = pin.effort !== undefined ? sanitizeEffort(pin.effort) : undefined;
  if (pin.effort !== undefined && !effort) {
    throw new Error(`Invalid effort "${pin.effort}". Expected standard, high, xhigh, or max`);
  }
  const fallback = pin.fallback === "strict" ? "strict" : "auto";
  const current = loadRoutingConfig(configDir);
  const next: RoutingConfig = {
    ...current,
    pins: {
      ...current.pins,
      [key]: {
        client: targetClient,
        model: resolvedModel,
        ...(effort ? { effort } : {}),
        fallback,
      },
    },
  };
  saveRoutingConfig({ ...next, accounts: undefined }, configDir);
  return next;
}

export function unsetPin(sourceTier: string, configDir?: string): RoutingConfig {
  const key = normalizePinKey(sourceTier);
  const current = loadRoutingConfig(configDir);
  const nextPins = { ...current.pins };
  delete nextPins[key];
  const next: RoutingConfig = {
    ...current,
    pins: nextPins,
  };
  saveRoutingConfig({ ...next, accounts: undefined }, configDir);
  return next;
}

export function listPins(configDir?: string): Array<{ key: string; pin: RoutingPin }> {
  const cfg = loadRoutingConfig(configDir);
  return Object.entries(cfg.pins)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, pin]) => ({ key, pin }));
}

export function getPinFor(
  sourceClient: ClientKind,
  role: RoleKind | CanonicalTier | string,
  configDir?: string,
  config?: RoutingConfig,
): { key: string; pin: RoutingPin } | null {
  const cfg = config ?? loadRoutingConfig(configDir);
  const src = sourceClient.trim().toLowerCase();
  const base = resolveBaseClientKind(sourceClient);
  const rawRole = role.trim().toLowerCase();
  const tier = normalizeRoleToTier(rawRole);

  const lookupKeys = Array.from(
    new Set([
      `${src}.${rawRole}`,
      `${src}.${tier}`,
      `${base}.${rawRole}`,
      `${base}.${tier}`,
      ...(tier === "bulk" ? [`${src}.reader`, `${src}.researcher`, `${base}.reader`, `${base}.researcher`] : []),
      `*.${rawRole}`,
      `*.${tier}`,
    ]),
  );

  for (const key of lookupKeys) {
    const hit = cfg.pins[key];
    if (hit) return { key, pin: hit };
  }
  return null;
}
