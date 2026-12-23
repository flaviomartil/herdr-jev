import { homedir } from "node:os";
import { join } from "node:path";
import { loadEnvFile } from "../config/env-file.js";
import { isTestGuardActive } from "../herdr/state-dir.js";
import type { ClientKind } from "../types/index.js";
import type { SkillCard } from "./catalog.js";
import { openRouteDiskCache } from "./route-cache.js";
import { TurnRouter, isShortcut, type FullRouteResult, type RouteMode } from "./router.js";

const VALID_MODES: readonly RouteMode[] = ["off", "shadow", "active"];

export interface RouteTurnCliOptions {
  client: ClientKind;
  json: boolean;
  prompt: boolean;
  cold: boolean;
  prewarm: boolean;
  deadlineMs?: number;
  mode: RouteMode;
  record: boolean;
  skills?: Record<string, SkillCard>;
}

export type ParsedRouteTurnArgs =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "run"; turn: string; options: RouteTurnCliOptions };

export const ROUTE_TURN_HELP = [
  "Usage: herdr-jev route-turn [options] <turn>",
  "",
  "Route turn fast: pick model tier, effort, safe tools, delegation, and gated skill.",
  "",
  "Options:",
  "  -c, --client <client>  Source harness client (default: \"claude\")",
  "  -j, --json             Output raw JSON",
  "  --prompt               Show generated system prompt suffix (<skill_relevance>)",
  "  --cold                 Skip connection prewarming (default on one-shot CLI)",
  "  --prewarm              Prewarm TLS/HTTP connection before routing",
  "  --deadline <ms>        Override deadline in milliseconds",
  "  --mode <mode>          off | shadow | active (default: \"active\")",
  "  --record               Record value-free decision metadata in AI Harness",
  "  --skills <csv>         Comma-separated candidate skill names",
  "  -h, --help             Display help for command",
  "",
].join("\n");

export function parseSkillsCsv(raw: string): Record<string, SkillCard> {
  const out: Record<string, SkillCard> = {};
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (id.length > 0) {
      out[id] = { description: id };
    }
  }
  return out;
}

export function parseRouteTurnArgs(argv: readonly string[]): ParsedRouteTurnArgs {
  let client = "claude";
  let json = false;
  let prompt = false;
  let cold = false;
  let prewarm = false;
  let deadlineMs: number | undefined;
  let mode: RouteMode = "active";
  let record = false;
  let skills: Record<string, SkillCard> | undefined;
  const positional: string[] = [];

  const readValue = (flag: string, inline: string | undefined, nextIdx: number): { value: string; next: number } | { error: string } => {
    if (inline !== undefined) return { value: inline, next: nextIdx - 1 };
    if (nextIdx >= argv.length) return { error: `error: option '${flag}' argument missing` };
    return { value: argv[nextIdx]!, next: nextIdx };
  };

  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (positionalOnly) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    if (arg === "-j" || arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--prompt") {
      prompt = true;
      continue;
    }
    if (arg === "--cold") {
      cold = true;
      continue;
    }
    if (arg === "--prewarm") {
      prewarm = true;
      continue;
    }
    if (arg === "--record") {
      record = true;
      continue;
    }

    const eq = arg.indexOf("=");
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;

    if (flag === "-c" || flag === "--client") {
      const res = readValue(flag, inline, i + 1);
      if ("error" in res) return { kind: "error", message: res.error };
      client = res.value.trim().toLowerCase() || "claude";
      i = res.next;
      continue;
    }
    if (flag === "--deadline") {
      const res = readValue(flag, inline, i + 1);
      if ("error" in res) return { kind: "error", message: res.error };
      const parsed = Number.parseInt(res.value, 10);
      if (Number.isFinite(parsed) && parsed > 0) deadlineMs = parsed;
      i = res.next;
      continue;
    }
    if (flag === "--mode") {
      const res = readValue(flag, inline, i + 1);
      if ("error" in res) return { kind: "error", message: res.error };
      if (!VALID_MODES.includes(res.value as RouteMode)) {
        return { kind: "error", message: `error: option '--mode <mode>' argument '${res.value}' is invalid. Allowed choices are off, shadow, active.` };
      }
      mode = res.value as RouteMode;
      i = res.next;
      continue;
    }
    if (flag === "--skills") {
      const res = readValue(flag, inline, i + 1);
      if ("error" in res) return { kind: "error", message: res.error };
      const parsedSkills = parseSkillsCsv(res.value);
      if (Object.keys(parsedSkills).length > 0) skills = parsedSkills;
      i = res.next;
      continue;
    }
    if (arg.startsWith("-")) {
      return { kind: "error", message: `error: unknown option '${arg}'` };
    }
    positional.push(arg);
  }

  if (positional.length === 0) {
    return { kind: "error", message: "error: missing required argument 'turn'" };
  }

  return {
    kind: "run",
    turn: positional.join(" "),
    options: {
      client: client as ClientKind,
      json,
      prompt,
      cold,
      prewarm,
      deadlineMs,
      mode,
      record,
      skills,
    },
  };
}

