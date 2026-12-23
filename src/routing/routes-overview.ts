import { listAccounts } from "../config/accounts.js";
import type { AccountsConfig } from "../config/accounts.js";
import { resolveBaseClientKind } from "../config/aliases.js";
import type { QuotaHealthSignal, ResolvedTierTarget } from "../config/quota-health.js";
import type { Lockout } from "../failover/health.js";
import type { BaseClientKind, ClientKind, ReasoningEffort, RoleKind } from "../types/index.js";

export const ROUTE_ROLES = ["advisor", "implementer", "reviewer", "researcher"] as const;

const NO_UNTIL_TTL_MS = 86_400_000;

export interface RoutesInputs {
  source: ClientKind;
  now: number;
  harnesses: ReadonlyArray<{ client: BaseClientKind; installed: boolean }>;
  accounts: AccountsConfig | undefined;
  lockouts: Record<string, Lockout>;
  quotaRecords: ReadonlyArray<{ client: string; model: string; expiresAt: string }>;
  usage: (client: BaseClientKind, account: string | undefined) => QuotaHealthSignal;
  resolveRole: (role: RoleKind) => ResolvedTierTarget;
  cliModel: (client: ClientKind, model: string, effort: ReasoningEffort) => string;
}

export interface RouteLock {
  key: string;
  reason: string;
  until?: number;
}

export interface RouteAccount {
  name: string;
  usage?: { status: QuotaHealthSignal["status"]; percentUsed?: number; resetAt?: number };
  locks: RouteLock[];
}

export interface RouteProvider {
  cli: BaseClientKind;
  installed: boolean;
  accounts: RouteAccount[];
}

export interface RouteRole {
  role: RoleKind;
  cli: ClientKind;
  account: string;
  model: string;
  cliModel: string;
  effort: ReasoningEffort;
  health: ResolvedTierTarget["health"];
  fallbackReason?: string;
  earliestReset?: number;
}

export interface RoutesOverview {
  source: ClientKind;
  providers: RouteProvider[];
  roles: RouteRole[];
}

function lockOwner(key: string): { cli: BaseClientKind; account: string } {
  const head = key.split("/")[0] ?? key;
  const [cli = "", account] = head.split("@");
  return { cli: resolveBaseClientKind(cli), account: account || "default" };
}

function activeLocks(inputs: RoutesInputs): Array<RouteLock & { cli: BaseClientKind; account: string }> {
  const found: Array<RouteLock & { cli: BaseClientKind; account: string }> = [];
  for (const [key, lock] of Object.entries(inputs.lockouts)) {
    const end = lock.until ?? lock.at + NO_UNTIL_TTL_MS;
    if (end <= inputs.now) continue;
    found.push({ key, reason: lock.reason, ...(lock.until !== undefined ? { until: lock.until } : {}), ...lockOwner(key) });
  }
  for (const record of inputs.quotaRecords) {
    const end = Date.parse(record.expiresAt);
    if (!Number.isFinite(end) || end <= inputs.now) continue;
    found.push({ key: `${record.client}/${record.model}`, reason: "quota", until: end, ...lockOwner(`${record.client}/${record.model}`) });
  }
  return found;
}

export function buildRoutesOverview(inputs: RoutesInputs): RoutesOverview {
  const locks = activeLocks(inputs);
  const providers = inputs.harnesses.map((harness): RouteProvider => ({
    cli: harness.client,
    installed: harness.installed,
    accounts: listAccounts(harness.client, { config: { accounts: inputs.accounts } }).map((name): RouteAccount => {
      const account = name === "default" ? undefined : name;
      const signal = harness.client === "claude" || harness.client === "codex" ? inputs.usage(harness.client, account) : undefined;
      const hasUsage = signal !== undefined && (signal.percentUsed !== undefined || signal.status !== "healthy");
      return {
        name,
        ...(signal && hasUsage
          ? { usage: { status: signal.status, ...(signal.percentUsed !== undefined ? { percentUsed: signal.percentUsed } : {}), ...(signal.resetAt !== undefined ? { resetAt: signal.resetAt } : {}) } }
          : {}),
        locks: locks
          .filter((lock) => lock.cli === harness.client && lock.account === name)
          .map(({ key, reason, until }) => ({ key, reason, ...(until !== undefined ? { until } : {}) })),
      };
    }),
  }));
  const roles = ROUTE_ROLES.map((role): RouteRole => {
    const resolved = inputs.resolveRole(role);
    return {
      role,
      cli: resolved.client,
      account: resolved.account ?? "default",
      model: resolved.model,
      cliModel: inputs.cliModel(resolved.client, resolved.model, resolved.effort),
      effort: resolved.effort,
      health: resolved.health,
      ...(resolved.fallbackReason ? { fallbackReason: resolved.fallbackReason } : {}),
      ...(resolved.earliestReset !== undefined ? { earliestReset: resolved.earliestReset } : {}),
    };
  });
  return { source: inputs.source, providers, roles };
}

const TONES = { accent: "1;38;5;80", ok: "38;5;114", warn: "1;38;5;221", muted: "38;5;248", rule: "38;5;243" };

const stamp = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

export function renderRoutesText(overview: RoutesOverview, options: { color: boolean }): string {
  const paint = (code: string, text: string) => (options.color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const lines: string[] = [];
  const table = (header: string[], rows: string[][]) => {
    const widths = header.map((cell, at) => Math.max(cell.length, ...rows.map((row) => (row[at] ?? "").length)));
    const format = (row: string[]) => row.map((cell, at) => cell.padEnd(widths[at]!)).join("  ").trimEnd();
    lines.push(paint(TONES.muted, format(header)));
    for (const row of rows) lines.push(format(row));
  };

  lines.push(paint(TONES.accent, "◈ Herdr-Jev Routes"));
  lines.push(paint(TONES.rule, "─".repeat(64)));
  lines.push(paint(TONES.accent, "Providers"));
  const providerRows: string[][] = [];
  for (const provider of overview.providers) {
    for (const account of provider.accounts) {
      const usage = account.usage
        ? `${account.usage.percentUsed !== undefined ? `${Math.round(account.usage.percentUsed)}%` : account.usage.status}${account.usage.resetAt !== undefined ? ` resets ${stamp(account.usage.resetAt)}` : ""}`
        : "-";
      const locks = account.locks.length > 0
        ? account.locks.map((lock) => `${lock.key} ${lock.until !== undefined ? `until ${stamp(lock.until)}` : "no expiry"} (${lock.reason})`).join("; ")
        : "-";
      providerRows.push([provider.cli, account.name, provider.installed ? "yes" : "no", usage, locks]);
    }
  }
  table(["CLI", "ACCOUNT", "INSTALLED", "USAGE", "LOCKS"], providerRows);

  lines.push("");
  lines.push(paint(TONES.accent, `Roles (from ${overview.source})`));
  const roleRows: string[][] = [];
  for (const role of overview.roles) {
    const note = role.health === "exhausted"
      ? role.earliestReset !== undefined ? `exhausted until ${stamp(role.earliestReset)}` : "exhausted"
      : role.health === "tight" ? "tight" : "";
    roleRows.push([role.role, String(role.cli), role.account, role.model, role.effort, note]);
  }
  table(["ROLE", "CLI", "ACCOUNT", "MODEL", "EFFORT", "NOTE"], roleRows);
  for (const role of overview.roles) {
    if (role.fallbackReason) lines.push(paint(TONES.muted, `  ${role.role} fallback: ${role.fallbackReason}`));
  }
  return lines.join("\n");
}
