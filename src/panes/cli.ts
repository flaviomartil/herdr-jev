import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { redactSecrets } from "../herdr/pane-text.js";
import { loadCliSpec, SAFE_SESSION } from "./cli-spec.js";
import type { CliSpec } from "./cli-spec.js";
import { eventsFile } from "./events.js";
import * as manager from "./manager.js";
import type { Ctx } from "./manager.js";
import { processCmd } from "./host.js";
import type { HostKind } from "./host.js";
import { parseChain } from "../failover/failover.js";
import { runWorkerFailover } from "../failover/worker.js";
import { failEarly, runWorker } from "./worker-run.js";
import type { WorkerCli } from "./worker-run.js";
import { resolveWorkerProfile } from "./slim-prompt.js";
import type { WorkerProfile } from "./slim-prompt.js";
import { listAccounts } from "../config/accounts.js";
import { resolveBaseClientKind } from "../config/aliases.js";
import { ROLE_KINDS } from "../types/index.js";
import type { RoleKind } from "../types/index.js";

function role(value: string | undefined): RoleKind | undefined | false {
  if (value === undefined) return undefined;
  return (ROLE_KINDS as readonly string[]).includes(value) ? (value as RoleKind) : false;
}

function declaredAccount(cli: string, value: string | undefined, env: NodeJS.ProcessEnv): string | undefined | false {
  if (value === undefined || value === "default") return undefined;
  return listAccounts(resolveBaseClientKind(cli), { configDir: env.HERDR_JEV_CONFIG_DIR }).includes(value) ? value : false;
}

function workerProfile(value: string | undefined): WorkerProfile | undefined | false {
  if (value === undefined) return undefined;
  try {
    return resolveWorkerProfile(value, {});
  } catch {
    return false;
  }
}

const CALLER_RUN_ID = /^[a-z0-9-]{1,64}$/;
const TEXT_FLAGS = ["prompt", "prompt-file", "cwd", "cli-spec"];

function flags(argv: string[]): { opts: Record<string, string | true>; rest: string[] } {
  const opts: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      const takesAny = TEXT_FLAGS.includes(key);
      if (next !== undefined && (takesAny || !next.startsWith("--")) && !["yes", "stdin-prompt", "json", "background-only", "failover", "telemetry-owned", "resume"].includes(key)) {
        opts[key] = next;
        i++;
      } else opts[key] = true;
    } else rest.push(a);
  }
  return { opts, rest };
}

