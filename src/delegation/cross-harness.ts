import type { BaseClientKind, ClientKind, RoleKind, TriageDecision } from "../types/index.js";
import { isClientExhausted } from "../config/catalog.js";
import { BASE_CLIENTS, resolveBaseClientKind, loadClientAliases, areAliasesEnabled } from "../config/aliases.js";
import { getPinFor, loadRoutingConfig } from "../config/pins.js";
import { listAccounts } from "../config/accounts.js";
import {
  clientTierHealth,
  clientTierHealthDetail,
  defaultInstalledClients,
  describeExhausted,
  earliestResetOf,
  type ExhaustedEntry,
} from "../config/quota-health.js";
import { accountCli } from "../failover/health.js";

export type CrossHarnessMode = "disabled" | "auto" | "mapped";

export interface CrossHarnessConfig {
  mode: CrossHarnessMode;
  allowedPeers: Record<string, ClientKind[]>;
  rawEnv?: string;
}

const ALL_CLIENTS: ClientKind[] = [...BASE_CLIENTS];

export function configuredPeers(source: ClientKind, config: CrossHarnessConfig): ClientKind[] {
  if (Object.hasOwn(config.allowedPeers, source)) return config.allowedPeers[source];
  const aliases = loadClientAliases();
  if (!Object.hasOwn(aliases, source)) return [];
  const base = aliases[source];
  return (config.allowedPeers[base] ?? []).filter(peer => peer !== base);
}

/**
 * Creates a default peer dictionary with self-only delegation.
 */
function createSelfOnlyPeers(extraClients: string[] = []): Record<string, ClientKind[]> {
  const map: Record<string, ClientKind[]> = {};
  for (const c of BASE_CLIENTS) {
    map[c] = [c];
  }
  for (const c of extraClients) {
    map[c] = [c];
  }
  return map;
}

/**
 * Creates an all-inclusive peer dictionary where any client can delegate to any client.
 */
function createAllInclusivePeers(extraClients: string[] = []): Record<string, ClientKind[]> {
  const all: ClientKind[] = Array.from(new Set([...BASE_CLIENTS, ...extraClients]));
  const map: Record<string, ClientKind[]> = {};
  for (const c of all) {
    map[c] = [...all];
  }
  return map;
}

/**
 * Parses HERDR_JEV_CROSS_HARNESS env var or explicit CLI option.
 * Supported modes:
 * (1) Disabled: "0", "false", "off", "none", "disabled" (strict self-delegation)
 * (2) Auto / Jev decides: "1", "true", "on", "auto", "" (when active without explicit map)
 * (3) Mapped pairs: "claude:codex,antigravity;codex:claude"
 * (4) Mapped JSON map: '{"claude":["codex","antigravity"]}'
 * (5) Mapped JSON array: '["codex","antigravity"]'
 * (6) Allowed array / list: "codex,antigravity"
 */
