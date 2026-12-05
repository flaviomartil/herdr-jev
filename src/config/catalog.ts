import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { hasExhaustedUsageQuota } from "../harness/bridge.js";
import { resolveConfigDir, resolveConfigDirs } from "../herdr/state-dir.js";
import { ROLE_KINDS, type ClientKind, type RoleKind, type ReasoningEffort } from "../types/index.js";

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

const VALID_EFFORTS: readonly string[] = ["standard", "high", "xhigh"];

export function validateCatalog(catalog: unknown): CatalogSchema {
  const clients = (catalog as { clients?: Record<string, Record<string, Partial<ModelCatalogEntry>> | undefined> } | null)?.clients;
  if (!clients || typeof clients !== "object") throw new Error("Invalid models catalog: missing clients");
  for (const [client, roles] of Object.entries(clients)) {
    for (const role of ROLE_KINDS) {
      const entry = roles?.[role];
      if (!entry || typeof entry !== "object") throw new Error(`Invalid models catalog: ${client}/${role} entry is missing`);
      if (typeof entry.model !== "string" || entry.model.trim() === "") throw new Error(`Invalid models catalog: ${client}/${role} requires a model`);
      if (!Array.isArray(entry.fallbackChain) || entry.fallbackChain.length === 0 || entry.fallbackChain.some((m) => typeof m !== "string")) {
        throw new Error(`Invalid models catalog: ${client}/${role} requires a nonempty fallbackChain`);
      }
      if (!Array.isArray(entry.extraFlags) || entry.extraFlags.some((flag) => typeof flag !== "string")) {
        throw new Error(`Invalid models catalog: ${client}/${role} requires extraFlags as an array of strings`);
      }
      if (typeof entry.defaultEffort !== "string" || !VALID_EFFORTS.includes(entry.defaultEffort)) {
        throw new Error(`Invalid models catalog: ${client}/${role} requires defaultEffort standard, high or xhigh`);
      }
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

export function loadUserOverrides(): Record<string, string> {
  const file = readableUserFile("herdr-jev-models.json");
  if (existsSync(file)) {
    try {
      return JSON.parse(readFileSync(file, "utf-8"));
    } catch {
      return {};
    }
  }
  return {};
}

function writeAtomicJson(target: string, data: unknown): void {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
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

export function loadQuotaRecords(): QuotaEntry[] {
  const file = readableUserFile("herdr-jev-quotas.json");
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

export function isModelExhausted(client: string, model: string): boolean {
  const activeQuotas = loadQuotaRecords();
  return activeQuotas.some(
    (q) =>
      q.client.toLowerCase() === client.toLowerCase() &&
      (q.model === "*" || q.model.toLowerCase() === model.toLowerCase()),
  );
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
    (q) => !(q.client.toLowerCase() === client.toLowerCase() && (q.model === "*" || q.model.toLowerCase() === model.toLowerCase())),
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

import { resolveBaseClientKind } from "./aliases.js";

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
): ActiveModelResolution {
  const base = resolveBaseClientKind(client);
  const catalog = loadBaseCatalog();
  const entry =
    (catalog.clients as Record<string, Record<RoleKind, ModelCatalogEntry>>)[client]?.[role] ??
    catalog.clients[base]?.[role] ??
    (base === "kiro" ? undefined : catalog.clients.claude[role]);
  if (!entry) throw new Error(`No configured model for ${client}/${role}; use an explicit verified peer model`);

  // 1. Check environment variable override: HERDR_JEV_<CLIENT>_<ROLE>, then HERDR_JEV_<BASE>_<ROLE>
  const clientKey = client.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const baseKey = base.toUpperCase();
  const envVar = process.env[`HERDR_JEV_${clientKey}_${role.toUpperCase()}`]
    ? `HERDR_JEV_${clientKey}_${role.toUpperCase()}`
    : `HERDR_JEV_${baseKey}_${role.toUpperCase()}`;

  // 2. Check user config overrides (~/.config/herdr/herdr-jev-models.json)
  const userOverrides = loadUserOverrides();
  const overrideKey = userOverrides[`${client}.${role}`]
    ? `${client}.${role}`
    : `${base}.${role}`;
  let primaryModel = (process.env[envVar] && process.env[envVar]!.trim().length > 0)
    ? process.env[envVar]!.trim()
    : (userOverrides[overrideKey] ?? entry.model);

  // Build candidate chain: primary model first, then fallbackChain
  const candidateChain = Array.from(new Set([primaryModel, ...(entry.fallbackChain ?? [primaryModel])]));

  // 3. Find first candidate in chain that has active quota
  for (const candidate of candidateChain) {
    if (!isModelExhausted(client, candidate) && !isModelExhausted(base, candidate)) {
      const isFallback = candidate !== primaryModel;
      return {
        model: candidate,
        entry: { ...entry, model: candidate },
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
    entry: { ...entry, model: lastResort },
    usedFallback: true,
    originalRequested: primaryModel,
    allExhausted: true,
  };
}

export function isClientExhausted(client: ClientKind, role: RoleKind): boolean {
  if (resolveBaseClientKind(client) === "codex" && hasExhaustedUsageQuota("codex")) return true;
  if (resolveBaseClientKind(client) === "kiro" && !loadBaseCatalog().clients.kiro?.[role]) return true;
  return resolveActiveModel(client, role).allExhausted;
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
    mkdirSync(dir, { recursive: true });
  }

  const base = resolveBaseClientKind(input.client);
  const catalog = loadBaseCatalog();
  const currentEntry =
    (catalog.clients as Record<string, Record<RoleKind, ModelCatalogEntry>>)[input.client]?.[input.role] ??
    catalog.clients[base]?.[input.role] ??
    catalog.clients.claude[input.role];
  const userOverrides = loadUserOverrides();
  const overrideKey = `${input.client}.${input.role}`;

  let currentPrimary = userOverrides[overrideKey] ?? currentEntry.model;
  let chain = currentEntry.fallbackChain ? [...currentEntry.fallbackChain] : [currentPrimary];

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
  }

  return {
    updated: true,
    role: input.role,
    isPrimary: input.replacePrimary,
    chain,
  };
}
