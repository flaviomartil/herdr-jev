import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { accountEnv, withoutAccountEnv } from "../config/accounts.js";
import { resolveBaseClientKind } from "../config/aliases.js";
import { observeTerminalError } from "../failover/failover.js";
import { Health } from "../failover/health.js";
import { AGY_AUTH_EARLY } from "../failover/outcome/agy.js";
import { bypassEnabled, resolveAntigravityModel } from "../herdr/launcher.js";
import { killChildTree, killProcessTree, SPAWN_DETACHED } from "../herdr/process-tree.js";
import { ANSI_PATTERN, redactSecrets } from "../herdr/pane-text.js";
import { safeSpawnArgv } from "../herdr/win-argv.js";
import { parseModelOverrides } from "../judge/index.js";
import type { RoleKind } from "../types/index.js";
import { buildDeclaredInvocation, SAFE_SESSION } from "./cli-spec.js";
import type { CliSpec } from "./cli-spec.js";
import { appendEvent, runDir, safeRunId } from "./events.js";
import { redactCommand, resolveWorkerProfile, slimClaudeFlags, type AccountFiles, type WorkerProfile } from "./slim-prompt.js";

export type WorkerCli = "codex" | "agy" | "claude" | "kimi" | "opencode";

export interface Invocation {
  argv: string[];
  stdin?: string;
  cleanup?: string;
  env?: Record<string, string>;
  resume?: "always" | "session";
  capture?: RegExp;
  sessionId?: string;
}

export interface InvocationInput {
  cli: string;
  cliSpec?: CliSpec;
  resume?: { sessionId?: string };
  sessionId?: string;
  model: string;
  effort?: string;
  prompt: string;
  resultFile?: string;
  role?: RoleKind;
  bypass?: boolean;
  profile?: WorkerProfile;
  briefFile?: string;
  promptDir?: string;
}

export interface InvocationDeps {
  codexProfileExists?: (name: string) => boolean;
  codexMap?: Record<string, string | undefined>;
  env?: NodeJS.ProcessEnv;
  readAccountFiles?: () => AccountFiles;
}

const CAPTURE_MAX_LINES = 200;
const CAPTURE_MAX_CHARS = 256;
const CAPTURE_BUDGET_MS = 2000;
const CODEX_SESSION_LINE = /^session id:\s*([A-Za-z0-9._-]+)\s*$/i;
const CODEX_TIER_ALIASES = ["luna", "terra", "sol", "astra"];
const MODELS_FILE = [".config", "jev", "models.local.yml"];

export function loadCodexMap(home = homedir()): Record<string, string | undefined> {
  try {
    return parseModelOverrides(readFileSync(join(home, ...MODELS_FILE), "utf8")).codex ?? {};
  } catch {
    return {};
  }
}

function codexTarget(model: string, deps: InvocationDeps): { profile?: string; model?: string } {
  const exists = deps.codexProfileExists ?? ((n: string) => codexProfileExists(n));
  const mapped = deps.codexMap?.[model] ?? model;
  if (mapped.startsWith("profile:")) {
    const profile = mapped.slice(8);
    if (!exists(profile)) throw new Error(`codex profile ${profile} ausente`);
    return { profile };
  }
  if (exists(mapped)) return { profile: mapped };
  if (CODEX_TIER_ALIASES.includes(mapped)) throw new Error(`codex profile ${mapped} ausente`);
  return { model: mapped };
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]{0,80}$/;
const EFFORT = /^(low|medium|high|xhigh|max|minimal)$/;

export function codexProfileExists(name: string, home = homedir(), codexHome?: string): boolean {
  return existsSync(join(codexHome?.trim() || join(home, ".codex"), `${name}.config.toml`));
}