export function parseCrossHarnessConfig(
  envValue?: string,
  options?: { configDir?: string; healthyClients?: readonly ClientKind[] },
): CrossHarnessConfig {
  const hasExplicitArg = envValue !== undefined;
  const rawFromEnv = process.env.HERDR_JEV_CROSS_HARNESS;
  const hasEnvVar = rawFromEnv !== undefined;
  const val = (hasExplicitArg ? envValue : (rawFromEnv ?? "")).trim();

  // Explicit empty string argument preserves strict disabled semantics
  if (val === "") {
    if (!hasExplicitArg && !hasEnvVar) {
      try {
        const routing = loadRoutingConfig(options?.configDir);
        if (routing.crossHarness) {
          if (routing.crossHarness.mode === "disabled") {
            return { mode: "disabled", allowedPeers: createSelfOnlyPeers(), rawEnv: "disabled" };
          }
          if (routing.crossHarness.mode === "auto") {
            return { mode: "auto", allowedPeers: createAllInclusivePeers(), rawEnv: "auto" };
          }
          if (routing.crossHarness.mode === "mapped" && routing.crossHarness.peers?.length) {
            const peers = routing.crossHarness.peers;
            const allowedPeers = createSelfOnlyPeers(peers);
            const all = Array.from(new Set([...BASE_CLIENTS, ...peers]));
            for (const c of all) {
              allowedPeers[c] = Array.from(new Set([c, ...peers]));
            }
            return { mode: "mapped", allowedPeers };
          }
        }
        if (Object.keys(routing.pins).length > 0) {
          return { mode: "auto", allowedPeers: createAllInclusivePeers(), rawEnv: "auto" };
        }
      } catch {
        // Ignore if config dir unavailable under test guard
      }
      if (options?.healthyClients && options.healthyClients.length >= 2) {
        return { mode: "auto", allowedPeers: createAllInclusivePeers(), rawEnv: "auto" };
      }
    }
    return {
      mode: "disabled",
      allowedPeers: createSelfOnlyPeers(),
    };
  }

  const lower = val.toLowerCase();
  if (["0", "false", "off", "none", "disabled"].includes(lower)) {
    return {
      mode: "disabled",
      allowedPeers: createSelfOnlyPeers(),
      rawEnv: val,
    };
  }

  if (["1", "true", "on", "auto"].includes(lower)) {
    return {
      mode: "auto",
      allowedPeers: createAllInclusivePeers(),
      rawEnv: val,
    };
  }

  const sanitizeClient = (c: string): ClientKind | undefined => {
    const norm = c.trim().toLowerCase();
    if (!norm) return undefined;
    if (areAliasesEnabled()) return norm as ClientKind;
    return BASE_CLIENTS.includes(norm as BaseClientKind) ? (norm as ClientKind) : undefined;
  };

  // Try JSON map parsing: '{"claude":["codex","antigravity"]}'
  if (val.startsWith("{")) {
    try {
      const parsed = JSON.parse(val) as Record<string, string[]>;
      const allowedPeers = createSelfOnlyPeers();
      for (const [k, v] of Object.entries(parsed)) {
        const clientKey = sanitizeClient(k);
        if (clientKey && Array.isArray(v)) {
          const targets = v.map((item) => sanitizeClient(String(item))).filter(Boolean) as ClientKind[];
          allowedPeers[clientKey] = Array.from(new Set([clientKey, ...targets]));
        }
      }
      return { mode: "mapped", allowedPeers, rawEnv: val };
    } catch {
      // fallback to pair parser
    }
  }

  // Try JSON array parsing: '["codex","antigravity"]'
  if (val.startsWith("[")) {
    try {
      const parsed = JSON.parse(val) as string[];
      if (Array.isArray(parsed)) {
        const peers = parsed.map(sanitizeClient).filter(Boolean) as ClientKind[];
        const allowedPeers = createSelfOnlyPeers(peers);
        const all = Array.from(new Set([...BASE_CLIENTS, ...peers]));
        for (const c of all) {
          allowedPeers[c] = Array.from(new Set([c, ...peers]));
        }
        return { mode: "mapped", allowedPeers, rawEnv: val };
      }
    } catch {
      // fallback to pair parser
    }
  }

  // Comma/semicolon pair parsing: "claude:codex,antigravity;codex:claude"
  if (val.includes(":")) {
    const segments = val.split(";");
    const allowedPeers = createSelfOnlyPeers();
    for (const seg of segments) {
      const parts = seg.split(":");
      if (parts.length === 2) {
        const src = sanitizeClient(parts[0]);
        if (src) {
          const targets = parts[1].split(",").map(sanitizeClient).filter(Boolean) as ClientKind[];
          allowedPeers[src] = Array.from(new Set([src, ...targets]));
        }
      }
    }
    return { mode: "mapped", allowedPeers, rawEnv: val };
  }

  // Simple comma list of peers: "codex,antigravity" or "claude,codex,antigravity"
  if (val.includes(",")) {
    const peers = val.split(",").map(sanitizeClient).filter(Boolean) as ClientKind[];

    const allowedPeers = createSelfOnlyPeers(peers);
    const all = Array.from(new Set([...BASE_CLIENTS, ...peers]));
    for (const c of all) {
      allowedPeers[c] = Array.from(new Set([c, ...peers]));
    }
    return { mode: "mapped", allowedPeers, rawEnv: val };
  }

  // Single valid client name: enables delegation to that client
  const singleClient = sanitizeClient(val);
  if (singleClient) {
    const allowedPeers = createSelfOnlyPeers([singleClient]);
    const all = Array.from(new Set([...BASE_CLIENTS, singleClient]));
    for (const c of all) {
      allowedPeers[c] = Array.from(new Set([c, singleClient]));
    }
    return { mode: "mapped", allowedPeers, rawEnv: val };
  }

  // Fallback to auto
  return {
    mode: "auto",
    allowedPeers: createAllInclusivePeers(),
    rawEnv: val,
  };
}

