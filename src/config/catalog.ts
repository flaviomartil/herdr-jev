import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { hasExhaustedUsageQuota } from "../harness/quota.js";
import { accountCli, Health } from "../failover/health.js";
import { isTestGuardActive, resolveConfigDir, resolveConfigDirs } from "../herdr/state-dir.js";
import {
  ROLE_KINDS,
  normalizeRoleToTier,
  type ClientKind,
  type RoleKind,
  type ReasoningEffort,
} from "../types/index.js";
import { resolveBaseClientKind } from "./aliases.js";
import { assertNotSymlink, backupIfCorrupt, getPinFor, loadModelsLocal, loadRoutingConfig, readExistingJsonObject, resolveModelAlias, resolveModelsLocalPath } from "./pins.js";

export interface ModelCatalogEntry {
  model: string;
  fallbackChain: string[];
  defaultEffort: ReasoningEffort;
  extraFlags: string[];
  description: string;
}

export type CatalogSchema = {
  updatedAt: string;
  clients: Record<ClientKind, Record<RoleKind, ModelCatalogEntry>>;
};

export interface QuotaEntry {
  client: string;
  model: string;
  exhaustedAt: string;
  expiresAt: string;
}

const DEFAULT_CONFIG_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../config/models.json",
);

function userConfigDir(): string {
  return resolveConfigDir();
}

function readableUserFile(name: string): string {
  for (const dir of resolveConfigDirs()) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return join(userConfigDir(), name);
}

function userConfigFile(): string {
  return join(userConfigDir(), "herdr-jev-models.json");
}

function userQuotasFile(): string {
  return join(userConfigDir(), "herdr-jev-quotas.json");
}

const VALID_EFFORTS: readonly string[] = ["standard", "high", "xhigh", "max"];

function validateRoleEntry(client: string, role: string, entry: Partial<ModelCatalogEntry> | undefined): void {
  if (!entry || typeof entry !== "object") throw new Error(`Invalid models catalog: ${client}/${role} entry is missing`);
  if (typeof entry.model !== "string" || entry.model.trim() === "") throw new Error(`Invalid models catalog: ${client}/${role} requires a model`);
  if (!Array.isArray(entry.fallbackChain) || entry.fallbackChain.length === 0 || entry.fallbackChain.some((m) => typeof m !== "string")) {
    throw new Error(`Invalid models catalog: ${client}/${role} requires a nonempty fallbackChain`);
  }
  if (!Array.isArray(entry.extraFlags) || entry.extraFlags.some((flag) => typeof flag !== "string")) {
    throw new Error(`Invalid models catalog: ${client}/${role} requires extraFlags as an array of strings`);
  }
  if (typeof entry.defaultEffort !== "string" || !VALID_EFFORTS.includes(entry.defaultEffort)) {
    throw new Error(`Invalid models catalog: ${client}/${role} requires defaultEffort standard, high, xhigh or max`);
  }
}

export function validateCatalog(catalog: unknown): CatalogSchema {
  const clients = (catalog as { clients?: Record<string, Record<string, Partial<ModelCatalogEntry>> | undefined> } | null)?.clients;
  if (!clients || typeof clients !== "object") throw new Error("Invalid models catalog: missing clients");
  for (const [client, roles] of Object.entries(clients)) {
    for (const role of ROLE_KINDS) {
      validateRoleEntry(client, role, roles?.[role]);
    }
  }
  return catalog as CatalogSchema;
}

export function loadBaseCatalog(): CatalogSchema {
  if (existsSync(DEFAULT_CONFIG_PATH)) {
    const raw = readFileSync(DEFAULT_CONFIG_PATH, "utf-8");
    return validateCatalog(JSON.parse(raw));
  }
  throw new Error(`Base models configuration not found at ${DEFAULT_CONFIG_PATH}`);
}

export function loadUserOverrides(configDir?: string): Record<string, string> {
  const routing = loadRoutingConfig(configDir);
  if (configDir) {
    return routing.overrides;
  }
  const file = readableUserFile("herdr-jev-models.json");
  let legacy: Record<string, string> = {};
  if (existsSync(file)) {
    try {
      legacy = JSON.parse(readFileSync(file, "utf-8"));
    } catch {
      legacy = {};
    }
  }
  return { ...legacy, ...routing.overrides };
}

