import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { builtinLaunchArgs } from "./launcher.js";
import { ANSI_PATTERN, redactSecrets } from "./pane-text.js";

export type DecideMode = "yolo" | "permission";

export const DECIDE_MODES: readonly DecideMode[] = ["yolo", "permission"];

export type DecideSource = "flag" | "env" | "parent-argv" | "parent-screen" | "default";

export interface ResolvedDecideMode {
  mode: DecideMode;
  source: DecideSource;
}

export function parseDecideMode(value: unknown): DecideMode | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return DECIDE_MODES.find((mode) => mode === normalized);
}

export function assertDecideMode(value: unknown, label = "--decide"): DecideMode {
  const mode = parseDecideMode(value);
  if (!mode) throw new Error(`Invalid ${label}: yolo or permission required`);
  return mode;
}

const EXTRA_BYPASS_FLAGS: readonly string[] = ["--yolo", "--bypass-permissions"];
const BYPASS_PERMISSION_MODE = /^bypass(?:permissions)?$/i;
const FOOTER_LINES = 5;
const MODE_FOOTER = /^[\s│┃|]*(?:⏵⏵|⏸)\s/;
const BYPASS_FOOTER = /^[\s│┃|]*⏵⏵\s+bypass permissions on\b/i;
const DEFAULT_MODE_HINT = /\?\s*for\s+shortcuts/i;
const CLIENT_PROGRAMS: ReadonlySet<string> = new Set([
  "claude", "codex", "kimi", "kiro", "kiro-cli", "opencode", "agy", "antigravity", "cursor", "gemini",
]);
const RUNTIME_PROGRAMS: ReadonlySet<string> = new Set(["node", "bun", "deno", "python", "python3"]);

function bypassFlags(): Set<string> {
  return new Set([...Object.values(builtinLaunchArgs().bypass_args).flat(), ...EXTRA_BYPASS_FLAGS].filter((flag) => flag.startsWith("-")));
}

export function argvIndicatesBypass(argv: readonly string[]): boolean {
  const flags = bypassFlags();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (flags.has(arg)) return true;
    if (arg === "--permission-mode" && BYPASS_PERMISSION_MODE.test(argv[i + 1] ?? "")) return true;
    if (arg.startsWith("--permission-mode=") && BYPASS_PERMISSION_MODE.test(arg.slice("--permission-mode=".length))) return true;
  }
  return false;
}

export type FooterVerdict = "bypass" | "other" | "unreadable";

function footerLines(text: string): string[] {
  return text
    .replace(ANSI_PATTERN, "")
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[─━│┃╭╮╯╰┌┐└┘├┤┬┴┼═║╔╗╚╝\s]+$/.test(line))
    .slice(-FOOTER_LINES);
}

export function footerVerdict(text: string): FooterVerdict {
  const lines = footerLines(text);
  if (lines.some((line) => BYPASS_FOOTER.test(line))) return "bypass";
  if (lines.some((line) => MODE_FOOTER.test(line) || DEFAULT_MODE_HINT.test(line))) return "other";
  return "unreadable";
}

export function screenIndicatesBypass(text: string): boolean {
  return footerVerdict(text) === "bypass";
}

interface ForegroundProcess {
  pid: number | null;
  names: string[];
  argv: string[];
}

interface ProcessSnapshot {
  groupId: number | null;
  processes: ForegroundProcess[];
}

function baseName(value: unknown): string {
  return typeof value === "string" ? (value.split("/").pop() ?? "").replace(/\.(?:js|mjs|cjs|ts)$/i, "") : "";
}

function programNames(item: any, argv: readonly string[]): string[] {
  const names = [baseName(item?.name), baseName(argv[0])];
  if (RUNTIME_PROGRAMS.has(names[1] ?? "") || RUNTIME_PROGRAMS.has(names[0] ?? "")) {
    const script = argv.slice(1).find((arg) => !arg.startsWith("-"));
    if (script) names.push(baseName(script));
  }
  return names.filter(Boolean);
}

function processSnapshot(stdout: string): ProcessSnapshot | null {
  try {
    const parsed = JSON.parse(stdout);
    const info = parsed?.result?.process_info ?? parsed?.process_info;
    const processes = info?.foreground_processes;
    if (!Array.isArray(processes)) return null;
    const groupId = Number.isInteger(info?.foreground_process_group_id) ? (info.foreground_process_group_id as number) : null;
    return {
      groupId,
      processes: processes.map((item: any) => {
        const argv = Array.isArray(item?.argv) ? item.argv.filter((arg: unknown): arg is string => typeof arg === "string") : [];
        return { pid: Number.isInteger(item?.pid) ? (item.pid as number) : null, names: programNames(item, argv), argv };
      }),
    };
  } catch {
    return null;
  }
}

function clientNames(item: ForegroundProcess): string[] {
  return item.names.filter((name) => CLIENT_PROGRAMS.has(name));
}

export function findClientLeader(snapshot: ProcessSnapshot): ForegroundProcess | null {
  const clients = snapshot.processes.filter((item) => clientNames(item).length > 0);
  if (clients.length === 0) return null;
  if (snapshot.groupId !== null) {
    const leader = clients.find((item) => item.pid === snapshot.groupId);
    if (leader) return leader;
  }
  const programs = new Set(clients.map((item) => clientNames(item)[0]));
  return clients.length === 1 && programs.size === 1 ? clients[0]! : null;
}

export interface ParentBypassProbe {
  bypass: boolean | null;
  source?: "parent-argv" | "parent-screen";
}

export async function detectParentBypass(
  parentPane: string,
  run: RunCommand,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ParentBypassProbe> {
  const herdr = env.HERDR_BIN_PATH || "herdr";
  let observed = false;
  const screen = await run([herdr, "agent", "read", parentPane, "--source", "visible", "--lines", "40"]);
  if (screen.ok) {
    const verdict = footerVerdict(screen.stdout);
    if (verdict === "bypass") return { bypass: true, source: "parent-screen" };
    if (verdict === "other") return { bypass: false };
  }
  const info = await run([herdr, "pane", "process-info", "--pane", parentPane]);
  if (info.ok) {
    const snapshot = processSnapshot(info.stdout);
    if (snapshot) {
      observed = true;
      const leader = findClientLeader(snapshot);
      if (leader && argvIndicatesBypass(leader.argv)) return { bypass: true, source: "parent-argv" };
    }
  }
  return { bypass: observed ? false : null };
}

export async function resolveDecideMode(input: {
  explicit?: string;
  parentPane?: string;
  env?: NodeJS.ProcessEnv;
  run?: RunCommand;
}): Promise<ResolvedDecideMode> {
  const env = input.env ?? process.env;
  if (input.explicit !== undefined && input.explicit !== "") return { mode: assertDecideMode(input.explicit), source: "flag" };
  const fromEnv = env.HERDR_JEV_DECIDE?.trim();
  if (fromEnv) return { mode: assertDecideMode(fromEnv, "HERDR_JEV_DECIDE"), source: "env" };
  let probe: ParentBypassProbe = { bypass: null };
  if (input.parentPane) {
    try {
      probe = await detectParentBypass(input.parentPane, input.run ?? createProcessCommandAdapter({ env }), env);
    } catch {
      probe = { bypass: null };
    }
  }
  if (probe.bypass === true) return { mode: "yolo", source: probe.source ?? "parent-argv" };
  return { mode: "permission", source: "default" };
}

export function summarizeObjective(prompt: string, limit = 500): string {
  const collapsed = redactSecrets(prompt).replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
}