const str = (v: string | true | undefined): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: string | true | undefined): number | undefined => {
  const n = Number(str(v));
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
function limit(value: string | true | undefined, min: number): number | undefined | false {
  const text = str(value);
  if (text === undefined) return value === undefined ? undefined : false;
  const n = Number(text);
  return text.trim() !== "" && Number.isInteger(n) && n >= min ? n : false;
}

function limitFlags(opts: Record<string, string | true>): { parentDepth?: number; maxChildren?: number; maxDepth?: number } | { error: string } {
  const parentDepth = limit(opts["parent-depth"], 0);
  const maxChildren = limit(opts["max-children"], 1);
  const maxDepth = limit(opts["max-depth"], 0);
  if (parentDepth === false) return { error: "--parent-depth must be a whole number of at least 0" };
  if (maxChildren === false) return { error: "--max-children must be a whole number of at least 1" };
  if (maxDepth === false) return { error: "--max-depth must be a whole number of at least 0" };
  return {
    ...(parentDepth !== undefined ? { parentDepth } : {}),
    ...(maxChildren !== undefined ? { maxChildren } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
  };
}
const CLIS = ["codex", "agy", "claude", "kimi", "opencode"];
const PANES_SUBCOMMANDS = ["start", "watch-open", "resume", "event", "pump", "status", "list", "focus", "close", "restart", "send", "tab", "layout", "detach", "abort", "watch"];
const USAGE = `usage: herdr-jev worker-run ... | herdr-jev panes <${PANES_SUBCOMMANDS.join("|")}>`;
const PANES_HELP = [
  "panes start --cli <id> [--model M] [--effort E] (--prompt T | --prompt-file F) [--cwd D] [--run <id>] [--host hc] [--parent <t>] [--cli-spec <json|@file>]",
  "--model defaults to the catalog model of the CLI for --role (implementer when omitted); without one the run fails with reason model_unavailable",
  "--run: caller-chosen run id, 1 to 64 of a-z, 0-9 and -; an id that already exists fails with reason run_exists",
  "panes resume <runId> (--prompt T | --prompt-file F) [--host H] [--parent <t>]",
  "limits (start and resume): --parent-depth N, --max-depth N (default 2, every host), --max-children N (default 3 per --parent, hc host)",
  "failure (start and resume, exit code not 0): {status:\"failed\", reason, message, error, paneId:null}; reason is one of usage, run_id_invalid, depth, hc_missing, run_exists, spec_invalid, model_unavailable, host_failed, unknown_run, still_running, not_resumable, already_continued",
  "hc host: one terminal per run; --cli-spec declares a CLI beyond codex, agy, claude, kimi and opencode",
];
const FAILURE_TEXT: Record<string, string> = {
  depth: "the run is deeper than the depth ceiling",
  hc_missing: "hc is not on PATH",
  run_exists: "a run with this id already exists",
  spec_invalid: "the CLI spec is invalid",
  model_unavailable: "no default model for this CLI in the catalog",
  host_failed: "the pane host could not start the worker",
  unknown_run: "no run with this id",
  still_running: "the run is still running",
  not_resumable: "the run cannot be resumed",
  already_continued: "the run was already continued",
};

export function formatFailure(fields: { reason?: string; message?: string } & Record<string, unknown>): Record<string, unknown> {
  const { reason: given, message: text, ...rest } = fields;
  const reason = given ?? "host_failed";
  const message = text ?? FAILURE_TEXT[reason] ?? reason;
  return { ...rest, status: "failed", reason, message, error: message, paneId: null };
}

const out = (value: unknown) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);

export async function main(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [command, ...tail] = argv;
  const { opts, rest } = flags(tail);
  if (tail[0] === "-h" || tail[0] === "--help" || (command === "worker-run" && opts.help === true)) {
    out(command === "panes" ? [USAGE, ...PANES_HELP].join("\n") : USAGE);
    return 0;
  }
  if (command === "worker-run") {
    const cli = str(opts.cli);
    const refuse = (message: string): number => {
      process.stderr.write(`worker-run: ${message}\n`);
      failEarly(str(opts["run-id"]), cli ?? "worker", env, `worker-run: ${message}`);
      return 2;
    };
    let spec: CliSpec | undefined;
    if (opts["cli-spec"] !== undefined) {
      try {
        spec = loadCliSpec(str(opts["cli-spec"]) ?? "");
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
    }
    const required = ["prompt-file", "run-id", ...(spec ? [] : ["model"])].filter((k) => !str(opts[k]));
    if (!cli || (spec ? cli !== spec.id : !CLIS.includes(cli)) || required.length > 0) {
      return refuse(`--cli ${spec ? spec.id : "codex|agy|claude|kimi|opencode"} ${required.map((k) => `--${k}`).join(" ")} required`);
    }
    if (spec && (str(opts.account) || opts.failover === true || str(opts.chain))) {
      return refuse("--account, --failover and --chain do not apply to a declared CLI");
    }
    const resumeId = str(opts["session-id"]);
    if (resumeId !== undefined && !SAFE_SESSION.test(resumeId)) {
      return refuse("--session-id must start with a letter or digit, then letters, digits, '.', '_' or '-' (up to 128)");
    }
    if (opts.resume === true && (opts.failover === true || str(opts.chain))) {
      return refuse("--resume does not combine with --failover or --chain");
    }
    const workerRole = role(str(opts.role));
    if (workerRole === false) {
      return refuse(`--role must be one of ${ROLE_KINDS.join("|")}`);
    }
    const profile = workerProfile(str(opts["worker-profile"]));
    if (profile === false) {
      return refuse("--worker-profile must be one of default|slim");
    }
    const account = spec ? undefined : declaredAccount(cli, str(opts.account), env);
    if (account === false) {
      return refuse(`account "${str(opts.account)}" is not declared for ${cli}`);
    }
    let chain: ReturnType<typeof parseChain>;
    try {
      chain = parseChain(str(opts.chain), (base) => listAccounts(base, { configDir: env.HERDR_JEV_CONFIG_DIR }));
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    const timeout = num(opts.timeout);
    const inactivity = num(opts.inactivity);
    const run = opts.failover === true || str(opts.chain)
      ? (o: Parameters<typeof runWorker>[0]) => runWorkerFailover({ ...o, cli: cli as WorkerCli, chain, maxAttempts: num(opts["attempts-left"]), setTitle: (t) => process.stdout.write(`\x1b]2;${t}\x07`) })
      : runWorker;
    return run({
      runId: str(opts["run-id"])!, cli, model: str(opts.model) ?? "", effort: str(opts.effort),
      ...(spec ? { cliSpec: spec } : {}),
      ...(opts.resume === true ? { resume: resumeId ? { sessionId: resumeId } : {} } : {}),
      ...(workerRole ? { role: workerRole } : {}),
      ...(account ? { account } : {}),
      ...(profile ? { profile } : {}), ...(str(opts["brief-file"]) ? { briefFile: str(opts["brief-file"]) } : {}),
      promptFile: str(opts["prompt-file"])!, cwd: str(opts.cwd), env,
      telemetryOwned: opts["telemetry-owned"] === true,
      ...(timeout ? { timeoutMs: timeout * 1000 } : {}), ...(inactivity ? { inactivityMs: inactivity * 1000 } : {}),
    });
  }
  if (command !== "panes") {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const [sub, ...args] = rest;
  const ctx: Ctx = { env, cmd: processCmd, max: num(opts.max) };
  const cwd = resolve(str(opts.cwd) ?? process.cwd());
  const failure = (fields: { reason?: string; message?: string } & Record<string, unknown>, exit: number): number => {
    out(formatFailure(fields));
    return exit;
  };
  const usage = (message: string, reason = "usage", exit = 2): number =>
    failure({ reason, message, ...(str(opts.run) ? { runId: str(opts.run) } : {}), ...(str(opts.host) ? { host: str(opts.host) } : {}), ...(sub === "resume" && args[0] ? { continuedFrom: args[0] } : {}) }, exit);
  const promptFileArg = str(opts["prompt-file"]) ? resolve(str(opts["prompt-file"])!) : undefined;
  try {
    switch (sub) {
      case "start": {
        const cli = str(opts.cli);
        const specArg = str(opts["cli-spec"]);
        if (opts["cli-spec"] !== undefined && !specArg) {
          return usage("start --cli-spec needs a JSON object or @file", "spec_invalid");
        }
        if (!cli || (!specArg && !CLIS.includes(cli))) {
          return usage(`start needs --cli ${specArg ? "(the spec id)" : CLIS.join("|")} and a prompt`);
        }
        if (specArg && (str(opts.account) || opts.failover === true || str(opts.chain))) {
          return usage("start --account, --failover and --chain do not apply to a declared CLI");
        }
        const promptText = str(opts.prompt);
        if (!promptText && !str(opts["prompt-file"]) && opts["stdin-prompt"] !== true) {
          return usage("start needs --prompt, --prompt-file or --stdin-prompt");
        }
        const startRole = role(str(opts.role));
        if (startRole === false) {
          return usage(`start --role must be one of ${ROLE_KINDS.join("|")}`);
        }
        const startProfile = workerProfile(str(opts["worker-profile"]));
        if (startProfile === false) {
          return usage("start --worker-profile must be one of default|slim");
        }
        const startAccount = specArg ? undefined : declaredAccount(cli, str(opts.account), env);
        if (startAccount === false) {
          return usage(`start: account "${str(opts.account)}" is not declared for ${cli}`);
        }
        try {
          parseChain(str(opts.chain), (base) => listAccounts(base, { configDir: env.HERDR_JEV_CONFIG_DIR }));
        } catch (error) {
          return usage(`start: ${error instanceof Error ? error.message : String(error)}`);
        }
        const limits = limitFlags(opts);
        if ("error" in limits) {
          return usage(`start ${limits.error}`);
        }
        const requestedRun = opts.run === undefined ? undefined : str(opts.run);
        if (opts.run !== undefined && (requestedRun === undefined || !CALLER_RUN_ID.test(requestedRun))) {
          return usage("--run must be 1 to 64 characters: lowercase letters, digits and '-'", "run_id_invalid", 1);
        }
        const prompt = opts["stdin-prompt"] ? readFileSync(0, "utf8") : promptText;
        const started = await manager.start(ctx, {
          runId: requestedRun ?? `jev-${randomBytes(5).toString("hex")}`, name: str(opts.name), cli, model: str(opts.model) ?? "", effort: str(opts.effort),
          ...(specArg ? { cliSpecArg: specArg } : {}),
          prompt, promptFile: promptFileArg, cwd, host: str(opts.host) as HostKind | undefined, tab: str(opts.tab),
          session: str(opts.session), lingerSec: num(opts.linger), timeoutSec: num(opts.timeout), inactivitySec: num(opts.inactivity),
          failover: opts.failover === true, chain: str(opts.chain), attemptsLeft: num(opts["attempts-left"]),
          telemetryOwned: opts["telemetry-owned"] === true,
          ...(startRole ? { role: startRole } : {}),
          ...(startAccount ? { account: startAccount } : {}),
          ...(startProfile ? { profile: startProfile } : {}), ...(str(opts["brief-file"]) ? { briefFile: str(opts["brief-file"]) } : {}),
          ...(str(opts.parent) ? { parent: str(opts.parent) } : {}),
          ...limits,
        });
        if (started.status === "failed") return failure({ ...started, eventsFile: eventsFile(started.runId, env) }, 1);
        out({ ...started, eventsFile: eventsFile(started.runId, env) });
        return 0;
      }
      case "resume": {
        const original = args[0];
        const resumeText = str(opts.prompt);
        if (!original || (!resumeText && !str(opts["prompt-file"]))) {
          return usage("resume needs a run id and --prompt or --prompt-file");
        }
        const resumeLimits = limitFlags(opts);
        if ("error" in resumeLimits) {
          return usage(`resume ${resumeLimits.error}`);
        }
        const resumed = await manager.resume(ctx, {
          runId: original, prompt: resumeText, promptFile: promptFileArg, host: str(opts.host) as HostKind | undefined,
          ...(str(opts.parent) ? { parent: str(opts.parent) } : {}), ...resumeLimits,
        });
        if (resumed.status === "failed") return failure({ ...resumed, ...("runId" in resumed ? { eventsFile: eventsFile(resumed.runId, env) } : {}) }, 1);
        out({ ...resumed, eventsFile: eventsFile(resumed.runId, env) });
        return 0;
      }
      case "watch-open": {
        const result = await manager.openWatch(ctx, str(opts.run) ?? "", str(opts.name) ?? "agent", cwd);
        out(result);
        return result.ok ? 0 : 1;
      }
      case "event": {
        const type = str(opts.type) ?? "";
        const rawLineArg = str(opts.line);
        const rawLine = rawLineArg === "-" ? readFileSync(0, "utf8") : rawLineArg;
        const line = rawLine === undefined ? undefined : redactSecrets(rawLine).slice(0, 4000);
        const outcome = str(opts.outcome);
        manager.recordEvent(ctx, str(opts.run) ?? "", type, {
          ...(type === "out" ? { line: line ?? "" } : {}),
          ...(type === "exit" ? { code: outcome === "done" ? 0 : 1, outcome: outcome ?? "failed", tail: line ?? "" } : {}),
          ...(type === "start" ? { pid: 0, pgid: 0, agent: "claude-subagent" } : {}),
        });
        out({ ok: true });
        return 0;
      }
      case "pump":
        out({ started: await manager.pump(ctx) });
        return 0;
      case "status":
        out({ runs: await manager.status(ctx, (str(opts.runs) ?? "").split(",").filter(Boolean)) });
        return 0;
      case "list":
        out({ entries: manager.list(ctx) });
        return 0;
      case "focus":
      case "close":
      case "restart":
      case "send": {
        const name = args[0];
        if (!name) {
          out(`${sub} needs a run or name`);
          return 2;
        }
        const result = sub === "focus" ? await manager.focus(ctx, name)
          : sub === "send" ? await manager.send(ctx, name, args.slice(1).join(" "))
          : sub === "close" ? await manager.close(ctx, name, opts.yes === true)
          : await manager.restart(ctx, name, opts.yes === true);
        out(result);
        return result.ok ? 0 : 1;
      }
      case "tab": {
        const feature = args.join(" ").trim();
        if (!feature) {
          out("tab needs a feature name");
          return 2;
        }
        const result = await manager.newTab(ctx, feature, cwd);
        out(result);
        return result.ok ? 0 : 1;
      }
      case "layout": {
        const result = args[0] === "save" ? await manager.layoutSave(ctx, cwd) : args[0] === "restore" ? await manager.layoutRestore(ctx, cwd) : { ok: false, message: "layout save|restore" };
        out(result);
        return result.ok ? 0 : 1;
      }
      case "detach":
        out({ detached: await manager.detach(ctx, str(opts.session)) });
        return 0;
      case "abort":
        out({ aborted: await manager.abort(ctx, { session: str(opts.session), backgroundOnly: opts["background-only"] === true }) });
        return 0;
      case "watch":
        if (!args[0]) return 2;
        return manager.watch(args[0], env);
      default:
        out(`unknown panes subcommand${sub ? ` "${sub}"` : ""}; valid: ${PANES_SUBCOMMANDS.join(", ")}`);
        return 2;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (sub === "start" || sub === "resume") return usage(message, "usage", 1);
    out({ error: message });
    return 1;
  }
}
