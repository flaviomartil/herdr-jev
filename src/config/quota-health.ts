import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { listAccounts } from "./accounts.js";
import { resolveBaseClientKind } from "./aliases.js";
import { loadQuotaRecords, resolveActiveModel } from "./catalog.js";
import {
  getPinFor,
  loadRoutingConfig,
  resolveModelAlias,
  type RoutingConfig,
} from "./pins.js";
import { scanInstalledHarnesses } from "../discovery/harness-detector.js";
import { accountCli, Health } from "../failover/health.js";
import { readUsageQuota } from "../harness/quota.js";
import { isTestGuardActive, resolveStateDir } from "../herdr/state-dir.js";
import {
  normalizeRoleToTier,
  type CanonicalTier,
  type ClientKind,
  type ReasoningEffort,
  type RoleKind,
} from "../types/index.js";

export type QuotaHealthStatus = "healthy" | "tight" | "exhausted";

export interface QuotaHealthSignal {
  status: QuotaHealthStatus;
  reason?: string;
  percentUsed?: number;
  resetAt?: number;
  source?: string;
}

export interface QuotaHealthOptions {
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  stateDir?: string;
  now?: () => number;
  health?: Health;
  codexUsagePath?: string;
  claudeUsagePath?: string;
  tightThresholdPercent?: number;
  installedClients?: readonly ClientKind[];
  account?: string;
}

export interface ResolvedTierTarget {
  sourceClient: ClientKind;
  client: ClientKind;
  tier: CanonicalTier;
  role: RoleKind;
  model: string;
  cliModel?: string;
  effort: ReasoningEffort;
  delegated: boolean;
  pinned: boolean;
  pinKey?: string;
  health: QuotaHealthStatus;
  fallbackReason?: string;
  allExhausted?: boolean;
  account?: string;
  exhausted?: ExhaustedEntry[];
  earliestReset?: number;
}

export interface ExhaustedEntry {
  client: ClientKind;
  account?: string;
  reason: string;
  resetAt?: number;
}

export function earliestResetOf(entries: readonly ExhaustedEntry[]): number | undefined {
  const resets = entries.map((entry) => entry.resetAt).filter((at): at is number => typeof at === "number");
  return resets.length > 0 ? Math.min(...resets) : undefined;
}

export function describeExhausted(entries: readonly ExhaustedEntry[]): string {
  const earliest = earliestResetOf(entries);
  const list = entries.map((entry) => `${accountCli(entry.client, entry.account)} (${entry.reason})`).join(", ");
  return `${list}${earliest !== undefined ? `; earliest reset ${new Date(earliest).toISOString()}` : ""}`;
}

const DEFAULT_TIGHT_THRESHOLD = 90;
const CLAUDE_USAGE_FRESH_MS = 15 * 60_000;
const CODEX_USAGE_FRESH_MS = 120_000;
const USAGE_MAX_BYTES = 1024 * 1024;
const PEER_ORDER: readonly ClientKind[] = ["claude", "codex", "antigravity", "kimi", "opencode"];

function healthCliAliases(client: ClientKind): string[] {
  const norm = client.trim().toLowerCase();
  const base = resolveBaseClientKind(norm);
  const set = new Set<string>([norm, base]);
  if (base === "antigravity") set.add("agy");
  return [...set];
}

function getHealthInstance(opts?: QuotaHealthOptions): Health | null {
  if (opts?.health) return opts.health;
  const env = opts?.env ?? process.env;
  if (opts?.stateDir) {
    return new Health({ env: { ...env, HERDR_JEV_HEALTH_DIR: opts.stateDir }, now: opts.now });
  }
  if (isTestGuardActive(env) && !env.HERDR_JEV_HEALTH_DIR && !env.XDG_STATE_HOME) {
    return null;
  }
  return new Health({ env, now: opts?.now });
}