export function buildInvocation(input: InvocationInput, deps: InvocationDeps = {}): Invocation {
  if ((deps.env ?? process.env).HERDR_JEV_CAPABILITY_PRESET !== undefined) throw new Error("Capability presets are unsupported in worker-run");
  if (input.model !== "" && !MODEL.test(input.model)) throw new Error(`invalid model: ${input.model}`);
  if (input.effort !== undefined && !EFFORT.test(input.effort)) throw new Error(`invalid effort: ${input.effort}`);
  if (input.cliSpec) return buildDeclaredInvocation(input.cliSpec, { model: input.model || undefined, prompt: input.prompt, resume: input.resume });
  if (input.model === "") throw new Error("invalid model: a model is required");
  const effort = input.effort;
  const readOnly = input.role === "reviewer" || input.role === "reader";
  const yolo = !readOnly && (input.bypass ?? bypassEnabled(deps.env));
  if (input.cli !== "claude" && (input.profile === "slim" || input.briefFile)) {
    process.stderr.write(`herdr-jev: ${input.briefFile ? "--brief-file" : "--worker-profile slim"} ignored, the slim profile only applies to Claude workers (cli ${input.cli})\n`);
  }
  if (input.resume && input.cli !== "claude" && input.cli !== "codex") throw new Error(`resume is not supported for ${input.cli}`);
  if (input.cli === "codex") {
    const target = codexTarget(input.model, deps);
    const resumable = !target.profile && !readOnly;
    if (input.resume) {
      const sessionId = input.resume.sessionId;
      if (!resumable) throw new Error("codex cannot resume a run that used a profile or a read-only sandbox");
      if (!sessionId || !SAFE_SESSION.test(sessionId)) throw new Error("codex resume needs a valid session id");
      return {
        argv: ["codex", "exec", "resume", "-m", target.model!,
          ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
          ...(yolo ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
          ...(input.resultFile ? ["--output-last-message", input.resultFile] : []), sessionId, "-"],
        stdin: input.prompt, sessionId, resume: "session", capture: CODEX_SESSION_LINE,
      };
    }
    return {
      ...(resumable ? { resume: "session" as const, capture: CODEX_SESSION_LINE } : {}),
      argv: ["codex", "exec", ...(target.profile ? ["-p", target.profile] : ["--model", target.model!]),
        ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
        ...(yolo ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
        ...(readOnly ? ["--sandbox", "read-only"] : []),
        ...(input.resultFile ? ["--output-last-message", input.resultFile] : []), "-"],
      stdin: input.prompt,
    };
  }
  if (input.cli === "agy") {
    return {
      argv: ["agy", "--model", resolveAntigravityModel(input.model, effort),
        ...(yolo ? ["--dangerously-skip-permissions"] : []), `-p=${input.prompt}`],
    };
  }
  if (input.cli === "kimi") {
    return {
      argv: ["kimi", "-m", input.model, "-p", input.prompt],
    };
  }
  if (input.cli === "opencode") {
    return {
      argv: ["opencode", "run", "--model", input.model, ...(yolo ? ["--auto"] : []), input.prompt],
    };
  }
  const claudeSession = input.resume ? input.resume.sessionId : input.sessionId;
  if (input.resume && (!claudeSession || !SAFE_SESSION.test(claudeSession))) throw new Error("claude resume needs a valid session id");
  const session = claudeSession ? { sessionId: claudeSession, resume: "session" as const } : {};
  const sessionFlags = claudeSession ? [input.resume ? "--resume" : "--session-id", claudeSession] : [];
  if (resolveWorkerProfile(input.profile, deps.env) === "slim") {
    const lean = slimClaudeFlags({ briefFile: input.briefFile, readOnly, env: deps.env, readFiles: deps.readAccountFiles, promptDir: input.promptDir });
    return {
      argv: ["claude", "-p", ...sessionFlags, "--model", input.model, ...(effort ? ["--effort", effort] : []),
        ...(yolo ? ["--dangerously-skip-permissions"] : []), ...lean.flags],
      stdin: input.prompt,
      cleanup: lean.cleanup,
      ...session,
    };
  }
  if (input.briefFile) process.stderr.write("herdr-jev: --brief-file ignored, the slim worker profile is not active\n");
  return {
    argv: ["claude", "-p", ...sessionFlags, "--model", input.model, ...(effort ? ["--effort", effort] : []),
      ...(yolo ? ["--dangerously-skip-permissions"] : []),
      ...(readOnly ? ["--tools", "Read,Glob,Grep"] : [])],
    stdin: input.prompt,
    ...session,
  };
}

export interface WorkerOptions {
  runId: string;
  cli: string;
  cliSpec?: CliSpec;
  resume?: { sessionId?: string };
  model: string;
  account?: string;
  effort?: string;
  role?: RoleKind;
  profile?: WorkerProfile;
  briefFile?: string;
  promptFile: string;
  cwd?: string;
  timeoutMs?: number;
  inactivityMs?: number;
  env?: NodeJS.ProcessEnv;
  echo?: (line: string) => void;
  graceMs?: number;
  finalExit?: boolean;
  telemetryOwned?: boolean;
  /** Test seam: argv hardening before spawn (defaults to safeSpawnArgv). */
  spawnArgv?: (argv: string[], opts: { env: NodeJS.ProcessEnv }) => string[];
  /** Test seam: how the worker's process tree is signalled. */
  killTree?: (pid: number, signal: NodeJS.Signals) => boolean;
  agentStatus?: AgentStatusSink;
}

export interface AgentStatusSink {
  isTTY: boolean;
  write: (text: string) => void;
}

const HC_APPS = new Map<string, string>([["claude", "claude-code"], ["codex", "codex"], ["kimi", "kimi"], ["opencode", "opencode"], ["agy", "agy"]]);

export const hcAppName = (cli: string): string => HC_APPS.get(cli) ?? cli;

export function reportHcStatus(env: NodeJS.ProcessEnv, cli: string, state: "working" | "idle" | "error", sink?: AgentStatusSink): void {
  if (!env.HC_TERMINAL_ID) return;
  const target = sink ?? { isTTY: Boolean(process.stdout.isTTY), write: (text: string) => void process.stdout.write(text) };
  if (!target.isTTY) return;
  target.write(`\x1b]7501;state=${state}:app=${hcAppName(cli)}\x1b\\`);
}

export function failEarly(runId: string | undefined, cli: string, env: NodeJS.ProcessEnv, message: string, sink?: AgentStatusSink): void {
  if (runId) {
    try {
      appendEvent(safeRunId(runId), { type: "exit", code: 2, outcome: "failed", tail: redactSecrets(message) }, env);
    } catch {
      process.stderr.write("worker-run: could not record the failure\n");
    }
  }
  reportHcStatus(env, cli, "error", sink);
}

export interface WorkerReport {
  code: number;
  outcome: "done" | "failed" | "timeout" | "interrupted";
  output: string;
  result: string;
}

const MAX_OUT_EVENTS = 5000;
const MAX_LINE = 600;
const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
const RESULT_CHARS = 8000;
const RAW_LINES = 2000;
// After the SIGKILL grace, wait this much longer for "close" before giving up on the child.
export const HARD_DEADLINE_MARGIN_MS = 2000;

export function cleanAnswer(lines: string[]): string {
  const kept = lines.filter((l) => !/^hook: /.test(l));
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  const last = kept[kept.length - 1]?.trim() ?? "";
  const prev = kept[kept.length - 2]?.trim() ?? "";
  if (/^tokens used$/i.test(prev) && /^[\d.,]+$/.test(last)) kept.splice(-2);
  else if (/^tokens?( used)?\s*[:=]/i.test(last)) kept.pop();
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  return kept.join("\n").trim();
}

export function boundResult(text: string): string {
  return text.length > RESULT_CHARS ? text.slice(0, RESULT_CHARS) : text;
}

const TELEMETRY_EFFORTS = new Set(["low", "standard", "medium", "high", "xhigh", "max", "none"]);

function telemetryCompany(cwd?: string): string {
  if (!cwd) return "unknown";
  const normalized = cwd.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  const direct = /\/projects\/([a-z0-9][a-z0-9_-]*)(?:\/|$)/i.exec(normalized);
  if (direct) return direct[1]!.toLowerCase();
  return "unknown";
}

function telemetryVerdict(result: string, outcome: string): "APPROVE" | "CHANGES_REQUIRED" | "NEEDS_YOU" | "ERROR" | "NONE" {
  if (outcome !== "done") return "ERROR";
  const tail = result.slice(-600);
  let verdict: "APPROVE" | "CHANGES_REQUIRED" | "NEEDS_YOU" | "NONE" = "NONE";
  for (const match of tail.matchAll(/REVIEW_GATE_VERDICT:\s*(APPROVE|CHANGES_REQUIRED|NEEDS_YOU)\b/g)) {
    verdict = match[1] as "APPROVE" | "CHANGES_REQUIRED" | "NEEDS_YOU";
  }
  return verdict;
}

export function emitWorkerTelemetry(opts: {
  runId: string;
  cli: string;
  model: string;
  effort?: string;
  cwd?: string;
  promptBytes: number;
  outcome: string;
  result: string;
  latencyMs: number;
  retryCount?: number;
  escalated?: boolean;
  env?: NodeJS.ProcessEnv;
}): void {
  const env = opts.env ?? process.env;
  if (env.HERDR_JEV_NO_TELEMETRY === "1") return;
  try {
    const cwd = opts.cwd ?? process.cwd();
    const verdict = telemetryVerdict(opts.result, opts.outcome);
    const model = opts.model.trim().replace(/\[[^\]]+\]$/g, "").replace(/[^A-Za-z0-9._:/-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 160) || "unknown";
    const effort = opts.effort && TELEMETRY_EFFORTS.has(opts.effort) ? opts.effort : "standard";
    const payload = {
      delegation_id: `worker-run-${opts.runId.replace(/[^A-Za-z0-9._:-]/g, "_")}`.slice(0, 128),
      client: opts.cli === "agy" ? "antigravity" : opts.cli,
      company: telemetryCompany(cwd),
      task_type: verdict === "APPROVE" || verdict === "CHANGES_REQUIRED" ? "review" : "feature",
      brief_input_tokens: Math.ceil(Math.max(0, opts.promptBytes) / 4),
      role: verdict === "APPROVE" || verdict === "CHANGES_REQUIRED" ? "reviewer" : "executor",
      model,
      effort,
      reviewer_verdict: verdict,
      retry_count: Math.max(0, opts.retryCount ?? 0),
      escalated: Boolean(opts.escalated),
      latency_ms: Math.max(0, Math.round(opts.latencyMs)),
    };
    const child = spawn("ai-harness", ["delegation-telemetry-record", "--cwd", cwd, "--payload-json", JSON.stringify(payload)], {
      cwd,
      env,
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    void 0;
  }
}

export function killGroup(pgid: number, signal: NodeJS.Signals): boolean {
  return killProcessTree(pgid, signal);
}

function reportHerdr(env: NodeJS.ProcessEnv, cli: string, state: string, message: string): void {
  const pane = env.HERDR_PANE_ID;
  if (!pane) return;
  try {
    spawnSync(env.HERDR_BIN_PATH || "herdr", ["pane", "report-agent", pane, "--source", "herdr-jev", "--agent", cli, "--state", state, "--message", message.slice(0, 120)], { timeout: 2000, stdio: "ignore" });
  } catch {
    void 0;
  }
}

function resetResult(file: string): void {
  try {
    writeFileSync(file, "", { mode: 0o600 });
  } catch {
    void 0;
  }
}

function collectResult(resultFile: string, raw: string[]): string {
  let fromFile = "";
  try {
    fromFile = readFileSync(resultFile, "utf8").trim();
  } catch {
    void 0;
  }
  const combined = fromFile || cleanAnswer(raw);
  const text = redactSecrets(combined);
  try {
    writeFileSync(resultFile, text ? `${text}\n` : "", { mode: 0o600 });
    chmodSync(resultFile, 0o600);
  } catch {
    void 0;
  }
  return text;
}

export function terminalLineTracker(): { note: (text: string, fromStdout: boolean) => void; get: () => string } {
  const last = { out: "", err: "" };
  return {
    note: (text, fromStdout) => {
      if (text.trim()) last[fromStdout ? "out" : "err"] = text;
    },
    get: () => last.err || last.out,
  };
}

function recordFailedExit(opts: WorkerOptions, env: NodeJS.ProcessEnv, output: string): void {
  if (isTestGuardActive(env) && !env.HERDR_JEV_HEALTH_DIR && !env.XDG_STATE_HOME) return;
  try {
    observeTerminalError(new Health({ env }), { cli: opts.cli, model: opts.model, ...(opts.account ? { account: opts.account } : {}) }, output, Date.now());
  } catch {
    void 0;
  }
}

export async function runWorker(opts: WorkerOptions): Promise<number> {
  return (await runWorkerDetailed(opts)).code;
}

import { createToolSpan, finishToolSpan, recordTraceSpan } from "../orchestration/trace.js";
import { isTestGuardActive, resolveStateDir as traceStateDir } from "../herdr/state-dir.js";

function redactDiff(diff: string): string {
  const privateKeys = new Set<string>();
  return diff.split("\n").map((line) => {
    if (line.length > 8192) throw new Error("diff contains a line too long to redact safely");
    const prefix = line[0];
    const content = /^[+ -]/.test(prefix ?? "") ? line.slice(1) : line;
    const sides = prefix === " " ? ["+", "-"] : [prefix ?? ""];
    if (/-----BEGIN\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----/.test(content)) {
      for (const side of sides) privateKeys.add(side);
    }
    const inKey = privateKeys.size > 0;
    if (/-----END\s+(?:[A-Z0-9-]+\s+)*PRIVATE KEY(?:\s+BLOCK)?-----/.test(content)) {
      for (const side of sides) privateKeys.delete(side);
    }
    return inKey ? `${prefix ?? ""}[REDACTED]` : redactSecrets(line);
  }).join("\n");
}

export async function runWorkerDetailed(opts: WorkerOptions): Promise<WorkerReport> {
  const span = createToolSpan({ tool: "worker-run", subagent: opts.runId, model: opts.model, client: opts.cli, role: opts.role });
  const record = () => {
    try { recordTraceSpan(span, traceStateDir(opts.env ?? process.env)); }
    catch { process.stderr.write("Worker trace unavailable\n"); }
  };
  record();
  const env = opts.env ?? process.env;
  const capture = env.HERDR_JEV_TURN_DIFF === "1";
  const git = (args: string[]) => spawnSync(Bun.which("git", { PATH: env.PATH ?? "" }) ?? "git", args, {
    cwd: opts.cwd, env, encoding: "utf8", timeout: 10000, maxBuffer: 4 * 1024 * 1024,
  });
  const base = capture && git(["diff", "--quiet", "--no-ext-diff", "HEAD", "--"]).status === 0
    ? git(["rev-parse", "--verify", "HEAD"]).stdout?.trim() : undefined;
  if (capture && !base) process.stderr.write("Turn diff skipped: requires a clean tracked worktree with HEAD\n");
  let report: WorkerReport | undefined;
  try {
    report = await executeWorker(opts);
    return report;
  } finally {
    finishToolSpan(span, {
      status: report?.outcome === "done" ? "ok" : report?.outcome === "timeout" ? "timeout" : "error",
      exitCode: report?.code ?? null,
    });
    record();
    if (base && /^[a-f0-9]{40,64}$/.test(base)) {
      const diff = git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", base, "--"]);
      if (diff.status !== 0) process.stderr.write("Turn diff unavailable: diff failed\n");
      else try {
        const dir = runDir(opts.runId, env);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(join(dir, span.id + ".diff"), redactDiff(diff.stdout), { mode: 0o600, flag: "wx" });
      } catch (error) { process.stderr.write(`Turn diff unavailable: ${error instanceof Error ? error.message : String(error)}\n`); }
    }
  }
}

function namedAccount(opts: WorkerOptions): string | undefined {
  return opts.account && opts.account !== "default" ? opts.account : undefined;
}

async function executeWorker(opts: WorkerOptions): Promise<WorkerReport> {
  const baseEnv = opts.env ?? process.env;
  const account = namedAccount(opts);
  const env: NodeJS.ProcessEnv = opts.cliSpec ? baseEnv : account
    ? { ...baseEnv, ...accountEnv(resolveBaseClientKind(opts.cli), account, { configDir: baseEnv.HERDR_JEV_CONFIG_DIR }) }
    : withoutAccountEnv(resolveBaseClientKind(opts.cli), baseEnv, { configDir: baseEnv.HERDR_JEV_CONFIG_DIR });
  const echo = opts.echo ?? ((line: string) => process.stdout.write(`${line}\n`));
  reportHcStatus(baseEnv, opts.cli, "working", opts.agentStatus);
  let prompt = "";
  let invocation: Invocation;
  let argv: string[];
  let cleanup: string | undefined;
  const resultFile = join(runDir(opts.runId, env), "result.txt");
  try {
    prompt = readFileSync(opts.promptFile, "utf8");
    mkdirSync(runDir(opts.runId, env), { recursive: true, mode: 0o700 });
    resetResult(resultFile);
    invocation = buildInvocation({ cli: opts.cli, cliSpec: opts.cliSpec, resume: opts.resume, sessionId: opts.cli === "claude" && !opts.resume ? randomUUID() : undefined, model: opts.model, effort: opts.effort, prompt, resultFile, role: opts.role, profile: opts.profile, briefFile: opts.briefFile, promptDir: join(runDir(opts.runId, env), "slim") }, { codexMap: opts.cli === "codex" ? loadCodexMap(env.HOME || homedir()) : undefined, codexProfileExists: (n) => codexProfileExists(n, env.HOME || homedir(), env.CODEX_HOME), env });
    cleanup = invocation.cleanup;
    argv = (opts.spawnArgv ?? safeSpawnArgv)(invocation.argv, { env });
  } catch (error) {
    if (cleanup) rmSync(cleanup, { recursive: true, force: true });
    const message = redactSecrets(error instanceof Error ? error.message : String(error));
    echo(message);
    if (opts.finalExit !== false) {
      appendEvent(opts.runId, { type: "exit", code: 2, outcome: "failed", tail: message }, env);
      reportHcStatus(baseEnv, opts.cli, "error", opts.agentStatus);
    }
    return { code: 2, outcome: "failed", output: message, result: "" };
  }
  const [bin, ...args] = argv as [string, ...string[]];
  const shownArgs = redactCommand(args).map((a) => (a.startsWith("-p=") ? "-p=<prompt>" : opts.cliSpec && a === prompt ? "<prompt>" : a));
  const timeoutMs = opts.timeoutMs ?? 1_800_000;
  const inactivityMs = opts.inactivityMs ?? 300_000;
  const grace = opts.graceMs ?? 3000;
  const startedAt = Date.now();

  return new Promise<WorkerReport>((resolve) => {
    const paneId = env.HERDR_PANE_ID?.trim() || undefined;
    const parent = env.HERDR_JEV_PARENT?.trim() || undefined;
    const parentRunId = env.HERDR_JEV_PARENT_RUN_ID?.trim() || undefined;
    const depthValue = Number(env.HERDR_JEV_DEPTH);
    const depth = env.HERDR_JEV_DEPTH?.trim() && Number.isInteger(depthValue) && depthValue >= 0 ? depthValue : undefined;
    const stateDir = (() => {
      try { return traceStateDir(env); } catch { return undefined; }
    })();
    const childEnv: NodeJS.ProcessEnv = { ...env, ...invocation.env };
    // Never share worker-run's own run ID with the child CLI so worker-run stays single-writer
    // on its events.jsonl while adapter hooks link their own run dir back via parentRunId.
    delete childEnv.HERDR_JEV_RUN_ID;
    if (stateDir) childEnv.HERDR_JEV_STATE_DIR = stateDir;
    const childParent = parent ?? paneId;
    if (childParent) childEnv.HERDR_JEV_PARENT = childParent;
    childEnv.HERDR_JEV_PARENT_RUN_ID = opts.runId;
    if (depth !== undefined) childEnv.HERDR_JEV_DEPTH = String(depth);

    const child = spawn(bin, args, { cwd: opts.cwd, detached: SPAWN_DETACHED, stdio: ["pipe", "pipe", "pipe"], env: childEnv, windowsHide: true });
    const pid = child.pid ?? 0;
    let finished = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: NodeJS.Signals) => killChildTree(child, signal, opts.killTree ? { killTree: opts.killTree } : {});
    // If the child survives the kill (or "close" never comes), still end the run, so it never stays "running".
    const escalate = () => {
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), grace);
      hardTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(null, null);
      }, grace + HARD_DEADLINE_MARGIN_MS);
    };
    let outcome: "done" | "failed" | "timeout" | "interrupted" = "failed";
    let outCount = 0;
    const tail: string[] = [];
    const raw: string[] = [];
    const terminal = terminalLineTracker();

    appendEvent(opts.runId, {
      type: "start",
      pid,
      pgid: pid,
      wrapperPid: process.pid,
      cli: opts.cli,
      model: opts.model,
      ...(account ? { account } : {}),
      effort: opts.effort ?? null,
      argv: [bin, ...shownArgs],
      cwd: opts.cwd ?? process.cwd(),
      ...(paneId ? { paneId } : {}),
      ...(parent ? { parent } : {}),
      ...(parentRunId ? { parentRunId } : {}),
      ...(depth !== undefined ? { depth } : {}),
      ...(invocation.sessionId ? { sessionId: invocation.sessionId } : {}),
      ...(invocation.resume ? { resume: invocation.resume } : {}),
    }, env);
    reportHerdr(env, opts.cli, "working", `${opts.cli} ${opts.model}`);

    let authKilled = false;
    const stop = (kind: "timeout" | "interrupted" | "auth") => {
      if (kind === "auth") {
        if (finished || authKilled) return;
        authKilled = true;
        escalate();
        return;
      }
      if (finished || outcome === "timeout" || outcome === "interrupted") return;
      outcome = kind;
      if (kind === "timeout") appendEvent(opts.runId, { type: "timeout", kind: stopKind }, env);
      escalate();
    };
    let stopKind = "absolute";

    const absolute = setTimeout(() => {
      stopKind = "absolute";
      stop("timeout");
    }, timeoutMs);
    let idle: ReturnType<typeof setTimeout>;
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        stopKind = "inactivity";
        stop("timeout");
      }, inactivityMs);
    };
    arm();

    let sessionSeen = Boolean(invocation.sessionId);
    let captureLines = 0;
    let captureMs = 0;
    let captureOff = false;
    const line = (rawLine: string, fromStdout = false) => {
      if (invocation.capture && !sessionSeen && !captureOff) {
        captureLines += 1;
        if (captureLines > CAPTURE_MAX_LINES) captureOff = true;
        const plain = rawLine.replace(ANSI_PATTERN, "");
        const cut = plain.slice(0, CAPTURE_MAX_CHARS);
        const began = performance.now();
        const found = captureOff ? undefined : invocation.capture.exec(cut)?.[1];
        captureMs += performance.now() - began;
        if (captureMs > CAPTURE_BUDGET_MS) captureOff = true;
        const captured = found && plain.length > CAPTURE_MAX_CHARS && cut.endsWith(found) ? undefined : found;
        if (captured && SAFE_SESSION.test(captured)) {
          sessionSeen = true;
          appendEvent(opts.runId, { type: "session", sessionId: captured }, env);
        }
      }
      const text = redactSecrets(rawLine).slice(0, MAX_LINE);
      echo(text);
      if (fromStdout) {
        raw.push(redactSecrets(rawLine));
        if (raw.length > RAW_LINES) raw.shift();
      }
      tail.push(text);
      terminal.note(text, fromStdout);
      if (opts.cli === "agy" && !authKilled && AGY_AUTH_EARLY.test(text)) stop("auth");
      if (tail.length > TAIL_LINES) tail.shift();
      if (outCount < MAX_OUT_EVENTS) {
        outCount += 1;
        appendEvent(opts.runId, { type: "out", line: text, ...(fromStdout ? {} : { stderr: true }) }, env);
      }
    };
    const splitter = (fromStdout: boolean) => {
      let buf = "";
      const decoder = new StringDecoder("utf8");
      const push = (text: string) => {
        buf += text;
        let at = buf.indexOf("\n");
        while (at >= 0) {
          line(buf.slice(0, at).replace(/\r$/, ""), fromStdout);
          buf = buf.slice(at + 1);
          at = buf.indexOf("\n");
        }
        if (buf.length > 8192) {
          line(buf, fromStdout);
          buf = "";
        }
      };
      return {
        write: (chunk: Buffer) => {
          arm();
          push(decoder.write(chunk));
        },
        flush: () => {
          push(decoder.end());
          if (buf) {
            line(buf.replace(/\r$/, ""), fromStdout);
            buf = "";
          }
        },
      };
    };
    const stdoutSplitter = splitter(true);
    const stderrSplitter = splitter(false);
    child.stdout.on("data", stdoutSplitter.write);
    child.stderr.on("data", stderrSplitter.write);

    const onSignal = (sig: NodeJS.Signals) => {
      appendEvent(opts.runId, { type: "interrupted", signal: sig }, env);
      stop("interrupted");
    };
    const handlers: [NodeJS.Signals, () => void][] = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((s) => [s, () => onSignal(s)]);
    for (const [s, h] of handlers) process.on(s, h);

    const finish = (code: number | null, signal: string | null) => {
      if (finished) return;
      stdoutSplitter.flush();
      stderrSplitter.flush();
      finished = true;
      clearTimeout(absolute);
      clearTimeout(idle);
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      kill("SIGKILL");
      if (invocation.cleanup) rmSync(invocation.cleanup, { recursive: true, force: true });
      for (const [s, h] of handlers) process.off(s, h);
      if (outcome === "failed" && code === 0 && !authKilled) outcome = "done";
      const exitCode = outcome === "timeout" ? 124 : outcome === "interrupted" ? 130 : authKilled ? 1 : code ?? 1;
      const joined = redactSecrets(tail.join("\n"));
      const result = outcome === "done" ? boundResult(collectResult(resultFile, raw)) : "";
      if (opts.finalExit !== false) {
        appendEvent(opts.runId, { type: "exit", code: exitCode, signal, outcome, tail: joined.length > TAIL_CHARS ? joined.slice(-TAIL_CHARS) : joined, ...(result ? { result } : {}) }, env);
        reportHerdr(env, opts.cli, outcome === "done" ? "done" : "blocked", `${outcome} (${exitCode})`);
        reportHcStatus(baseEnv, opts.cli, outcome === "done" && exitCode === 0 ? "idle" : "error", opts.agentStatus);
        if (outcome === "failed") recordFailedExit(opts, env, terminal.get());
        if (!opts.telemetryOwned && !opts.cliSpec) {
          emitWorkerTelemetry({
            runId: opts.runId,
            cli: opts.cli,
            model: opts.model,
            effort: opts.effort,
            cwd: opts.cwd,
            promptBytes: Buffer.byteLength(prompt, "utf8"),
            outcome,
            result,
            latencyMs: Date.now() - startedAt,
            env,
          });
        }
      }
      resolve({ code: exitCode, outcome, output: joined, result });
    };
    child.on("error", (error) => {
      line(`spawn failed: ${error.message}`);
      finish(127, null);
    });
    child.on("close", (code, signal) => finish(code, signal));

    child.stdin.on("error", () => undefined);
    if (invocation.stdin !== undefined) child.stdin.end(invocation.stdin);
    else child.stdin.end();
  });
}