function writeAtomicJson(target: string, data: unknown): void {
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      throw new Error(`Refusing unsafe config path: ${target}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { void 0; }
    throw err;
  }
}

export function saveUserOverride(clientRoleKey: string, newModel: string): void {
  const dir = userConfigDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const current = loadUserOverrides();
  current[clientRoleKey] = newModel;
  writeAtomicJson(userConfigFile(), current);
}

export function loadQuotaRecords(configDir?: string): QuotaEntry[] {
  const file = configDir ? join(configDir, "herdr-jev-quotas.json") : readableUserFile("herdr-jev-quotas.json");
  if (existsSync(file)) {
    try {
      const records = JSON.parse(readFileSync(file, "utf-8")) as QuotaEntry[];
      const now = Date.now();
      // Filter out already expired entries
      return records.filter((r) => new Date(r.expiresAt).getTime() > now);
    } catch {
      return [];
    }
  }
  return [];
}

function healthCliNames(client: string): string[] {
  const norm = client.trim().toLowerCase();
  const base = resolveBaseClientKind(norm);
  const names = new Set<string>([norm, base]);
  if (base === "antigravity") names.add("agy");
  return [...names];
}

function isLockedInHealthStore(client: string, model: string, account?: string): boolean {
  if (isTestGuardActive() && !process.env.HERDR_JEV_HEALTH_DIR && !process.env.XDG_STATE_HOME) {
    return false;
  }
  try {
    const health = new Health();
    for (const cli of healthCliNames(client)) {
      if (health.lockoutFor(cli, model, account)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function isModelExhausted(client: string, model: string, configDir?: string, account?: string): boolean {
  const activeQuotas = loadQuotaRecords(configDir);
  const quotaClient = accountCli(client, account).toLowerCase();
  const quotaHit = activeQuotas.some(
    (q) =>
      q.client.toLowerCase() === quotaClient &&
      (q.model === "*" || q.model.toLowerCase() === model.toLowerCase()),
  );
  if (quotaHit) return true;
  return isLockedInHealthStore(client, model, account);
}

export function parseResetUntil(input?: string): Date | null {
  if (!input) return null;
  const direct = Date.parse(input);
  if (Number.isFinite(direct) && direct > Date.now()) return new Date(direct);
  const resetMatch = input.match(/(?:resets[_\s]*at|try again at)\s*[:=]?\s*([0-9T:.\-+Z ]+(?:AM|PM|UTC)?)/i)?.[1]?.trim();
  if (resetMatch) {
    const parsed = Date.parse(resetMatch);
    if (Number.isFinite(parsed) && parsed > Date.now()) return new Date(parsed);
  }
  return null;
}

export function markModelExhausted(client: string, model: string, durationMinutes: number | string = 120, untilIso?: string): void {
  const dir = userConfigDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const now = new Date();
  const rawUntil = typeof durationMinutes === "string" ? durationMinutes : untilIso;
  const minutes = typeof durationMinutes === "number" && Number.isFinite(durationMinutes) && durationMinutes > 0 ? durationMinutes : 120;
  const expires = parseResetUntil(rawUntil) ?? new Date(now.getTime() + minutes * 60 * 1000);
  const current = loadQuotaRecords().filter(
    (q) => !(q.client.toLowerCase() === client.toLowerCase() && q.model.toLowerCase() === model.toLowerCase()),
  );
  current.push({
    client,
    model,
    exhaustedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
  });
  writeAtomicJson(userQuotasFile(), current);
}

export function resetQuotas(filterClient?: string, filterModel?: string): void {
  mkdirSync(userConfigDir(), { recursive: true, mode: 0o700 });
  if (!filterClient && !filterModel) {
    writeAtomicJson(userQuotasFile(), []);
    return;
  }
  const current = loadQuotaRecords();
  const filtered = current.filter((q) => {
    if (filterClient && q.client.toLowerCase() !== filterClient.toLowerCase()) return true;
    if (filterModel && q.model.toLowerCase() !== filterModel.toLowerCase()) return true;
    return false;
  });
  writeAtomicJson(userQuotasFile(), filtered);
}

export interface ActiveModelResolution {
  model: string;
  entry: ModelCatalogEntry;
  usedFallback: boolean;
  originalRequested?: string;
  allExhausted: boolean;
}

export function resolveActiveModel(
  client: ClientKind,
  role: RoleKind,
  configDir?: string,
  account?: string,
): ActiveModelResolution {
  const base = resolveBaseClientKind(client);
  const tier = normalizeRoleToTier(role);
  const catalog = loadBaseCatalog();
  const rawCatalogRoles =
    (catalog.clients as Record<string, Record<RoleKind, ModelCatalogEntry>>)[client] ??
    catalog.clients[base] ??
    (base === "kiro" ? undefined : catalog.clients.claude);
  const baseEntry =
    rawCatalogRoles?.[role] ??
    rawCatalogRoles?.[tier] ??
    (tier === "bulk" ? rawCatalogRoles?.reader : undefined);
  if (!baseEntry) throw new Error(`No configured model for ${client}/${role}; use an explicit verified peer model`);

  // Layer 4 (above config/models.json): synced live models.local.json
  const localCatalog = loadModelsLocal(configDir);
  const localRoles = localCatalog?.clients?.[client] ?? localCatalog?.clients?.[base];
  const localEntry =
    localRoles?.[role] ??
    localRoles?.[tier] ??
    (tier === "bulk" ? localRoles?.reader : undefined);

  const entry: ModelCatalogEntry = localEntry
    ? {
        model: localEntry.model || baseEntry.model,
        fallbackChain:
          Array.isArray(localEntry.fallbackChain) && localEntry.fallbackChain.length > 0
            ? localEntry.fallbackChain
            : baseEntry.fallbackChain,
        defaultEffort:
          localEntry.defaultEffort && VALID_EFFORTS.includes(localEntry.defaultEffort)
            ? localEntry.defaultEffort
            : baseEntry.defaultEffort,
        extraFlags: Array.isArray(localEntry.extraFlags) ? localEntry.extraFlags : baseEntry.extraFlags,
        description: localEntry.description || baseEntry.description,
      }
    : baseEntry;

  // Layer 1 (highest): environment variable override HERDR_JEV_<CLIENT>_<ROLE> / HERDR_JEV_<BASE>_<ROLE>
  const clientKey = client.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const baseKey = base.toUpperCase();
  const roleKey = role.toUpperCase();
  const tierKey = tier.toUpperCase();
  const envCandidates = [
    `HERDR_JEV_${clientKey}_${roleKey}`,
    `HERDR_JEV_${baseKey}_${roleKey}`,
    ...(tierKey !== roleKey ? [`HERDR_JEV_${clientKey}_${tierKey}`, `HERDR_JEV_${baseKey}_${tierKey}`] : []),
  ];
  const envVal = envCandidates.map((k) => process.env[k]?.trim()).find((v) => v && v.length > 0);

  // Layer 2: same-client pin in routing.json
  const routing = loadRoutingConfig(configDir);
  const pinHit = getPinFor(client, role, configDir, routing);
  const sameClientPin =
    pinHit && resolveBaseClientKind(pinHit.pin.client) === base ? pinHit.pin : undefined;

  // Layer 3: user overrides (routing.json overrides + legacy herdr-jev-models.json)
  const userOverrides = loadUserOverrides(configDir);
  const overrideCandidates = [
    `${client}.${role}`,
    `${base}.${role}`,
    ...(tier !== role ? [`${client}.${tier}`, `${base}.${tier}`] : []),
  ];
  const overrideModel = overrideCandidates.map((k) => userOverrides[k]?.trim()).find((v) => v && v.length > 0);

  const rawPrimary = envVal ?? sameClientPin?.model ?? overrideModel ?? entry.model;
  const primaryModel = resolveModelAlias(client, rawPrimary, configDir);
  const effectiveEffort: ReasoningEffort = sameClientPin?.effort ?? entry.defaultEffort;

  // Build candidate chain: primary model first, then fallbackChain
  const candidateChain = Array.from(
    new Set([primaryModel, ...(entry.fallbackChain ?? [primaryModel]).map((m) => resolveModelAlias(client, m, configDir))]),
  );

  // Find first candidate in chain that has active quota / is not locked in health.json
  for (const candidate of candidateChain) {
    if (!isModelExhausted(client, candidate, configDir, account) && !isModelExhausted(base, candidate, configDir, account)) {
      const isFallback = candidate !== primaryModel;
      return {
        model: candidate,
        entry: { ...entry, model: candidate, defaultEffort: effectiveEffort },
        usedFallback: isFallback,
        originalRequested: isFallback ? primaryModel : undefined,
        allExhausted: false,
      };
    }
  }

  // If all are exhausted, use the last in chain with fallback indicator and allExhausted = true
  const lastResort = candidateChain[candidateChain.length - 1];
  return {
    model: lastResort,
    entry: { ...entry, model: lastResort, defaultEffort: effectiveEffort },
    usedFallback: true,
    originalRequested: primaryModel,
    allExhausted: true,
  };
}

export function isClientExhausted(client: ClientKind, role: RoleKind, account?: string): boolean {
  if (resolveBaseClientKind(client) === "codex" && accountCli("codex", account) === "codex" && hasExhaustedUsageQuota("codex")) return true;
  if (resolveBaseClientKind(client) === "kiro" && !loadBaseCatalog().clients.kiro?.[role]) return true;
  return resolveActiveModel(client, role, undefined, account).allExhausted;
}

export function integrateDiscoveredModel(input: {
  client: ClientKind;
  modelName: string;
  role: RoleKind;
  effort: ReasoningEffort;
  replacePrimary: boolean;
  description?: string;
}): { updated: boolean; role: RoleKind; isPrimary: boolean; chain: string[] } {
  const dir = userConfigDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const base = resolveBaseClientKind(input.client);
  const catalog = loadBaseCatalog();
  const currentEntry =
    (catalog.clients as Record<string, Record<RoleKind, ModelCatalogEntry>>)[input.client]?.[input.role] ??
    catalog.clients[base]?.[input.role] ??
    catalog.clients.claude[input.role];
  const tier = normalizeRoleToTier(input.role);
  const localCatalog = loadModelsLocal();
  const localRoles = localCatalog?.clients?.[input.client] ?? localCatalog?.clients?.[base];
  const localEntry =
    localRoles?.[input.role] ??
    localRoles?.[tier] ??
    (tier === "bulk" ? localRoles?.reader : undefined);
  const resolvedEntry: ModelCatalogEntry = localEntry
    ? {
        model: localEntry.model || currentEntry.model,
        fallbackChain:
          Array.isArray(localEntry.fallbackChain) && localEntry.fallbackChain.length > 0
            ? localEntry.fallbackChain
            : currentEntry.fallbackChain,
        defaultEffort:
          localEntry.defaultEffort && VALID_EFFORTS.includes(localEntry.defaultEffort)
            ? localEntry.defaultEffort
            : currentEntry.defaultEffort,
        extraFlags: Array.isArray(localEntry.extraFlags) ? localEntry.extraFlags : currentEntry.extraFlags,
        description: localEntry.description || currentEntry.description,
      }
    : currentEntry;
  const userOverrides = loadUserOverrides();
  const overrideKey = `${input.client}.${input.role}`;

  let currentPrimary = userOverrides[overrideKey] ?? resolvedEntry.model;
  let chain = resolvedEntry.fallbackChain ? [...resolvedEntry.fallbackChain] : [currentPrimary];

  if (!chain.includes(currentPrimary)) {
    chain.unshift(currentPrimary);
  }

  // If already in chain and already primary
  if (input.replacePrimary) {
    // New model becomes primary, previous primary becomes 2nd in fallback chain
    chain = [input.modelName, ...chain.filter((m) => m !== input.modelName)];
    saveUserOverride(overrideKey, input.modelName);
  } else {
    // New model appended to fallback chain
    if (!chain.includes(input.modelName)) {
      chain.push(input.modelName);
    }
    const persistedChain = resolvedEntry.fallbackChain ? [...resolvedEntry.fallbackChain] : [resolvedEntry.model];
    if (!persistedChain.includes(input.modelName)) {
      persistedChain.push(input.modelName);
    }
    const targetClients = { ...(localCatalog?.clients ?? {}) };
    const targetClientRoles = { ...(targetClients[input.client] ?? targetClients[base] ?? {}) };
    targetClientRoles[input.role] = {
      model: resolvedEntry.model,
      fallbackChain: persistedChain,
      defaultEffort: resolvedEntry.defaultEffort,
      extraFlags: resolvedEntry.extraFlags,
      description: resolvedEntry.description,
    };
    targetClients[input.client] = targetClientRoles;
    const target = resolveModelsLocalPath();
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    assertNotSymlink(target);
    backupIfCorrupt(target);
    const existing = readExistingJsonObject(target);
    writeAtomicJson(target, {
      ...(localCatalog ?? {}),
      ...(existing ?? {}),
      updatedAt: new Date().toISOString(),
      clients: targetClients,
    });
  }

  return {
    updated: true,
    role: input.role,
    isPrimary: input.replacePrimary,
    chain,
  };
}