export function isHealthLocked(client: ClientKind, model: string, opts?: QuotaHealthOptions): boolean {
  const health = getHealthInstance(opts);
  if (!health) return false;
  const now = (opts?.now ?? Date.now)();
  try {
    for (const cli of healthCliAliases(client)) {
      if (health.lockoutFor(cli, model, opts?.account)) return true;
      if (health.breakerUntil(cli, opts?.account) > now) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * The freshness window only guards readings that could have improved since they were taken.
 * An exhausted reading with a known reset time stays exhausted until that time, however old it
 * is: the provider will keep refusing until then. Without a reset time, staleness wins.
 */
function unlessStale(stale: boolean, now: number, exhausted: QuotaHealthSignal): QuotaHealthSignal {
  if (!stale) return exhausted;
  if (exhausted.resetAt !== undefined && exhausted.resetAt > now) return exhausted;
  return { status: "healthy" };
}

export function readClaudeUsageQuota(opts?: QuotaHealthOptions): QuotaHealthSignal {
  const env = opts?.env ?? process.env;
  const now = (opts?.now ?? Date.now)();
  const threshold = opts?.tightThresholdPercent ?? DEFAULT_TIGHT_THRESHOLD;

  const usageFile = `usage-${accountCli("claude", opts?.account)}.json`;
  let path = usageFile === "usage-claude.json" ? opts?.claudeUsagePath : undefined;
  if (!path) {
    if (opts?.stateDir) {
      path = join(opts.stateDir, usageFile);
    } else if (isTestGuardActive(env) && !env.HERDR_JEV_STATE_DIR && !env.XDG_STATE_HOME) {
      return { status: "healthy" };
    } else {
      try {
        path = join(resolveStateDir(env), usageFile);
      } catch {
        return { status: "healthy" };
      }
    }
  }

  if (!existsSync(path)) return { status: "healthy" };
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > USAGE_MAX_BYTES) return { status: "healthy" };
    const data = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    const observedAt =
      parseTimestampMs(data.updatedAt) ??
      parseTimestampMs(data.observedAt) ??
      parseTimestampMs(data.timestamp) ??
      info.mtimeMs;
    const stale = now - observedAt > CLAUDE_USAGE_FRESH_MS;

    const rawLimits = Array.isArray(data.limits)
      ? data.limits
      : Array.isArray(data.rateLimits)
        ? data.rateLimits
        : [];

    let maxUsed = -1;
    let worstKind = "";
    let worstReset: number | undefined;

    for (const item of rawLimits) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const resetAt = parseTimestampMs(rec.resetsAt ?? rec.resets_at ?? rec.resetAt) ?? undefined;
      if (resetAt !== undefined && resetAt <= now) continue;
      const percentUsed =
        typeof rec.percentUsed === "number"
          ? rec.percentUsed
          : typeof rec.utilization === "number"
            ? rec.utilization
            : typeof rec.remainingPercent === "number"
              ? 100 - rec.remainingPercent
              : typeof rec.remaining_percent === "number"
                ? 100 - rec.remaining_percent
                : null;
      if (percentUsed !== null && Number.isFinite(percentUsed) && percentUsed > maxUsed) {
        maxUsed = percentUsed;
        worstKind = typeof rec.kind === "string" ? rec.kind : typeof rec.window === "string" ? rec.window : "quota";
        worstReset = resetAt;
      }
    }

    if (maxUsed >= 100) {
      return unlessStale(stale, now, {
        status: "exhausted",
        percentUsed: maxUsed,
        ...(worstReset ? { resetAt: worstReset } : {}),
        reason: `claude ${worstKind} ${Math.round(maxUsed)}%`,
        source: usageFile,
      });
    }
    if (stale) return { status: "healthy" };
    if (maxUsed >= threshold) {
      return {
        status: "tight",
        percentUsed: maxUsed,
        ...(worstReset ? { resetAt: worstReset } : {}),
        reason: `claude ${worstKind} ${Math.round(maxUsed)}%`,
        source: usageFile,
      };
    }
    return { status: "healthy", ...(maxUsed >= 0 ? { percentUsed: maxUsed } : {}), source: usageFile };
  } catch {
    return { status: "healthy" };
  }
}

