import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { harnessCommand } from "./binary.js";

const QUOTA_MAX_BYTES = 1024 * 1024;
const QUOTA_MAX_WINDOWS = 8;
const QUOTA_CALL_TIMEOUT_MS = 5_000;
const QUOTA_CACHE_MS = 30_000;
const QUOTA_DEGRADED_CACHE_MS = 60_000;
const QUOTA_FRESH_MS = 120_000;
const QUOTA_STOP_ERROR = /^(?:harness_command_timeout|harness_command_failed|harness_unavailable|unknown_command|invalid_external_action|unknown_option)/;
let quotaCache: { key: string; until: number; value: unknown[] } | undefined;
let quotaHarnessDownUntil = 0;

function localQuotaObservation(request: { provider: string; scope: string; observedAt: number | null; remainingPercent: number | null; resetsAt: number | null }): unknown {
  const now = Date.now();
  const exhausted = request.remainingPercent === 0 && (request.resetsAt === null || request.resetsAt > now);
  const age = request.observedAt === null ? null : now - request.observedAt;
  const fresh = age !== null && age >= 0 && age <= QUOTA_FRESH_MS;
  return { provider: request.provider, scope: request.scope, freshness: fresh ? "fresh" : "stale", status: exhausted ? "exhausted" : "unknown", source: "local_fallback" };
}

export function readUsageQuota(path = join(homedir(), ".local/state/herdr/plugins/herdr-agent-usage/codex-app-server.json"), callTimeoutMs = QUOTA_CALL_TIMEOUT_MS): unknown[] {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > QUOTA_MAX_BYTES) return [];
    const key = `${path}\0${info.mtimeMs}\0${info.size}`;
    if (quotaCache && quotaCache.key === key && Date.now() < quotaCache.until) return quotaCache.value;
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(data.windows)) return [];
    let harnessDown = Date.now() < quotaHarnessDownUntil;
    let degraded = harnessDown;
    const computedAt = Date.now();
    let stale = Infinity;
    const value = data.windows.slice(0, QUOTA_MAX_WINDOWS).map((window: any) => {
      const request = {
        provider: "codex", scope: data.session_quota_only ? "unknown" : data.account_id ? "account" : "unknown",
        observedAt: typeof data.fetched_at_unix === "number" ? data.fetched_at_unix * 1000 : null,
        remainingPercent: typeof window?.remaining_percent === "number" ? window.remaining_percent : null,
        resetsAt: typeof window?.resets_at === "number" ? window.resets_at * 1000 : null,
      };
      if (request.observedAt !== null && request.observedAt + QUOTA_FRESH_MS >= computedAt) stale = Math.min(stale, request.observedAt + QUOTA_FRESH_MS + 1);
      if (request.resetsAt !== null && request.resetsAt > computedAt) stale = Math.min(stale, request.resetsAt);
      if (harnessDown) return localQuotaObservation(request);
      try { return harnessCommand(["quota-normalize", "--request-json", JSON.stringify(request)], callTimeoutMs); }
      catch (error) {
        degraded = true;
        harnessDown = QUOTA_STOP_ERROR.test(error instanceof Error ? error.message : "");
        if (harnessDown) quotaHarnessDownUntil = Date.now() + QUOTA_DEGRADED_CACHE_MS;
        return localQuotaObservation(request);
      }
    });
    quotaCache = { key, until: Math.min(Date.now() + (degraded ? QUOTA_DEGRADED_CACHE_MS : QUOTA_CACHE_MS), stale), value };
    return value;
  } catch { return []; }
}

export function hasExhaustedUsageQuota(client: string, observations = readUsageQuota()): boolean {
  return observations.some((value: any) => value?.provider === client && value.scope === "account"
    && value.freshness === "fresh" && value.status === "exhausted");
}

export function resetQuotaCaches(): void {
  quotaCache = undefined;
  quotaHarnessDownUntil = 0;
}