export function isCrossHarnessConfigured(explicit?: CrossHarnessConfig, configDir?: string): boolean {
  if (explicit !== undefined || process.env.HERDR_JEV_CROSS_HARNESS !== undefined) return true;
  try {
    const routing = loadRoutingConfig(configDir);
    return routing.crossHarness !== undefined || Object.keys(routing.pins).length > 0;
  } catch {
    return false;
  }
}

/**
 * Jev System One recommendation for the best client/harness for a given role.
 */
export function getJevRecommendedClientForRole(role: RoleKind, triage?: TriageDecision): ClientKind {
  const envKey = `HERDR_JEV_RECOMMENDED_${role.toUpperCase()}`;
  if (process.env[envKey] && process.env[envKey]!.trim()) {
    return process.env[envKey]!.trim();
  }

  if (triage?.effort === "xhigh") {
    if (role === "implementer" || role === "reviewer") return "codex";
  }

  switch (role) {
    case "advisor":
      return "claude";
    case "implementer":
      return "codex";
    case "reviewer":
      return "antigravity";
    case "researcher":
      return "antigravity";
    case "reader":
    case "bulk":
      return "claude";
  }
}

/**
 * Resolves the target client/harness for a delegation step according to policy and quota health.
 * If a target peer's quota is exhausted, cascades to the next allowed peer in the array,
 * or safely falls back to the source harness.
 */