export function readCodexUsageHealth(opts?: QuotaHealthOptions): QuotaHealthSignal {
  const env = opts?.env ?? process.env;
  const now = (opts?.now ?? Date.now)();
  const threshold = opts?.tightThresholdPercent ?? DEFAULT_TIGHT_THRESHOLD;
  if (accountCli("codex", opts?.account) !== "codex") return { status: "healthy" };

  const path =
    opts?.codexUsagePath ??
    (isTestGuardActive(env)
      ? undefined
      : join(env.HOME?.trim() || homedir(), ".local/state/herdr/plugins/herdr-agent-usage/codex-app-server.json"));

  if (!path || !existsSync(path)) {
    if (!isTestGuardActive(env)) {
      const obs = readUsageQuota();
      const exhausted = obs.some(
        (v: any) => v?.provider === "codex" && v.scope === "account" && v.freshness === "fresh" && v.status === "exhausted",
      );
      if (exhausted) return { status: "exhausted", percentUsed: 100, reason: "codex usage exhausted", source: "codex-app-server.json" };
    }
    return { status: "healthy" };
  }

  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > USAGE_MAX_BYTES) return { status: "healthy" };
    const data = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    if (data.session_quota_only === true || !data.account_id) return { status: "healthy" };
    const fetchedMs = parseTimestampMs(data.fetched_at_unix) ?? info.mtimeMs;
    const stale = now - fetchedMs > CODEX_USAGE_FRESH_MS;
    const windows = Array.isArray(data.windows) ? data.windows : [];
    let maxUsed = -1;
    let worstReset: number | undefined;
    for (const win of windows) {
      if (!win || typeof win !== "object") continue;
      const rec = win as Record<string, unknown>;
      const resetsAt = parseTimestampMs(rec.resets_at) ?? undefined;
      if (resetsAt !== undefined && resetsAt <= now) continue;
      const remaining = typeof rec.remaining_percent === "number" ? rec.remaining_percent : null;
      if (remaining !== null && Number.isFinite(remaining)) {
        const used = Math.max(0, Math.min(100, 100 - remaining));
        if (used > maxUsed) {
          maxUsed = used;
          worstReset = resetsAt;
        }
      }
    }
    if (maxUsed >= 100) {
      return unlessStale(stale, now, {
        status: "exhausted",
        percentUsed: 100,
        ...(worstReset ? { resetAt: worstReset } : {}),
        reason: "codex account quota exhausted",
        source: "codex-app-server.json",
      });
    }
    if (stale) return { status: "healthy" };
    if (maxUsed >= threshold) {
      return {
        status: "tight",
        percentUsed: maxUsed,
        ...(worstReset ? { resetAt: worstReset } : {}),
        reason: `codex account quota ${Math.round(maxUsed)}%`,
        source: "codex-app-server.json",
      };
    }
    return { status: "healthy", ...(maxUsed >= 0 ? { percentUsed: maxUsed } : {}), source: "codex-app-server.json" };
  } catch {
    return { status: "healthy" };
  }
}

function modelHealthSignal(client: ClientKind, model: string, opts?: QuotaHealthOptions): QuotaHealthSignal {
  const env = opts?.env ?? process.env;
  const base = resolveBaseClientKind(client);
  const account = opts?.account;

  // 1. Explicit env exhaustion override
  if (env[`HERDR_JEV_${base.toUpperCase()}_EXHAUSTED`] === "1") {
    return { status: "exhausted", reason: `${base} env exhausted`, source: "env" };
  }

  // 2. Manual quota circuit breakers (herdr-jev-quotas.json)
  try {
    const quotas = loadQuotaRecords(opts?.configDir);
    const matched = quotas.find(
      (q) =>
        (q.client.toLowerCase() === accountCli(client, account).toLowerCase() || q.client.toLowerCase() === accountCli(base, account)) &&
        (q.model === "*" || q.model.toLowerCase() === model.toLowerCase()),
    );
    if (matched) {
      return {
        status: "exhausted",
        resetAt: Date.parse(matched.expiresAt) || undefined,
        reason: `${client}/${model} quota circuit breaker`,
        source: "herdr-jev-quotas.json",
      };
    }
  } catch {
    // ignore if config dir unavailable in test guard
  }

  // 3. Runtime health.json lockouts & circuit breakers
  const health = getHealthInstance(opts);
  if (health) {
    const now = (opts?.now ?? Date.now)();
    for (const cli of healthCliAliases(client)) {
      const lock = health.lockoutFor(cli, model, account);
      if (lock) {
        return {
          status: "exhausted",
          resetAt: lock.until,
          reason: `${accountCli(cli, account)}/${model} locked (${lock.reason})`,
          source: "health.json",
        };
      }
      const breaker = health.breakerUntil(cli, account);
      if (breaker > now) {
        return {
          status: "exhausted",
          resetAt: breaker,
          reason: `${accountCli(cli, account)} circuit breaker open`,
          source: "health.json",
        };
      }
    }
  }

  // 4. Live usage observations
  if (base === "codex") return readCodexUsageHealth(opts);
  if (base === "claude") return readClaudeUsageQuota(opts);

  return { status: "healthy" };
}