export function loadRouteTurnEnv(): void {
  loadEnvFile(join(homedir(), ".config/herdr/.env"));
  if (!isTestGuardActive()) loadEnvFile(join(import.meta.dir, "../../.env"));
}

export const ROUTE_LATE_ENV = "HERDR_JEV_ROUTE_LATE";
export const ROUTE_WRITE_SETTLE_MS = 500;

async function routeWithRouter(turn: string, options: RouteTurnCliOptions): Promise<{ router: TurnRouter; result: FullRouteResult }> {
  const router = new TurnRouter({
    jevOptions: options.deadlineMs ? { deadlineMs: options.deadlineMs } : undefined,
    mode: options.mode,
    client: options.client,
    skills: options.skills,
    diskCache: options.mode === "off" ? null : openRouteDiskCache(),
  });

  if (options.prewarm && !options.cold && options.mode !== "off" && !isShortcut({ message: turn, client: options.client })) {
    await router.prewarm();
  }

  const result = await router.route({ message: turn, client: options.client });
  if (options.record || options.mode === "shadow") {
    try {
      const { harnessCommand } = await import("../harness/bridge.js");
      result.telemetry.recorded = harnessCommand<{ recorded: boolean }>(
        ["route-observation", "--input-json", JSON.stringify(result.observation)],
        1000,
      ).recorded;
    } catch {
      result.telemetry.recorded = false;
    }
  }
  return { router, result };
}

export async function executeRouteTurn(turn: string, options: RouteTurnCliOptions): Promise<FullRouteResult> {
  return (await routeWithRouter(turn, options)).result;
}

function flushStdout(text: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseRouteTurnArgs(argv);
  if (parsed.kind === "help") {
    process.stdout.write(ROUTE_TURN_HELP);
    return 0;
  }
  if (parsed.kind === "error") {
    process.stderr.write(`${parsed.message}\n`);
    return 1;
  }

  loadRouteTurnEnv();
  const { router, result } = await routeWithRouter(parsed.turn, parsed.options);
  const lateWait = process.env[ROUTE_LATE_ENV] === "1";

  if (parsed.options.json) {
    await flushStdout(`${JSON.stringify(result, null, 2)}\n`);
    await router.settleWrites(ROUTE_WRITE_SETTLE_MS);
    if (lateWait) await router.settleLate(router.deadlineMs);
    return 0;
  }

  const lines: string[] = [
    "",
    "=== Jev Turn Route Decision ===",
    `Turn   : "${parsed.turn}"`,
    `Source : ${result.telemetry.source.toUpperCase()} (${result.telemetry.totalMs.toFixed(1)}ms total, ${result.telemetry.jevMs.toFixed(1)}ms Jev)`,
    `Tier   : ${result.decision.tier.toUpperCase()} -> Model: ${result.decision.model}`,
    `Effort : ${result.decision.effort.toUpperCase()}`,
    `Tools  : [${result.decision.tools.join(", ") || "none"}]`,
    `Skill  : ${result.decision.skill ?? "none"} (gate: ${result.decision.gateScore.toFixed(2)})`,
    "Why    :",
    ...result.decision.why.map((w) => `  - ${w}`),
  ];

  if (parsed.options.prompt) {
    const { systemPromptParts } = await import("./prompt.js");
    const parts = systemPromptParts("SYSTEM_PROMPT_PREFIX_ROSTER", result.decision.skill, {}, result.decision.delegation);
    lines.push("", "=== Prompt Cache-Friendly Suffix ===", parts.suffix);
  }
  lines.push("");
  await flushStdout(`${lines.join("\n")}\n`);
  await router.settleWrites(ROUTE_WRITE_SETTLE_MS);
  if (lateWait) await router.settleLate(router.deadlineMs);
  return 0;
}