export function resolveDelegatedClient(
  sourceClient: ClientKind,
  targetRole: RoleKind,
  options?: {
    explicitTarget?: ClientKind;
    config?: CrossHarnessConfig;
    triage?: TriageDecision;
    configDir?: string;
    installedClients?: readonly ClientKind[];
  },
): {
  client: ClientKind;
  delegated: boolean;
  reason: string;
  allExhausted?: boolean;
  account?: string;
  exhausted?: ExhaustedEntry[];
  earliestReset?: number;
} {
  const config = options?.config ?? parseCrossHarnessConfig(undefined, { configDir: options?.configDir });
  const installed = options?.installedClients ?? defaultInstalledClients();
  const installedBases = installed?.length ? new Set(installed.map((c) => resolveBaseClientKind(c))) : null;
  const baseSourceClient = resolveBaseClientKind(sourceClient);
  const isInstalled = (client: ClientKind): boolean => {
    const base = resolveBaseClientKind(client);
    return !installedBases || base === baseSourceClient || installedBases.has(base);
  };
  const exhaustion = (client: ClientKind, role: RoleKind, account?: string): ExhaustedEntry | undefined => {
    const detail = clientTierHealthDetail(client, role, { configDir: options?.configDir, account });
    if (detail.status !== "exhausted" && !isClientExhausted(client, role, account)) return undefined;
    return {
      client,
      ...(account ? { account } : {}),
      reason: detail.reason ?? "quota",
      ...(detail.resetAt !== undefined ? { resetAt: detail.resetAt } : {}),
    };
  };
  const isExhausted = (client: ClientKind, role: RoleKind): boolean => exhaustion(client, role) !== undefined;
  const healthyAccount = (clients: readonly ClientKind[], role: RoleKind, seen: ExhaustedEntry[]): { client: ClientKind; account: string } | undefined => {
    for (const client of clients) {
      if (!isInstalled(client)) continue;
      const declared = listAccounts(resolveBaseClientKind(client), { configDir: options?.configDir }).filter((name) => name !== "default");
      for (const account of declared) {
        const entry = exhaustion(client, role, account);
        if (!entry) return { client, account };
        seen.push(entry);
      }
    }
    return undefined;
  };
  const exhaustedFields = (seen: ExhaustedEntry[]) => {
    const earliestReset = earliestResetOf(seen);
    return { exhausted: seen, ...(earliestReset !== undefined ? { earliestReset } : {}) };
  };

  // Honor explicit persistent cross-harness pin unless explicitly disabled by caller config
  if (!options?.explicitTarget && config.mode !== "disabled") {
    try {
      const pinHit = getPinFor(sourceClient, targetRole, options?.configDir);
      if (pinHit) {
        const pinnedClient = pinHit.pin.client;
        const pinnedExhausted = isExhausted(pinnedClient, targetRole);
        if (!pinnedExhausted || pinHit.pin.fallback === "strict") {
          return {
            client: pinnedClient,
            delegated: resolveBaseClientKind(pinnedClient) !== resolveBaseClientKind(sourceClient),
            reason: `Pinned route ${pinHit.key}: ${sourceClient} -> ${pinnedClient}/${pinHit.pin.model}`,
            ...(pinnedExhausted ? { allExhausted: true } : {}),
          };
        }
      }
    } catch {
      // Ignore if test guard requires explicit configDir
    }
  }

  // Mode 1: Disabled (strictly self-delegation)
  if (config.mode === "disabled") {
    if (exhaustion(sourceClient, targetRole)) {
      const account = healthyAccount([sourceClient], targetRole, []);
      if (account) {
        return {
          client: account.client,
          account: account.account,
          delegated: false,
          reason: `Cross-harness disabled: ${sourceClient} quota exhausted, using ${account.client}@${account.account}`,
        };
      }
    }
    return {
      client: sourceClient,
      delegated: false,
      reason: `Cross-harness disabled: self-delegating within ${sourceClient}`,
    };
  }

  // If an explicit target is requested
  if (options?.explicitTarget) {
    const target = options.explicitTarget;
    if (target === sourceClient) {
      return {
        client: sourceClient,
        delegated: false,
        reason: `Explicit self-target: ${sourceClient}`,
      };
    }
    const allowed = configuredPeers(sourceClient, config);
    if (config.mode !== "auto" && !allowed.includes(target)) {
      return {
        client: sourceClient,
        delegated: false,
        reason: `Cross-harness restricted: ${target} is not in allowed peers for ${sourceClient} (falling back to ${sourceClient})`,
      };
    }

    // Check if target peer has active quota
    if (!isExhausted(target, targetRole)) {
      return {
        client: target,
        delegated: true,
        reason: `Cross-harness allowed: ${sourceClient} -> ${target}`,
      };
    }

    // Explicit target is quota exhausted: cascade to next available peer
    const seen: ExhaustedEntry[] = [];
    const targetEntry = exhaustion(target, targetRole);
    if (targetEntry) seen.push(targetEntry);
    const candidatePeers = (config.mode === "auto" ? ALL_CLIENTS : allowed)
      .filter((p) => p !== target && p !== sourceClient && isInstalled(p));

    for (const peer of candidatePeers) {
      const peerEntry = exhaustion(peer, targetRole);
      if (!peerEntry) {
        return {
          client: peer,
          delegated: true,
          reason: `Explicit target ${target} quota exhausted: cascading to peer ${peer}`,
        };
      }
      seen.push(peerEntry);
    }

    // All alternative peers exhausted: fallback to source harness
    const sourceEntry = exhaustion(sourceClient, targetRole);
    if (sourceEntry) {
      if (!seen.some((entry) => entry.client === sourceClient && !entry.account)) seen.push(sourceEntry);
      const account = healthyAccount([target, sourceClient], targetRole, seen);
      if (account) {
        return {
          client: account.client,
          account: account.account,
          delegated: resolveBaseClientKind(account.client) !== resolveBaseClientKind(sourceClient),
          reason: `Explicit target ${target} quota exhausted and no other CLI available: using ${account.client}@${account.account}`,
        };
      }
    }
    return {
      client: sourceClient,
      delegated: false,
      ...(sourceEntry ? { allExhausted: true, ...exhaustedFields(seen) } : {}),
      reason: `Explicit target ${target} quota exhausted and no ${candidatePeers.length === 0 ? "other installed peer" : "alternative peer"} available: falling back to source harness ${sourceClient}${sourceEntry ? ` (all harnesses quota exhausted: ${describeExhausted(seen)})` : ""}`,
    };
  }

  // Mode 2: Auto (Jev decides)
  if (config.mode === "auto") {
    const recommended = getJevRecommendedClientForRole(targetRole, options?.triage);
    const seen: ExhaustedEntry[] = [];

    if (isInstalled(recommended)) {
      const recommendedEntry = exhaustion(recommended, targetRole);
      if (!recommendedEntry) {
        return {
          client: recommended,
          delegated: recommended !== sourceClient,
          reason: `Jev dynamic cross-harness decision: optimal client for ${targetRole} is ${recommended}`,
        };
      }
      seen.push(recommendedEntry);
    }

    // Recommended client is exhausted: cascade to other clients
    const alternativeClients = ALL_CLIENTS.filter((c) => c !== recommended && c !== sourceClient && isInstalled(c));
    for (const candidate of alternativeClients) {
      const candidateEntry = exhaustion(candidate, targetRole);
      if (!candidateEntry) {
        return {
          client: candidate,
          delegated: true,
          reason: `Jev recommended ${recommended} quota exhausted: cascading to healthy peer ${candidate}`,
        };
      }
      seen.push(candidateEntry);
    }

    const peersExhausted = seen.some((entry) => resolveBaseClientKind(entry.client) !== baseSourceClient);
    const sourceEntry = exhaustion(sourceClient, targetRole);
    if (sourceEntry) {
      if (!seen.some((entry) => entry.client === sourceClient && !entry.account)) seen.push(sourceEntry);
      const account = healthyAccount(Array.from(new Set([recommended, sourceClient])), targetRole, seen);
      if (account) {
        return {
          client: account.client,
          account: account.account,
          delegated: resolveBaseClientKind(account.client) !== baseSourceClient,
          reason: `Jev recommended ${recommended} quota exhausted and no other CLI available: using ${account.client}@${account.account}`,
        };
      }
    }
    const peersNote = peersExhausted
      ? "All cross-harness peers quota exhausted"
      : `No installed cross-harness peer available${isInstalled(recommended) ? "" : ` (recommended ${recommended} is not installed)`}`;
    return {
      client: sourceClient,
      delegated: false,
      ...(sourceEntry ? { allExhausted: true, ...exhaustedFields(seen) } : {}),
      reason: `${peersNote}: falling back to source harness ${sourceClient}${sourceEntry ? ` (all harnesses quota exhausted: ${describeExhausted(seen)})` : ""}`,
    };
  }

  // Mode 3: Mapped
  const baseSource = resolveBaseClientKind(sourceClient);
  const allowed = configuredPeers(sourceClient, config);
  const externalPeers = allowed.filter((p) => p !== sourceClient && p !== baseSource);

  if (externalPeers.length === 0) {
    return {
      client: sourceClient,
      delegated: false,
      reason: `Cross-harness self-fallback: no external peers mapped for ${sourceClient}`,
    };
  }

  const recommended = getJevRecommendedClientForRole(targetRole, options?.triage);

  // If Jev recommends sourceClient itself and sourceClient has quota
  if ((recommended === sourceClient || recommended === baseSource) && !isExhausted(sourceClient, targetRole)) {
    return {
      client: sourceClient,
      delegated: false,
      reason: `Source harness ${sourceClient} selected for ${targetRole}`,
    };
  }

  // Priority order: candidate peers in configured order
  const candidatePeers = externalPeers.filter(isInstalled);
  const seen: ExhaustedEntry[] = [];

  for (const peer of candidatePeers) {
    const peerEntry = exhaustion(peer, targetRole);
    if (!peerEntry) {
      const isCascade = isExhausted(recommended, targetRole);
      return {
        client: peer,
        delegated: true,
        reason: peer === recommended
          ? `Cross-harness mapped peer chosen for ${targetRole}: ${peer}`
          : isCascade
            ? `Peer ${recommended} quota exhausted: cascading to next healthy peer ${peer} in mapped array`
            : `Cross-harness mapped peer chosen for ${targetRole}: ${peer}`,
      };
    }
    seen.push(peerEntry);
  }

  // All mapped external peers exhausted: safely return to source harness
  const sourceEntry = exhaustion(sourceClient, targetRole);
  if (sourceEntry) {
    seen.push(sourceEntry);
    const accountClients = Array.from(new Set([recommended, sourceClient])).filter((client) => client === sourceClient || allowed.includes(client));
    const account = healthyAccount(accountClients, targetRole, seen);
    if (account) {
      return {
        client: account.client,
        account: account.account,
        delegated: resolveBaseClientKind(account.client) !== baseSource,
        reason: `All mapped peers (${externalPeers.join(", ")}) quota exhausted and no other CLI available: using ${account.client}@${account.account}`,
      };
    }
  }
  return {
    client: sourceClient,
    delegated: false,
    ...(sourceEntry ? { allExhausted: true, ...exhaustedFields(seen) } : {}),
    reason: `${candidatePeers.length === 0 ? `None of the mapped peers (${externalPeers.join(", ")}) is installed` : `All mapped peers (${externalPeers.join(", ")}) quota exhausted`}: falling back to source harness ${sourceClient}${sourceEntry ? ` (all harnesses quota exhausted: ${describeExhausted(seen)})` : ""}`,
  };
}

