import { createProcessCommandAdapter, type RunCommand } from "./client.js";
import { builtinLaunchArgs } from "./launcher.js";
import { redactSecrets } from "./pane-text.js";

export type DecideMode = "yolo" | "permission";

export const DECIDE_MODES: readonly DecideMode[] = ["yolo", "permission"];

export type DecideSource = "flag" | "env" | "parent-argv" | "parent-screen" | "bypass-env" | "default";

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
const BYPASS_FOOTER = /bypass permissions on\b/i;
const TRUTHY = new Set(["1", "true", "on", "yes"]);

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

export function screenIndicatesBypass(text: string): boolean {
  return BYPASS_FOOTER.test(text);
}

function processArgvs(stdout: string): string[][] | null {
  try {
    const parsed = JSON.parse(stdout);
    const info = parsed?.result?.process_info ?? parsed?.process_info;
    const processes = info?.foreground_processes;
    if (!Array.isArray(processes)) return null;
    return processes.flatMap((item: any) => (Array.isArray(item?.argv) ? [item.argv.filter((arg: unknown): arg is string => typeof arg === "string")] : []));
  } catch {
    return null;
  }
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
  const info = await run([herdr, "pane", "process-info", "--pane", parentPane]);
  if (info.ok) {
    const argvs = processArgvs(info.stdout);
    if (argvs) {
      observed = true;
      if (argvs.some(argvIndicatesBypass)) return { bypass: true, source: "parent-argv" };
    }
  }
  const screen = await run([herdr, "agent", "read", parentPane, "--source", "visible", "--lines", "40"]);
  if (screen.ok) {
    observed = true;
    if (screenIndicatesBypass(screen.stdout)) return { bypass: true, source: "parent-screen" };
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
  if (probe.bypass === null && TRUTHY.has((env.HERDR_JEV_BYPASS ?? "").trim().toLowerCase())) return { mode: "yolo", source: "bypass-env" };
  return { mode: "permission", source: "default" };
}

export function summarizeObjective(prompt: string, limit = 500): string {
  const collapsed = redactSecrets(prompt).replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1)}…` : collapsed;
}
