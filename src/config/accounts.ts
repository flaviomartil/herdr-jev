import { loadRoutingConfig, type RoutingConfig } from "./pins.js";
import { BASE_CLIENTS } from "./aliases.js";
import { expandHome } from "../herdr/state-dir.js";
import { ACCOUNT_NAME, DEFAULT_ACCOUNT } from "../failover/health.js";
import type { BaseClientKind } from "../types/index.js";

export { ACCOUNT_NAME, DEFAULT_ACCOUNT };

export interface AccountDecl {
  env: Record<string, string>;
}

export type AccountsConfig = Partial<Record<BaseClientKind, Record<string, AccountDecl>>>;

const ALLOWED_ENV: Partial<Record<BaseClientKind, readonly string[]>> = {
  claude: ["CLAUDE_CONFIG_DIR"],
  codex: ["CODEX_HOME"],
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseAccounts(raw: unknown): { accounts: AccountsConfig } | { error: string } {
  if (raw === undefined) return { accounts: {} };
  if (!isPlainObject(raw)) return { error: "accounts must be an object" };
  const accounts: AccountsConfig = {};
  for (const [cli, named] of Object.entries(raw)) {
    if (!BASE_CLIENTS.includes(cli as BaseClientKind)) return { error: `accounts.${cli}: unknown CLI "${cli}"` };
    const base = cli as BaseClientKind;
    const allowed = ALLOWED_ENV[base];
    if (!allowed) return { error: `accounts.${cli}: accounts are not supported yet for this CLI (no environment variable is allowed)` };
    if (!isPlainObject(named)) return { error: `accounts.${cli} must be an object` };
    const declared: Record<string, AccountDecl> = {};
    for (const [name, decl] of Object.entries(named)) {
      const where = `accounts.${cli}.${name}`;
      if (name === DEFAULT_ACCOUNT) return { error: `${where}: "default" is reserved for the implicit account` };
      if (!ACCOUNT_NAME.test(name)) return { error: `${where}: invalid account name (use lowercase letters, digits and dashes, up to 32 characters, starting with a letter or digit)` };
      if (!isPlainObject(decl) || !isPlainObject(decl.env)) return { error: `${where}.env must be an object` };
      const entries = Object.entries(decl.env);
      if (entries.length === 0) return { error: `${where}.env must declare at least one variable` };
      const env: Record<string, string> = {};
      for (const [key, value] of entries) {
        if (!allowed.includes(key)) return { error: `${where}.env.${key}: variable not allowed for ${cli} (allowed: ${allowed.join(", ")})` };
        if (typeof value !== "string" || !value.trim()) return { error: `${where}.env.${key}: value must be a non-empty string` };
        env[key] = expandHome(value.trim());
      }
      declared[name] = { env };
    }
    if (Object.keys(declared).length > 0) accounts[base] = declared;
  }
  return { accounts };
}

export interface AccountLookupOptions {
  configDir?: string;
  config?: Pick<RoutingConfig, "accounts">;
}

function declaredAccounts(opts?: AccountLookupOptions): AccountsConfig {
  return (opts?.config ?? loadRoutingConfig(opts?.configDir)).accounts ?? {};
}

export function listAccounts(base: BaseClientKind | string, opts?: AccountLookupOptions): string[] {
  const named = declaredAccounts(opts)[base as BaseClientKind] ?? {};
  return [DEFAULT_ACCOUNT, ...Object.keys(named).sort((a, b) => a.localeCompare(b))];
}

export function accountEnv(base: BaseClientKind | string, name: string, opts?: AccountLookupOptions): Record<string, string> {
  if (!name || name === DEFAULT_ACCOUNT) return {};
  return { ...(declaredAccounts(opts)[base as BaseClientKind]?.[name]?.env ?? {}) };
}

export function withoutAccountEnv(base: BaseClientKind | string, env: NodeJS.ProcessEnv, opts?: AccountLookupOptions): NodeJS.ProcessEnv {
  const present = (ALLOWED_ENV[base as BaseClientKind] ?? []).filter((key) => key in env);
  if (present.length === 0) return env;
  let declared: Record<string, AccountDecl> | undefined;
  try {
    declared = declaredAccounts(opts)[base as BaseClientKind];
  } catch {
    return env;
  }
  if (!declared) return env;
  const normalize = (value: string) => expandHome(value.trim()).replace(/\/+$/, "");
  const drop = present.filter((key) => {
    const ambient = env[key];
    if (typeof ambient !== "string" || ambient.trim() === "") return false;
    const wanted = normalize(ambient);
    return Object.values(declared).some((decl) => decl.env[key] !== undefined && normalize(decl.env[key]) === wanted);
  });
  if (drop.length === 0) return env;
  const out = { ...env };
  for (const key of drop) delete out[key];
  return out;
}