const HARNESS_ROUTE_CLIENTS: readonly string[] = ["codex", "claude", "kimi", "opencode", "antigravity", "kiro"];

export function availableDelegationClients(
  sourceClient: ClientKind,
  config: CrossHarnessConfig = parseCrossHarnessConfig(),
  role?: RoleKind,
  options?: { installedClients?: readonly ClientKind[] },
): ClientKind[] {
  if (config.mode === "disabled") return [];
  const installed = options?.installedClients ?? defaultInstalledClients();
  const installedBases = installed?.length ? new Set(installed.map((c) => resolveBaseClientKind(c))) : null;
  if (config.mode === "auto" && config.rawEnv !== undefined && !["1", "true", "on", "auto"].includes(config.rawEnv.trim().toLowerCase())) return [];
  const excluded = (process.env.HERDR_JEV_EXCLUDE_CLIENTS ?? "").toLowerCase().split(",").map((entry) => entry.trim()).filter(Boolean);
  const checkRole: RoleKind = role ?? "implementer";
  return configuredPeers(sourceClient, config)
    .filter((peer) => peer !== sourceClient && HARNESS_ROUTE_CLIENTS.includes(peer) && !excluded.includes(peer))
    .filter((peer) => peer !== "opencode" || process.env.HERDR_JEV_ENABLE_OPENCODE === "1")
    .filter((peer) => !installedBases || installedBases.has(resolveBaseClientKind(peer)))
    .filter((peer) => {
      if (isClientExhausted(peer, checkRole)) return false;
      return clientTierHealth(peer, checkRole) !== "exhausted";
    });
}
