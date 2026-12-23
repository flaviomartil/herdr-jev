import { listAccounts } from "../config/accounts.js";
import { resolveBaseClientKind } from "../config/aliases.js";
import { observeFailure } from "./failover.js";
import { ACCOUNT_NAME, accountCli, DEFAULT_ACCOUNT, Health, normalizeLockModel } from "./health.js";
import type { LockReason } from "./health.js";

const REASONS = ["quota", "overload", "auth", "model_gone", "proxy_down"];

function flag(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : undefined;
}

function undeclaredAccount(cli: string, account: string | undefined, env: NodeJS.ProcessEnv): string | null {
  if (!account || account === DEFAULT_ACCOUNT) return null;
  const declared = listAccounts(resolveBaseClientKind(cli), { configDir: env.HERDR_JEV_CONFIG_DIR }).filter((name) => name !== DEFAULT_ACCOUNT);
  if (declared.includes(account)) return null;
  return `account "${account}" is not declared for ${cli}${declared.length > 0 ? ` (declared: ${declared.join(", ")})` : ""}`;
}

const USAGE = "usage: herdr-jev health <check|lock|clear|gc> --key cli/model [--account name] [--reason r] [--until ms] | health observe --cli c --model m [--account name] --text failure-text";

export function main(argv: string[], env: NodeJS.ProcessEnv = process.env, write: (line: string) => void = (l) => process.stdout.write(`${l}\n`)): number {
  const [sub, ...rest] = argv;
  if (sub === "-h" || sub === "--help" || rest[0] === "-h" || rest[0] === "--help") {
    write(USAGE);
    return 0;
  }
  const health = new Health({ env });
  const account = flag(rest, "account");
  if (account !== undefined && !ACCOUNT_NAME.test(account)) {
    write(JSON.stringify({ error: "--account must be a declared account name" }));
    return 2;
  }
  const rawKey = flag(rest, "key");
  const key = rawKey !== undefined && account && rawKey.includes("/")
    ? `${accountCli(rawKey.slice(0, rawKey.indexOf("/")), account)}${rawKey.slice(rawKey.indexOf("/"))}`
    : rawKey;
  if (sub === "observe") {
    const cli = flag(rest, "cli");
    const model = flag(rest, "model");
    const text = flag(rest, "text");
    if (!cli || !model || text === undefined) {
      write(JSON.stringify({ error: "health observe needs --cli, --model and --text" }));
      return 2;
    }
    const observeError = undeclaredAccount(cli, account, env);
    if (observeError) {
      write(JSON.stringify({ error: observeError }));
      return 2;
    }
    write(JSON.stringify({ ok: true, locked: observeFailure(health, { cli, model, ...(account ? { account } : {}) }, text, Date.now()) }));
    return 0;
  }
  if (sub === "gc") {
    health.gc();
    write(JSON.stringify({ ok: true }));
    return 0;
  }
  if (!key || !key.includes("/")) {
    write(JSON.stringify({ error: "health needs --key cli/model" }));
    return 2;
  }
  const [cli, ...model] = key.split("/");
  const keyError = undeclaredAccount(cli!.split("@")[0]!, account, env);
  if (keyError) {
    write(JSON.stringify({ error: keyError }));
    return 2;
  }
  if (sub === "check") {
    const lock = health.lockoutFor(cli!, model.join("/"));
    write(JSON.stringify(lock ? { locked: true, reason: lock.reason, until: lock.until ?? null } : { locked: false }));
    return 0;
  }
  if (sub === "lock") {
    const reason = flag(rest, "reason") ?? "quota";
    if (!REASONS.includes(reason)) {
      write(JSON.stringify({ error: `reason must be one of ${REASONS.join(", ")}` }));
      return 2;
    }
    const until = Number(flag(rest, "until"));
    health.lock(key, reason as LockReason, Number.isFinite(until) && until > 0 ? until : undefined);
    write(JSON.stringify({ ok: true }));
    return 0;
  }
  if (sub === "clear") {
    const held = health.read().lockouts;
    const removed = [...new Set([key, `${cli}/${normalizeLockModel(model.join("/"))}`])].filter((k) => k in held);
    for (const k of removed) health.clearLockout(k);
    write(JSON.stringify({ ok: true, removed }));
    return 0;
  }
  write(JSON.stringify({ error: USAGE }));
  return 2;
}