function roleForTier(tier: CanonicalTier): RoleKind {
  return tier;
}

export function clientTierHealthDetail(
  client: ClientKind,
  tierOrRole: RoleKind | CanonicalTier,
  opts?: QuotaHealthOptions,
): QuotaHealthSignal {
  const base = resolveBaseClientKind(client);
  const env = opts?.env ?? process.env;
  const role: RoleKind = (["advisor", "implementer", "reviewer", "researcher", "reader", "bulk"].includes(tierOrRole)
    ? tierOrRole
    : normalizeRoleToTier(tierOrRole)) as RoleKind;

  if (base === "kiro") return { status: "exhausted", reason: "kiro unconfigured" };

  // Check client-wide live usage / env first
  if (env[`HERDR_JEV_${base.toUpperCase()}_EXHAUSTED`] === "1") {
    return { status: "exhausted", reason: `${base} env exhausted`, source: "env" };
  }
  if (base === "codex") {
    const codexSig = readCodexUsageHealth(opts);
    if (codexSig.status === "exhausted") return codexSig;
  }
  if (base === "claude") {
    const claudeSig = readClaudeUsageQuota(opts);
    if (claudeSig.status === "exhausted") return claudeSig;
  }

  // Check catalog candidate chain for this tier
  try {
    const resolved = resolveActiveModel(client, role, opts?.configDir, opts?.account);
    const candidates = Array.from(new Set([resolved.model, ...resolved.entry.fallbackChain]));
    if (resolved.allExhausted) {
      const resets = candidates
        .map((candidate) => modelHealthSignal(client, candidate, opts).resetAt)
        .filter((at): at is number => typeof at === "number");
      return {
        status: "exhausted",
        reason: `all models exhausted for ${client}/${role}`,
        source: "catalog",
        ...(resets.length > 0 ? { resetAt: Math.min(...resets) } : {}),
      };
    }
    let tightSignal: QuotaHealthSignal | null = null;
    for (const candidate of candidates) {
      const sig = modelHealthSignal(client, candidate, opts);
      if (sig.status === "healthy") return sig;
      if (sig.status === "tight" && !tightSignal) tightSignal = sig;
    }
    if (tightSignal) return tightSignal;
    return { status: "exhausted", reason: `all candidates locked/exhausted for ${client}/${role}` };
  } catch (err) {
    return { status: "exhausted", reason: err instanceof Error ? err.message : "catalog_error" };
  }
}

export function clientTierHealth(
  client: ClientKind,
  tierOrRole: RoleKind | CanonicalTier,
  opts?: QuotaHealthOptions,
): QuotaHealthStatus {
  return clientTierHealthDetail(client, tierOrRole, opts).status;
}

function compatibleEffort(client: ClientKind, effort: ReasoningEffort): ReasoningEffort {
  const base = resolveBaseClientKind(client);
  if (base === "kimi") return "standard";
  if (base === "antigravity" && effort === "max") return "xhigh";
  return effort;
}

function otherAccounts(client: ClientKind, routing: RoutingConfig, current?: string): Array<string | undefined> {
  const active = current && current !== "default" ? current : "default";
  return listAccounts(resolveBaseClientKind(client), { config: routing })
    .filter((name) => name !== active)
    .map((name) => (name === "default" ? undefined : name));
}

function exhaustedEntry(client: ClientKind, account: string | undefined, signal: QuotaHealthSignal): ExhaustedEntry {
  return {
    client,
    ...(account ? { account } : {}),
    reason: signal.reason ?? "quota",
    ...(signal.resetAt !== undefined ? { resetAt: signal.resetAt } : {}),
  };
}

export const INSTALLED_CLIENTS_CACHE_TTL_MS = 5 * 60_000;

let installedClientsScanner: (() => readonly ClientKind[]) | null = null;
let installedClientsNow: () => number = Date.now;
let installedClientsCache: { value: readonly ClientKind[] | undefined; at: number } | undefined;

export function setInstalledClientsScanner(
  scanner: (() => readonly ClientKind[]) | null,
  now: () => number = Date.now,
): void {
  installedClientsScanner = scanner;
  installedClientsNow = now;
  installedClientsCache = undefined;
}

function scanInstalledClients(): readonly ClientKind[] | undefined {
  try {
    const found = installedClientsScanner
      ? installedClientsScanner()
      : scanInstalledHarnesses().filter((harness) => harness.installed).map((harness) => harness.client);
    return found.length ? found : undefined;
  } catch {
    return undefined;
  }
}

export function defaultInstalledClients(env: NodeJS.ProcessEnv = process.env): readonly ClientKind[] | undefined {
  if (!installedClientsScanner && isTestGuardActive(env)) return undefined;
  const now = installedClientsNow();
  if (!installedClientsCache || now - installedClientsCache.at >= INSTALLED_CLIENTS_CACHE_TTL_MS) {
    installedClientsCache = { value: scanInstalledClients(), at: now };
  }
  return installedClientsCache.value;
}

function pickCandidatePeers(
  source: ClientKind,
  opts?: QuotaHealthOptions & {
    crossHarnessMode?: "auto" | "mapped" | "disabled";
    allowedPeers?: readonly ClientKind[];
  },
): ClientKind[] {
  const env = opts?.env ?? process.env;
  if (opts?.crossHarnessMode === "disabled") return [];
  const excluded = new Set(
    (env.HERDR_JEV_EXCLUDE_CLIENTS ?? "")
      .toLowerCase()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const opencodeEnabled = env.HERDR_JEV_ENABLE_OPENCODE === "1";
  const baseSource = resolveBaseClientKind(source);

  const installed = opts?.installedClients ?? defaultInstalledClients(env);

  const pool: ClientKind[] = opts?.allowedPeers?.length
    ? [...opts.allowedPeers]
    : installed?.length
      ? [...installed]
      : [...PEER_ORDER];

  const installedSet = installed ? new Set(installed.map((c) => resolveBaseClientKind(c))) : null;

  return Array.from(new Set(pool)).filter((peer) => {
    const basePeer = resolveBaseClientKind(peer);
    if (peer === source || basePeer === baseSource) return false;
    if (excluded.has(peer.toLowerCase()) || excluded.has(basePeer)) return false;
    if (basePeer === "kiro" || basePeer === "cursor") return false;
    if (basePeer === "opencode" && !opencodeEnabled && !opts?.allowedPeers?.includes(peer)) return false;
    if (installedSet && !installedSet.has(basePeer)) return false;
    return true;
  });
}

export function resolveTierTarget(
  source: ClientKind,
  tierOrRole: RoleKind | CanonicalTier,
  opts: QuotaHealthOptions & {
    explicitTarget?: ClientKind;
    effort?: ReasoningEffort;
    crossHarnessMode?: "auto" | "mapped" | "disabled";
    allowedPeers?: readonly ClientKind[];
    routingConfig?: RoutingConfig;
    allowTightFallback?: boolean;
  } = {},
): ResolvedTierTarget {
  const tier = normalizeRoleToTier(tierOrRole);
  const role: RoleKind = (["advisor", "implementer", "reviewer", "researcher", "reader", "bulk"].includes(tierOrRole)
    ? tierOrRole
    : roleForTier(tier)) as RoleKind;
  const routing = opts.routingConfig ?? loadRoutingConfig(opts.configDir);
  const effectiveCrossMode = opts.crossHarnessMode ?? routing.crossHarness?.mode ?? "auto";
  const effectivePeers = opts.allowedPeers ?? routing.crossHarness?.peers;
  const allowTightFallback = opts.allowTightFallback ?? (tier === "bulk" || tier === "implementer");

  // 1. Check explicit persistent user pin (e.g., claude.implementer -> codex/gpt-6-luna xhigh)
  const pinHit = !opts.explicitTarget ? getPinFor(source, role, opts.configDir, routing) : null;
  if (pinHit) {
    const { key: pinKey, pin } = pinHit;
    const pinnedModel = resolveModelAlias(pin.client, pin.model, opts.configDir);
    const sig = modelHealthSignal(pin.client, pinnedModel, opts);
    const baseResolved = resolveActiveModel(pin.client, role, opts.configDir);
    const pinEffort = compatibleEffort(pin.client, opts.effort ?? pin.effort ?? baseResolved.entry.defaultEffort);

    if (sig.status !== "exhausted" || pin.fallback === "strict") {
      return {
        sourceClient: source,
        client: pin.client,
        tier,
        role,
        model: pinnedModel,
        effort: pinEffort,
        delegated: resolveBaseClientKind(pin.client) !== resolveBaseClientKind(source),
        pinned: true,
        pinKey,
        health: sig.status,
        ...(sig.status === "exhausted" ? { allExhausted: true, fallbackReason: `strict_pin_exhausted: ${sig.reason ?? "quota"}` } : {}),
      };
    }

    // Pin exhausted & fallback === "auto": try same-client fallback chain first, then healthy cross-harness peers
    for (const candidate of baseResolved.entry.fallbackChain) {
      const resolvedCand = resolveModelAlias(pin.client, candidate, opts.configDir);
      if (resolvedCand === pinnedModel) continue;
      const candSig = modelHealthSignal(pin.client, resolvedCand, opts);
      if (candSig.status === "healthy") {
        return {
          sourceClient: source,
          client: pin.client,
          tier,
          role,
          model: resolvedCand,
          effort: pinEffort,
          delegated: resolveBaseClientKind(pin.client) !== resolveBaseClientKind(source),
          pinned: true,
          pinKey,
          health: "healthy",
          fallbackReason: `pin_model_exhausted(${pin.client}/${pinnedModel}): ${sig.reason ?? "quota"} -> ${pin.client}/${resolvedCand}`,
        };
      }
    }

    const peerCandidates = pickCandidatePeers(pin.client, {
      ...opts,
      crossHarnessMode: effectiveCrossMode === "disabled" ? "auto" : effectiveCrossMode,
      allowedPeers: effectivePeers,
    });
    const seenPin: ExhaustedEntry[] = [exhaustedEntry(pin.client, opts.account, sig)];
    for (const peer of [source, ...peerCandidates]) {
      if (resolveBaseClientKind(peer) === resolveBaseClientKind(pin.client)) continue;
      const peerHealth = clientTierHealthDetail(peer, role, { ...opts, account: undefined });
      if (peerHealth.status === "exhausted") seenPin.push(exhaustedEntry(peer, undefined, peerHealth));
      if (peerHealth.status === "healthy") {
        const peerActive = resolveActiveModel(peer, role, opts.configDir);
        return {
          sourceClient: source,
          client: peer,
          tier,
          role,
          model: peerActive.model,
          effort: compatibleEffort(peer, opts.effort ?? peerActive.entry.defaultEffort),
          delegated: resolveBaseClientKind(peer) !== resolveBaseClientKind(source),
          pinned: false,
          pinKey,
          health: "healthy",
          fallbackReason: `pin_exhausted(${pin.client}/${pinnedModel}): ${sig.reason ?? "quota"} -> ${peer}/${peerActive.model}`,
        };
      }
    }

    for (const account of otherAccounts(pin.client, routing, opts.account)) {
      const accountSig = modelHealthSignal(pin.client, pinnedModel, { ...opts, account });
      if (accountSig.status === "healthy") {
        return {
          sourceClient: source,
          client: pin.client,
          ...(account ? { account } : {}),
          tier,
          role,
          model: pinnedModel,
          effort: pinEffort,
          delegated: resolveBaseClientKind(pin.client) !== resolveBaseClientKind(source),
          pinned: true,
          pinKey,
          health: "healthy",
          fallbackReason: `pin_exhausted(${pin.client}/${pinnedModel}): ${sig.reason ?? "quota"} -> ${accountCli(pin.client, account)}/${pinnedModel} (same CLI on account ${account ?? "default"})`,
        };
      }
      seenPin.push(exhaustedEntry(pin.client, account, accountSig));
    }

    const pinReset = earliestResetOf(seenPin);
    return {
      sourceClient: source,
      client: pin.client,
      ...(opts.account ? { account: opts.account } : {}),
      tier,
      role,
      model: pinnedModel,
      effort: pinEffort,
      delegated: resolveBaseClientKind(pin.client) !== resolveBaseClientKind(source),
      pinned: true,
      pinKey,
      health: "exhausted",
      allExhausted: true,
      exhausted: seenPin,
      ...(pinReset !== undefined ? { earliestReset: pinReset } : {}),
      fallbackReason: `pin_and_peers_exhausted(${pin.client}/${pinnedModel}); exhausted: ${describeExhausted(seenPin)}`,
    };
  }

  // 2. No pin: evaluate primary client (explicit target or source harness)
  const primaryClient = opts.explicitTarget ?? source;
  const primaryActive = resolveActiveModel(primaryClient, role, opts.configDir, opts.account);
  const primaryHealth = clientTierHealthDetail(primaryClient, role, opts);
  const primaryEffort = compatibleEffort(primaryClient, opts.effort ?? primaryActive.entry.defaultEffort);

  const hasFallbackTargets = effectiveCrossMode !== "disabled" || otherAccounts(primaryClient, routing, opts.account).length > 0;
  const shouldTryFallback =
    hasFallbackTargets &&
    (primaryHealth.status === "exhausted" ||
      (primaryHealth.status === "tight" && allowTightFallback));

  if (!shouldTryFallback) {
    return {
      sourceClient: source,
      client: primaryClient,
      tier,
      role,
      model: primaryActive.model,
      effort: primaryEffort,
      delegated: resolveBaseClientKind(primaryClient) !== resolveBaseClientKind(source),
      pinned: false,
      health: primaryHealth.status,
      ...(opts.account ? { account: opts.account } : {}),
      ...(primaryActive.usedFallback ? { fallbackReason: `same_client_fallback: ${primaryActive.originalRequested} -> ${primaryActive.model}` } : {}),
      ...(primaryHealth.status === "exhausted" ? { allExhausted: true } : {}),
    };
  }

  // 3. Cross-harness equivalent-tier failover to a healthy peer
  const peers = effectiveCrossMode === "disabled"
    ? []
    : pickCandidatePeers(primaryClient, {
        ...opts,
        crossHarnessMode: effectiveCrossMode,
        allowedPeers: effectivePeers,
      });

  const seen: ExhaustedEntry[] = primaryHealth.status === "exhausted" ? [exhaustedEntry(primaryClient, opts.account, primaryHealth)] : [];
  for (const peer of peers) {
    const peerHealth = clientTierHealthDetail(peer, role, { ...opts, account: undefined });
    if (peerHealth.status === "healthy") {
      const peerActive = resolveActiveModel(peer, role, opts.configDir);
      return {
        sourceClient: source,
        client: peer,
        tier,
        role,
        model: peerActive.model,
        effort: compatibleEffort(peer, opts.effort ?? peerActive.entry.defaultEffort),
        delegated: resolveBaseClientKind(peer) !== resolveBaseClientKind(source),
        pinned: false,
        health: "healthy",
        fallbackReason: `${primaryClient}_${primaryHealth.status}(${primaryHealth.reason ?? "quota"}) -> ${peer}/${peerActive.model}`,
      };
    }
    if (peerHealth.status === "exhausted") seen.push(exhaustedEntry(peer, undefined, peerHealth));
  }

  for (const account of otherAccounts(primaryClient, routing, opts.account)) {
    const accountHealth = clientTierHealthDetail(primaryClient, role, { ...opts, account });
    if (accountHealth.status === "healthy") {
      const accountActive = resolveActiveModel(primaryClient, role, opts.configDir, account);
      return {
        sourceClient: source,
        client: primaryClient,
        ...(account ? { account } : {}),
        tier,
        role,
        model: accountActive.model,
        effort: compatibleEffort(primaryClient, opts.effort ?? accountActive.entry.defaultEffort),
        delegated: resolveBaseClientKind(primaryClient) !== resolveBaseClientKind(source),
        pinned: false,
        health: "healthy",
        fallbackReason: `${primaryClient}_${primaryHealth.status}(${primaryHealth.reason ?? "quota"}) -> ${accountCli(primaryClient, account)}/${accountActive.model} (no other CLI available, same CLI on account ${account ?? "default"})`,
      };
    }
    if (accountHealth.status === "exhausted") seen.push(exhaustedEntry(primaryClient, account, accountHealth));
  }

  // 4. All peers also tight/exhausted: keep primaryClient safely
  const earliestReset = earliestResetOf(seen);
  return {
    sourceClient: source,
    client: primaryClient,
    ...(opts.account ? { account: opts.account } : {}),
    tier,
    role,
    model: primaryActive.model,
    effort: primaryEffort,
    delegated: resolveBaseClientKind(primaryClient) !== resolveBaseClientKind(source),
    pinned: false,
    health: primaryHealth.status,
    ...(primaryHealth.status === "exhausted" ? { allExhausted: true, exhausted: seen, ...(earliestReset !== undefined ? { earliestReset } : {}) } : {}),
    fallbackReason: `no_healthy_peer_available(${primaryClient}_${primaryHealth.status})${primaryHealth.status === "exhausted" ? `; exhausted: ${describeExhausted(seen)}` : ""}`,
  };
}
