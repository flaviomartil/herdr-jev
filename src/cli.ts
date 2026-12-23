#!/usr/bin/env bun
import { choice, noul, score } from "@typesafe-ai/sdk";
import { Command, Option } from "commander";
import { triageTaskWithJev, resolveTypeSafeApiKey, createDeterministicFallback } from "./triage/client.js";
import { detectCwdCapabilityTags, resolveCapabilityTags } from "./triage/mcp-profile.js";
import { planExecution } from "./pipelines/planner.js";
import { startMcpServer } from "./mcp/server.js";
import {

  launchStageInHerdr,
  applyWorkerProfile,
  buildAgentCommand,
  shouldSplitSubagents,
  runAgentInline,
  resolveSplitLayout,
  nativeStageEffort,
  listAllGridWorkers,
  filterWorkerClosePlan,
  closeWorkerPanes,
  registerWorkerRun,
  builtinLaunchArgs,
  type SplitDirectionOption,
} from "./herdr/launcher.js";
import {
  parseCrossHarnessConfig,
  availableDelegationClients,
  resolveDelegatedClient,
  type CrossHarnessConfig,
} from "./delegation/cross-harness.js";
import { resolveStageSpec } from "./pipelines/matrix.js";
import { resolveRoleMatrix } from "./pipelines/roles.js";
import { createHerdrClient, readHerdrObservedState } from "./herdr/client.js";
import { checkHarnessStatus, DELEGATION_INACTIVE, harnessCommand, harnessModelCatalog, isDelegationInactive, listHarnessRuns, readUsageQuota, resolveHarnessDelegation } from "./harness/bridge.js";
import { backendForObservation, backendForRun } from "./harness/backend/select.js";
import type { ExecutionBackend } from "./harness/backend/types.js";
import { detectVerifyCommand, formatReviewReport, runReview } from "./harness/review.js";
import { DEFAULT_PROVE_TIMEOUT_MS, formatProveReport, readCommandJson, runProve } from "./harness/prove.js";
import { exitAfterFlush, parsePipelineCouncilMode, parseReviewCouncilMode, renderReview, runCouncilCommand, startAutoCouncilAlongside, startCouncilAlongside, trackShutdownSignals, type CouncilAlongside, type ShutdownTracker } from "./council/command.js";
import { readRunObjective } from "./council/auto.js";
import { describeRun, refusedRun, runPipeline, resumePipeline, projectRun, withVerificationNotice } from "./orchestration/pipeline.js";
import { refreshStageHeartbeats } from "./orchestration/stage-events.js";
import { closeVerifiedModWorker, dispatchModTask, modVerifyCommand, probeModStage } from "./orchestration/mod.js";
import { resolveHerdrContext } from "./herdr/context.js";
import { resolvePeerStage, converseWithPeer } from "./herdr/peer.js";
import { executeStandupCommand } from "./herdr/standup.js";
import {
  loadBaseCatalog,
  loadUserOverrides,
  saveUserOverride,
  loadQuotaRecords,
  markModelExhausted,
  isModelExhausted,
  resetQuotas,
  resolveActiveModel,
} from "./config/catalog.js";
import { processNewModel, getKnownModels } from "./discovery/model-detector.js";
import {
  detectInstalledHarnesses,
  recommendConfiguration,
  formatHarnessTable,
  scanInstalledHarnesses,
  writeAutoConfigEnv,
} from "./discovery/harness-detector.js";
import { readClaudeUsageQuota, readCodexUsageHealth, resolveTierTarget } from "./config/quota-health.js";
import { cliModelFor } from "./delegation/pinned-targets.js";
import { Health } from "./failover/health.js";
import { buildRoutesOverview, renderRoutesText } from "./routing/routes-overview.js";
import { recordDelegationPreset } from "./delegation/presets.js";
import {
  listPins,
  loadModelsLocal,
  loadRoutingConfig,
  resolveModelAlias,
  setPin,
  unsetPin,
} from "./config/pins.js";
import type { ClientKind, ReasoningEffort, RoleKind } from "./types/index.js";
import { BASE_CLIENTS, loadClientAliases, resolveBaseClientKind } from "./config/aliases.js";
import { calibrateJevLatency } from "./triage/calibrator.js";
import { getGlobalJevClient, JevError } from "./triage/jev-client.js";
import { classifyPaneText, parseClassifyInput, readClassifyInput } from "./triage/pane-classifier.js";
import { openRouteDiskCache } from "./routing/route-cache.js";
import { TurnRouter, isShortcut, type RouteMode } from "./routing/router.js";
import { systemPromptParts } from "./routing/prompt.js";
import { readOverview } from "./herdr/overview.js";
import { runRadar } from "./herdr/radar.js";
import { buildDailyReport, formatDailyText, formatDailyMarkdown, writeDailyMarkdown } from "./herdr/daily.js";
import { buildAgentsViewDetailed, formatAgentsTable } from "./herdr/agents.js";
import { agentsPruneJson, applyAgentsPrune, describeAgentsPrune, planAgentsPrune } from "./herdr/agents-prune.js";
import { assertRunId, formatRunHistory, listRunHistory, mergeRunHistory } from "./orchestration/run-history.js";
import { parseListLimit, peerBroadcastFailed } from "./cli-support.js";
import { studio, studioEventPane } from "./herdr/studio.js";
import { HerdrWakeWatcher, type WakeEventHint } from "./herdr/event-watcher.js";
import { acquireFileLock, type FileLockHandle } from "./herdr/file-lock.js";
import { resolveHerdrSocketPath } from "./herdr/socket.js";
import { createHash } from "node:crypto";
import { resolveStateDir } from "./herdr/state-dir.js";
import {
  applyInteractiveOutcomeToPlan,
  buildProjectConfigFromPlan,
  compileClientCapabilityLaunch,
  formatShellFlagsSummary,
  loadProjectCapabilityConfig,
  resolveCapabilityPlan,
  runInteractiveCapabilityPicker,
  saveProjectCapabilityConfig,
  type ResolvedCapabilityPlan,
} from "./routing/capabilities-config.js";

interface CapabilityCliOptions {
  pick?: boolean;
  mcp?: string;
  mcpTags?: string;
  skills?: string;
  allMcps?: boolean;
  allSkills?: boolean;
  projectConfig?: boolean;
}

async function resolveCliCapabilitySelection(params: {
  query: string;
  cwd: string;
  client: ClientKind;
  options: CapabilityCliOptions;
}): Promise<{ plan: ResolvedCapabilityPlan | null; cancelled: boolean }> {
  const { query, cwd, client, options } = params;
  const hasExplicitFlags = Boolean(
    options.pick ||
      options.mcp !== undefined ||
      options.mcpTags !== undefined ||
      options.skills !== undefined ||
      options.allMcps ||
      options.allSkills,
  );
  const noProjectConfig = options.projectConfig === false;
  const hasProjectConfig = !noProjectConfig && Boolean(loadProjectCapabilityConfig(cwd));
  if (!hasExplicitFlags && !hasProjectConfig) {
    return { plan: null, cancelled: false };
  }

  let plan = await resolveCapabilityPlan({
    query,
    cwd,
    client,
    mcpCsv: options.mcp,
    mcpTagsCsv: options.mcpTags,
    skillsCsv: options.skills,
    allMcps: options.allMcps,
    allSkills: options.allSkills,
    noProjectConfig,
  });

  if (options.pick) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("--pick requires an interactive TTY (or pass --mcp / --skills / --all-mcps / --all-skills)");
    }
    const outcome = await runInteractiveCapabilityPicker(plan);
    if (outcome.cancelled) {
      return { plan: null, cancelled: true };
    }
    plan = applyInteractiveOutcomeToPlan(plan, outcome);
    if (outcome.saveRequested) {
      saveProjectCapabilityConfig(cwd, buildProjectConfigFromPlan(plan));
    }
  }

  return { plan, cancelled: false };
}
import { changeEffort } from "./herdr/effort.js";
import { historyCommand, previewSession, sessionPicker } from "./herdr/sessions.js";
import { watchPullRequest } from "./herdr/pr-watch.js";
import { recordPush } from "./herdr/radar-receipts.js";
import { reportProgress } from "./herdr/progress.js";
import { assertDecideMode, resolveDecideMode, summarizeObjective } from "./herdr/decide-mode.js";
import { ensureSupervisorRunning, parseTickSeconds, runSupervisor } from "./herdr/supervisor.js";

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { envFileKeys, loadEnvFile } from "./config/env-file.js";
import { isTestGuardActive } from "./herdr/state-dir.js";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

// Automatically load from ~/.config/herdr/.env and repo .env
loadEnvFile(join(homedir(), ".config/herdr/.env"));
if (!isTestGuardActive()) loadEnvFile(join(import.meta.dir, "../.env"));

import { registerReviewCommands } from "./orchestration/review-commands.js";
import { registerDelegationCommands } from "./delegation/commands.js";

const program = new Command();
registerReviewCommands(program);
registerDelegationCommands(program);
const packageVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

program
  .name("herdr-jev")
  .description("Jev-driven multi-model triage, cross-harness delegation, and Radar overview")
  .version(packageVersion)
  .addHelpText("after", '\nRun "herdr-jev commands" to list all internal and plumbing commands.\n');

function isDoneWakeHint(hint: WakeEventHint): boolean {
  if (hint.type !== "pane.agent_status_changed") return false;
  const raw = hint.raw as Record<string, any>;
  const data = (raw.data ?? raw.event ?? raw) as Record<string, any>;
  const status = data?.agent_status ?? data?.status ?? data?.agent?.agent_status;
  return status === "done" || status === undefined;
}

async function runStudioWakeWatcher(options: { pane?: string; debounceMs?: number; once?: boolean }): Promise<{ status: string; tracked: string[] }> {
  const debounceMs = Number.isFinite(options.debounceMs) ? Math.max(0, options.debounceMs!) : 2000;
  const targetFilter = options.pane;
  const socketScope = resolveHerdrSocketPath() ?? "default";
  const lockHash = createHash("sha256").update(socketScope).digest("hex").slice(0, 16);
  const lockPath = join(resolveStateDir(), `watch-events-${lockHash}.lock`);

  let lockHandle: FileLockHandle;
  try {
    lockHandle = await acquireFileLock(lockPath, { timeoutMs: 0 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ETIMEDOUT" || code === "EEXIST") {
      return { status: "already_running", tracked: [] };
    }
    throw err;
  }

  try {
    const triggerStudioForPane = async (paneId: string) => {
      if (!paneId || (targetFilter && paneId !== targetFilter)) return;
      try {
        await studio({ pane: paneId, event: true });
      } catch {
        // Keep the long-lived watcher alive if one pane fails or closes mid-turn.
      }
    };

    let resolveStop: ((status: string) => void) | null = null;
    const stopPromise = new Promise<string>((resolve) => {
      resolveStop = resolve;
    });

    const watcher = new HerdrWakeWatcher({
      debounceMs,
      onResync: async (snapshot) => {
        const root = (snapshot as Record<string, any> | null)?.snapshot ?? snapshot;
        const agents = Array.isArray((root as any)?.agents) ? (root as any).agents : [];
        for (const agent of agents) {
          if (agent?.agent_status === "done" && agent?.tokens?.jev_studio_enabled === "true" && typeof agent.pane_id === "string") {
            await triggerStudioForPane(agent.pane_id);
          }
        }
      },
      onWake: async (_keys, hints) => {
        const completionPanes = new Set<string>();
        for (const hint of hints) {
          if (hint.paneId && isDoneWakeHint(hint)) {
            completionPanes.add(hint.paneId);
          }
        }
        for (const paneId of completionPanes) {
          await triggerStudioForPane(paneId);
        }
      },
      onTerminalStop: (reason) => {
        resolveStop?.(reason || "stopped");
      },
    });

    const started = await watcher.start();
    if (!started.started) {
      return { status: started.reason || "unavailable", tracked: watcher.getTrackedPaneIds() };
    }
    if (options.once) {
      const tracked = watcher.getTrackedPaneIds();
      watcher.stop();
      return { status: "synced", tracked };
    }

    const finish = () => {
      watcher.stop();
      resolveStop?.("stopped");
    };
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);
    try {
      const stopReason = await stopPromise;
      return { status: stopReason, tracked: watcher.getTrackedPaneIds() };
    } finally {
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
    }
  } finally {
    lockHandle.release();
  }
}

program.command("studio", { hidden: true })
  .description("Keep the current agent with shell/files and automatic review on reported completion")
  .option("--pane <id>", "Existing source agent pane")
  .option("--review", "Open or reuse the review pane")
  .option("--off", "Disable automatic review for this source")
  .option("--event", "Handle the installed Herdr status event")
  .option("--watch", "Subscribe to Herdr wake-hint events and run debounced studio updates")
  .option("--debounce-ms <ms>", "Debounce window in milliseconds for --watch", "2000")
  .option("--once", "Perform initial snapshot sync and exit when using --watch")
  .action(async (options: { pane?: string; review?: boolean; off?: boolean; event?: boolean; watch?: boolean; debounceMs?: string; once?: boolean }) => {
    if (options.watch) {
      console.log(JSON.stringify(await runStudioWakeWatcher({
        pane: options.pane,
        debounceMs: options.debounceMs !== undefined ? Number(options.debounceMs) : 2000,
        once: options.once,
      })));
      return;
    }
    const eventPane = options.event ? studioEventPane(process.env.HERDR_PLUGIN_EVENT_JSON) : undefined;
    if (options.event && !eventPane) return;
    const context = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON || "{}");
    const pane = eventPane || options.pane || process.env.HERDR_JEV_SOURCE_PANE_ID || context.focused_pane_id || process.env.HERDR_PANE_ID;
    if (!pane) throw new Error("Select the source agent pane explicitly with --pane");
    console.log(JSON.stringify(await studio({ pane, review: options.review, event: options.event, disable: options.off })));
  });

program.command("watch-events", { hidden: true })
  .description("Subscribe to Herdr wake-hint events and trigger debounced studio updates")
  .option("--pane <id>", "Filter events to a single source pane")
  .option("--debounce-ms <ms>", "Debounce window in milliseconds", "2000")
  .option("--once", "Perform initial snapshot sync and exit")
  .action(async (options: { pane?: string; debounceMs?: string; once?: boolean }) => {
    console.log(JSON.stringify(await runStudioWakeWatcher({
      pane: options.pane,
      debounceMs: options.debounceMs !== undefined ? Number(options.debounceMs) : 2000,
      once: options.once,
    })));
  });

program.command("supervise", { hidden: true })
  .description("Watch supervised child peers and tell their parent when they stop, stall or finish")
  .option("--stall-minutes <n>", "Minutes of unchanged pane output while working before a stall notice (default 20 or HERDR_JEV_STALL_MINUTES)")
  .option("--debounce-ms <ms>", "Debounce window in milliseconds for Herdr status events", "1000")
  .option("--tick-seconds <n>", "Seconds between safety checks and stall comparisons (at least 5)", "60")
  .option("--once", "Run one check pass and exit")
  .action(async (options: { stallMinutes?: string; debounceMs: string; tickSeconds: string; once?: boolean }) => {
    const result = await runSupervisor({
      stallMinutes: options.stallMinutes !== undefined ? Number(options.stallMinutes) : undefined,
      debounceMs: Number(options.debounceMs),
      tickMs: parseTickSeconds(options.tickSeconds),
      once: options.once,
      log: (message) => console.error(`[herdr-jev supervise ${new Date().toISOString()}] ${message}`),
    });
    console.log(JSON.stringify(result));
  });

program.command("effort <pane> <level>", { hidden: true })
  .description("Change idle Codex effort in the same session, verifying the native footer")
  .action(async (pane: string, level: string) => { console.log(JSON.stringify(await changeEffort(pane, level))); });

const sessions = program.command("sessions", { hidden: true }).description("Search existing Harness history and focus or resume its source session");
sessions.command("pick")
  .option("--project <path>", "Project directory")
  .option("--search <text>", "Search session content")
  .option("--all", "Show all projects")
  .option("--json", "List sessions without opening the picker")
  .action(async (options: { project?: string; search?: string; all?: boolean; json?: boolean }) => {
    console.log(JSON.stringify(options.json ? await historyCommand(["list", "--no-index",
      ...(options.all ? [] : ["--project", options.project || process.cwd()]), ...(options.search ? ["--search", options.search] : [])]) : await sessionPicker(options)));
  });
sessions.command("preview <key>").option("--query-base64 <text>").action(async (key: string, opts) => {
  console.log(await previewSession(key, opts.queryBase64 ? Buffer.from(opts.queryBase64, "base64").toString() : undefined));
});

sessions.command("search <query>").option("--project <path>").option("--all").option("--json").option("--limit <count>", "1–200", "20")
  .action(async (query: string, opts) => {
    const { searchHistory, formatSearchHits } = await import("./orchestration/message-search.js");
    if (!/^(?:[1-9]\d?|1\d\d|200)$/.test(opts.limit)) throw new Error("Limit must be 1–200");
    const hits = searchHistory(query, { project: opts.all ? undefined : opts.project || process.cwd(), limit: Number(opts.limit) });
    console.log(opts.json ? JSON.stringify(hits) : formatSearchHits(hits));
  });

const pending = program.command("pending", { hidden: true }).description("Shared pending work with native source sessions in the Harness store");
pending.command("add <text>").requiredOption("--session <id>", "Verified origin session")
  .action(async (text: string, options: { session: string }) => {
    console.log(JSON.stringify(await historyCommand(["work-create", "--session", options.session, "--title", text])));
  });
pending.command("list").option("--project <path>").option("--all").option("--json")
  .action(async (options: { project?: string; all?: boolean; json?: boolean }) => {
    console.log(JSON.stringify(options.json ? await historyCommand(["work-list", ...(options.all ? [] : ["--project", options.project || process.cwd()])])
      : await sessionPicker({ ...options, pending: true })));
  });
pending.command("done <id>").action(async (id: string) => {
  console.log(JSON.stringify(await historyCommand(["work-state", "--work", id, "--status", "done"])));
});

program.command("report", { hidden: true })
  .description("Report activity from your own pane; attention events stay in the Harness inbox")
  .requiredOption("--activity <text>", "Current activity or question")
  .option("--pane <id>", "Caller pane; defaults to HERDR_PANE_ID")
  .option("--percent <number>", "Estimated progress from 0 to 100", Number)
  .option("--reason <reason>", "none, question, approval, error or review", "none")
  .option("--event <id>", "Stable event id; a new id represents a new occurrence")
  .action(async (options: { activity: string; pane?: string; percent?: number; reason: string; event?: string }) => {
    console.log(JSON.stringify(await reportProgress({ ...options, pane: options.pane || process.env.HERDR_PANE_ID || "" })));
  });

const inbox = program.command("inbox", { hidden: true }).description("Persistent attention events linked to their native source session");
inbox.command("add <text>").requiredOption("--session <id>", "Indexed origin session")
  .requiredOption("--event <id>", "Stable id for this occurrence")
  .option("--kind <kind>", "question, approval, error or review", "question")
  .action(async (text: string, options: { session: string; event: string; kind: string }) => {
    console.log(JSON.stringify(await historyCommand(["work-event", "--session", options.session, "--event", options.event,
      "--kind", options.kind, "--title", text])));
  });
inbox.command("list").option("--project <path>").option("--all").option("--status <status>", "open, done or all", "open")
  .action(async (options: { project?: string; all?: boolean; status: string }) => {
    console.log(JSON.stringify(await historyCommand(["work-list", "--events", "--status", options.status,
      ...(options.all ? [] : ["--project", options.project || process.cwd()])])));
  });
inbox.command("seen <id>").action(async (id: string) => { console.log(JSON.stringify(await historyCommand(["work-seen", "--work", id]))); });
inbox.command("done <id>").action(async (id: string) => { console.log(JSON.stringify(await historyCommand(["work-state", "--work", id, "--status", "done"]))); });
inbox.command("watch-pr <pull-request>")
  .description("Watch one GitHub pull request and send state changes to the Harness inbox")
  .requiredOption("--session <id>", "Indexed session that owns the inbox events")
  .option("--once", "Poll once and exit")
  .option("--interval <seconds>", "Seconds between polls", "90")
  .action(async (target: string, options: { session: string; once?: boolean; interval: string }) => {
    console.log(JSON.stringify(await watchPullRequest({
      target, session: options.session, once: options.once, intervalSeconds: Number(options.interval),
    })));
  });

inbox.command("record-push")
  .description("Record a push occurrence and reconcile the exact remote branch head")
  .requiredOption("--session <id>", "Indexed origin session")
  .requiredOption("--repo <owner/repository>", "GitHub repository containing the branch")
  .requiredOption("--branch <name>", "Exact branch name")
  .requiredOption("--sha <sha>", "Expected full commit SHA")
  .requiredOption("--event <id>", "Stable occurrence ID")
  .action(async (options: { session: string; repo: string; branch: string; sha: string; event: string }) => {
    console.log(JSON.stringify(await recordPush({ ...options, repository: options.repo })));
  });

async function runOverviewCommand(
  options: { json?: boolean; attention?: boolean; watch?: boolean; interactive?: boolean },
  defaultInteractive: boolean,
): Promise<void> {
  if (options.watch && options.json) throw new Error("Use --watch or --json, not both");
  const wantInteractive = options.interactive ?? defaultInteractive;
  if (wantInteractive && !options.json && !options.watch && !options.attention && process.stdin.isTTY && process.stdout.isTTY) {
    await runRadar();
    return;
  }
  do {
    const agents = (await readOverview()).filter((agent) => !options.attention || agent.attention !== "none");
    if (options.json) { console.log(JSON.stringify(agents)); return; }
    if (options.watch) process.stdout.write("\x1b[H\x1b[J");
    const marks: Record<string, string> = { working: "●", blocked: "?", done: "✓", idle: "○", unknown: "·" };
    for (const project of new Set(agents.map((agent) => agent.project))) {
      console.log(project);
      for (const agent of agents.filter((item) => item.project === project)) {
        console.log(`  ${marks[agent.state] ?? "·"} ${agent.state} · ${agent.pane} · ${agent.branch ?? "—"}${agent.run ? ` · ${agent.run}` : ""}`);
        console.log(`    ${agent.model ?? agent.agent} · ${agent.weekly ?? "quota unknown"}${agent.context ? ` · ${agent.context}` : ""}${agent.parent ? ` · ${agent.role} ← ${agent.parent}` : ""}`);
        if (agent.report) console.log(`    ${agent.report.percent === null ? "" : `~${agent.report.percent}% · `}${agent.report.activity} · reported${agent.attentionReason ? ` · ${agent.attentionReason}` : ""}`);
      }
    }
    if (!agents.length) console.log("No matching agents.");
    if (options.watch) await Bun.sleep(2000);
  } while (options.watch);
}

program
  .command("setup")
  .description("One-step setup: detect harnesses, install statusline, sync local models, and optionally schedule daily sync")
  .option("--calibrate", "Measure TypeSafe Jev latency and calibrate local deadline")
  .option("--schedule", "Install daily automatic model catalog sync schedule")
  .option("--backend <backend>", "Scheduler backend override: systemd, launchd, or crontab")
  .option("--dry-run", "Preview changes without modifying settings or local model files")
  .option("--no-statusline", "Skip installing statusLine for Claude Code / Antigravity CLI")
  .option("--no-sync", "Skip syncing local model catalog")
  .option("--offline", "Use deterministic offline classifier during model sync")
  .option("--json", "Output setup summary as JSON")
  .action(async (options: {
    calibrate?: boolean;
    schedule?: boolean;
    backend?: string;
    dryRun?: boolean;
    statusline?: boolean;
    sync?: boolean;
    offline?: boolean;
    json?: boolean;
  }) => {
    const dryRun = Boolean(options.dryRun);
    const harnesses = await detectInstalledHarnesses();
    const recommendation = recommendConfiguration(harnesses);

    let calibration: Awaited<ReturnType<typeof calibrateJevLatency>> | null = null;
    if (options.calibrate) {
      calibration = await calibrateJevLatency({ samples: 10, writeEnv: !dryRun });
    }

    const statusLineResults: Array<{ target: string; applied: boolean; changed: boolean; settingsPath: string; error?: string }> = [];
    if (options.statusline !== false) {
      const { installStatusLine } = await import("./statusline/install.js");
      const targets: Array<"claude" | "agy"> = [];
      if (harnesses.some((h) => h.client === "claude" && h.installed)) targets.push("claude");
      if (harnesses.some((h) => h.client === "antigravity" && h.installed)) targets.push("agy");
      for (const target of targets) {
        try {
          const res = installStatusLine({ target, dryRun });
          statusLineResults.push({
            target: res.target,
            applied: res.applied,
            changed: res.changed,
            settingsPath: res.settingsPath,
          });
        } catch (err) {
          statusLineResults.push({
            target,
            applied: false,
            changed: false,
            settingsPath: "",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    let syncReport: Awaited<ReturnType<typeof import("./discovery/model-sync.js").syncUserModels>> | null = null;
    if (options.sync !== false) {
      const { syncUserModels } = await import("./discovery/model-sync.js");
      syncReport = await syncUserModels({
        dryRun,
        offline: Boolean(options.offline || !resolveTypeSafeApiKey()),
      });
    }

    let scheduleResult: unknown = null;
    if (options.schedule) {
      const { detectSchedulerBackend, defaultSchedulerDeps, installModelsSyncSchedule } = await import("./scheduler/models-sync.js");
      const backend = options.backend as "systemd" | "launchd" | "crontab" | undefined;
      if (dryRun) {
        const deps = defaultSchedulerDeps();
        scheduleResult = {
          dryRun: true,
          backend: backend ?? detectSchedulerBackend(deps),
          installed: false,
          message: "Dry run: daily sync schedule was not modified.",
        };
      } else {
        const installed = installModelsSyncSchedule({ backend });
        if (!installed.ok) process.exitCode = 1;
        scheduleResult = installed;
      }
    }

    const delegationResult = (() => {
      try { return recordDelegationPreset(recommendation.healthyClients, { dryRun }); }
      catch (err) { return { preset: null, source: null, changed: false, applied: false, error: err instanceof Error ? err.message : String(err) }; }
    })();

    const pins = (() => {
      try { return listPins(); } catch { return []; }
    })();

    const summary = {
      dryRun,
      harnesses: harnesses.map((h) => ({ client: h.client, installed: h.installed, healthy: h.healthy, quotaStatus: h.quotaStatus })),
      recommendation: { crossHarness: recommendation.crossHarness, summary: recommendation.summary },
      ...(calibration ? { calibration } : {}),
      delegation: delegationResult,
      statusLine: statusLineResults,
      ...(syncReport ? {
        modelsSync: {
          status: syncReport.status,
          applied: syncReport.applied,
          modelsLocalPath: syncReport.modelsLocalPath,
          liveClients: syncReport.discoveries.filter((d) => d.ok).map((d) => ({ client: d.client, count: d.ids.length })),
          newlyClassified: syncReport.newlyClassified.length,
          stalePins: syncReport.stalePins,
          staleCodexProfiles: syncReport.staleCodexProfiles,
        },
      } : {}),
      ...(scheduleResult ? { schedule: scheduleResult } : {}),
      pins,
    };

    if (options.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const installedNames = harnesses.filter((h) => h.installed).map((h) => `${h.client}(${h.quotaStatus})`);
    console.log(`=== Herdr-Jev Setup${dryRun ? " (dry run)" : ""} ===`);
    console.log(`Harnesses: ${installedNames.length ? installedNames.join(", ") : "none detected"}`);
    console.log(`Cross-Harness: ${recommendation.summary}`);
    console.log(`Delegation: ${delegationResult.error ? `error (${delegationResult.error})` : delegationResult.preset
      ? `${delegationResult.preset} (${delegationResult.source}${delegationResult.source === "setup" ? `, ${delegationResult.applied ? "updated" : delegationResult.changed ? "would update" : "up to date"}` : ""})`
      : "skipped (no healthy harness detected)"}`);
    if (statusLineResults.length) {
      const slSummary = statusLineResults
        .map((r) => (r.error ? `${r.target}: error (${r.error})` : `${r.target}: ${r.applied ? "updated" : r.changed ? "would update" : "up to date"}`))
        .join(", ");
      console.log(`StatusLine: ${slSummary}`);
    } else if (options.statusline !== false) {
      console.log("StatusLine: skipped (no Claude Code or Antigravity CLI detected)");
    }
    if (syncReport) {
      const synced = syncReport.discoveries.filter((d) => d.ok).map((d) => `${d.client}:${d.ids.length}`).join(", ");
      console.log(`Local Models: ${synced || "none discovered"} -> ${syncReport.modelsLocalPath} (new: ${syncReport.newlyClassified.length})`);
      if (syncReport.stalePins.length) {
        console.log(`Stale Pins: ${syncReport.stalePins.map((p) => `${p.key}=${p.client}/${p.model}`).join(", ")}`);
      }
    }
    if (scheduleResult && typeof scheduleResult === "object") {
      console.log(`Daily Sync Schedule: ${(scheduleResult as { message?: string }).message ?? "configured"}`);
    }
    console.log(`Active Pins: ${pins.length ? pins.map((p) => `${p.key}->${p.pin.client}/${p.pin.model}`).join(", ") : "none"}`);
  });

program
  .command("radar")
  .description("Open interactive Jev Radar side pane (or overview snapshot when piped)")
  .option("--json", "Output compact JSON")
  .option("--attention", "Show agents waiting for input or review")
  .option("--watch", "Refresh the dashboard every two seconds")
  .option("--interactive", "Force interactive Radar mode when attached to a TTY")
  .action(async (options: { json?: boolean; attention?: boolean; watch?: boolean; interactive?: boolean }) => {
    await runOverviewCommand(options, true);
  });

program
  .command("overview", { hidden: true })
  .description("Live project, branch, agent and quota overview without model calls")
  .option("--json", "Output compact JSON")
  .option("--attention", "Show agents waiting for input or review")
  .option("--watch", "Refresh the dashboard every two seconds")
  .option("--interactive", "Open the interactive Radar in a terminal")
  .action(async (options: { json?: boolean; attention?: boolean; watch?: boolean; interactive?: boolean }) => {
    await runOverviewCommand(options, false);
  });

const agentsCommand = program
  .command("agents", { hidden: true })
  .description("Show tracked swarm agents grouped by project with live state, git change counts, and run history")
  .option("--caller <pane>", "Caller pane ID")
  .option("--all", "Show agents for all callers, including records proven dead or stale")
  .option("--json", "Output compact JSON")
  .option("--with-hidden", "With --json, output {groups, hidden: {total, dead, stale}} instead of the bare groups array")
  .action(async (options: { caller?: string; all?: boolean; json?: boolean; withHidden?: boolean }) => {
    const callerPaneId = options.all ? undefined : (options.caller ?? process.env.HERDR_PANE_ID);
    const { groups, hiddenDead, hiddenStale } = await buildAgentsViewDetailed(callerPaneId, { showAll: !!options.all });
    if (options.json) {
      console.log(JSON.stringify(options.withHidden ? { groups, hidden: { total: hiddenDead + hiddenStale, dead: hiddenDead, stale: hiddenStale } } : groups));
      return;
    }
    console.log(formatAgentsTable(groups));
    const hidden = hiddenDead + hiddenStale;
    if (hidden > 0) {
      const parts = [...(hiddenDead > 0 ? [`${hiddenDead} proven dead`] : []), ...(hiddenStale > 0 ? [`${hiddenStale} stale`] : [])];
      console.log(`\n${hidden} hidden (${parts.join(", ")}) · agents --all shows them`);
    }
  });

agentsCommand
  .command("prune")
  .description("Remove tracked worker records proven dead (their Herdr server is gone and their pane does not exist). Dry run unless --apply")
  .option("--apply", "Remove the records instead of only listing them")
  .option("--dry-run", "List what would be removed without changing anything (default)")
  .option("--json", "Output JSON")
  .action(async (_options: unknown, command: Command) => {
    const options = command.optsWithGlobals<{ apply?: boolean; dryRun?: boolean; json?: boolean }>();
    if (options.apply && options.dryRun) {
      console.error("agents prune: --apply and --dry-run cannot be combined");
      process.exitCode = 2;
      return;
    }
    const plan = await planAgentsPrune();
    const result = options.apply ? applyAgentsPrune(plan) : undefined;
    console.log(options.json ? JSON.stringify(agentsPruneJson(plan, result)) : describeAgentsPrune(plan, result));
    if (result && result.failures.length > 0) process.exitCode = 1;
  });

const stateCommand = program.command("state", { hidden: true }).description("Inspect and trim the herdr-jev state directory");

stateCommand
  .command("prune")
  .description("Remove old run directories, unheld empty peer locks, dead dispatch locks and expire stale pending reviews. Dry run unless --apply")
  .option("--apply", "Remove the listed entries instead of only listing them")
  .option("--dry-run", "List what would be removed without changing anything (default)")
  .option("--json", "Output JSON")
  .action(async (_options: unknown, command: Command) => {
    const options = command.optsWithGlobals<{ apply?: boolean; dryRun?: boolean; json?: boolean }>();
    if (options.apply && options.dryRun) {
      console.error("state prune: --apply and --dry-run cannot be combined");
      process.exitCode = 2;
      return;
    }
    const { describeStatePrune, pruneState } = await import("./herdr/state-prune.js");
    try {
      const report = pruneState({ apply: Boolean(options.apply) });
      console.log(options.json ? JSON.stringify(report) : describeStatePrune(report));
      if (report.failures.length > 0) process.exitCode = 1;
    } catch (error) {
      console.error(`state prune: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

program
  .command("status")
  .description("Unified daily overview: active crew, quota health, pinned routes, and daily model sync status")
  .option("--json", "Output status summary as JSON")
  .action(async (options: { json?: boolean }) => {
    const apiKey = resolveTypeSafeApiKey();
    const isHerdr = process.env.HERDR_ENV === "1";
    const harness = checkHarnessStatus();
    const splitSubagents = shouldSplitSubagents();
    const splitDir = (process.env.HERDR_JEV_SPLIT_DIRECTION || "auto").toLowerCase();
    const crossConfig = parseCrossHarnessConfig();
    const activeQuotas = loadQuotaRecords();

    let activeRuns = 0;
    try {
      const { loadHudState } = await import("./hud/state.js");
      const hud = loadHudState();
      activeRuns = hud.agents.runs.filter((r) => r.state === "running").length;
    } catch {
      activeRuns = 0;
    }

    const pins = (() => {
      try { return listPins(); } catch { return []; }
    })();
    const localCatalog = (() => {
      try { return loadModelsLocal(); } catch { return null; }
    })();
    const scheduleStatus = await (async () => {
      if (isTestGuardActive()) {
        return { backend: "crontab" as const, installed: false, active: false, schedule: "daily", paths: [] as string[], detail: "skipped under test guard" };
      }
      try {
        const { getModelsSyncScheduleStatus } = await import("./scheduler/models-sync.js");
        return getModelsSyncScheduleStatus();
      } catch {
        return { backend: "crontab" as const, installed: false, active: false, schedule: "daily", paths: [] as string[], detail: "unavailable" };
      }
    })();

    if (options.json) {
      console.log(JSON.stringify({
        typeSafeApiKey: Boolean(apiKey),
        herdrEnv: isHerdr,
        harness,
        subagentMode: splitSubagents && isHerdr ? "split" : "inline",
        splitDirection: splitDir,
        crossHarness: crossConfig,
        activeRuns,
        exhaustedQuotas: activeQuotas,
        pins,
        localModelsUpdatedAt: localCatalog?.updatedAt ?? null,
        stalePins: localCatalog?.stalePins ?? [],
        dailySyncSchedule: scheduleStatus,
      }, null, 2));
      return;
    }

    const useColor = process.env.NO_COLOR === undefined
      && (Boolean(process.stdout.isTTY) || (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0"));
    const paint = (code: string, text: string) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
    const tones = {
      accent: "1;38;5;80",
      ok: "38;5;114",
      warn: "1;38;5;221",
      text: "38;5;252",
      muted: "38;5;248",
      rule: "38;5;243",
    };
    const dot = paint(tones.rule, " · ");
    const row = (label: string, value: string) => `${paint(tones.muted, label.padEnd(24))}  ${value}`;
    const flatSchedule = scheduleStatus.schedule.replace(/\s*\(([^)]+)\)/g, ", $1").trim();

    console.log(paint(tones.accent, "◈ Herdr-Jev Status"));
    console.log(paint(tones.rule, "─".repeat(64)));
    console.log(row(
      "TypeSafe API Key",
      apiKey
        ? `${paint(tones.ok, "Active")}${dot}${paint(tones.muted, "env/vault")}`
        : `${paint(tones.warn, "Fallback")}${dot}${paint(tones.muted, "deterministic local")}`,
    ));
    console.log(row(
      "Herdr Environment",
      isHerdr
        ? `${paint(tones.ok, "Active")}${dot}${paint(tones.muted, "inside Herdr pane")}`
        : `${paint(tones.text, "Standalone")}${dot}${paint(tones.muted, "outside Herdr")}`,
    ));
    console.log(row(
      "AI-Harness Core",
      harness.available
        ? `${paint(tones.ok, "Connected")}${dot}${paint(tones.muted, harness.harnessPath)}`
        : paint(tones.muted, "Not detected"),
    ));
    console.log(row(
      "Subagent Mode",
      splitSubagents && isHerdr
        ? `${paint(tones.text, "Split Pane")}${dot}${paint(tones.muted, "side-by-side in Herdr")}`
        : `${paint(tones.text, "Inline Native")}${dot}${paint(tones.muted, "live visible execution")}`,
    ));
    console.log(row(
      "Split Direction",
      splitDir === "auto"
        ? `${paint(tones.text, "Auto")}${dot}${paint(tones.muted, "role-based layout")}`
        : paint(tones.text, splitDir.toUpperCase()),
    ));
    console.log(row(
      "Cross-Harness Delegation",
      crossConfig.mode === "disabled"
        ? `${paint(tones.muted, "Disabled")}${dot}${paint(tones.muted, "self-only")}`
        : crossConfig.mode === "auto"
          ? `${paint(tones.ok, "Auto")}${dot}${paint(tones.muted, "Jev dynamic delegation")}`
          : `${paint(tones.ok, "Mapped")}${dot}${paint(tones.muted, "peering matrix")}`,
    ));
    console.log(row(
      "Active Crew Runs",
      activeRuns > 0 ? paint(tones.ok, `${activeRuns} active`) : paint(tones.muted, "0"),
    ));
    console.log(row(
      "Exhausted Quotas",
      activeQuotas.length === 0
        ? paint(tones.muted, "None recorded")
        : paint(tones.warn, activeQuotas.map((q) => `${q.client}:${q.model}`).join(", ")),
    ));
    console.log(row(
      "Pinned Routes",
      pins.length === 0
        ? paint(tones.muted, "None")
        : pins.map((p) => `${paint(tones.text, `${p.key} -> ${p.pin.client}/${p.pin.model}`)}${p.pin.effort ? `${dot}${paint(tones.muted, p.pin.effort)}` : ""}`).join(", "),
    ));
    console.log(row(
      "Local Model Sync",
      localCatalog?.updatedAt
        ? `${paint(tones.ok, "Updated")}${dot}${paint(tones.muted, localCatalog.updatedAt)}`
        : `${paint(tones.warn, "Not synced")}${dot}${paint(tones.muted, "run: herdr-jev models sync")}`,
    ));
    if (localCatalog?.stalePins?.length) {
      console.log(row(
        "Stale Pin Warnings",
        paint(tones.warn, localCatalog.stalePins.map((p) => `${p.key} · ${p.client}/${p.model}`).join(", ")),
      ));
    }
    console.log(row(
      "Daily Sync Schedule",
      scheduleStatus.installed
        ? `${paint(scheduleStatus.active ? tones.ok : tones.warn, scheduleStatus.active ? "Active" : "Installed")}${dot}${paint(tones.muted, `${scheduleStatus.backend} · ${flatSchedule}`)}`
        : `${paint(tones.muted, "Not scheduled")}${dot}${paint(tones.muted, scheduleStatus.backend)}`,
    ));
  });

program
  .command("routes")
  .description("What you have and what each role will use right now: providers, accounts, usage, locks and fallbacks")
  .option("--json", "Output the overview as JSON")
  .option("--client <client>", "Source client the roles are resolved from", "claude")
  .action((options: { json?: boolean; client: string }) => {
    const harnesses = scanInstalledHarnesses().map(({ client, installed }) => ({ client, installed }));
    const installedClients = harnesses.filter((harness) => harness.installed).map((harness) => harness.client);
    const now = Date.now();
    const healthEnv = process.env;
    const lockouts = isTestGuardActive() && !healthEnv.HERDR_JEV_HEALTH_DIR && !healthEnv.XDG_STATE_HOME
      ? {}
      : (() => { try { return new Health().read().lockouts; } catch { return {}; } })();
    const overview = buildRoutesOverview({
      source: options.client,
      now,
      harnesses,
      accounts: loadRoutingConfig().accounts,
      lockouts,
      quotaRecords: loadQuotaRecords(),
      usage: (client, account) => (client === "claude" ? readClaudeUsageQuota({ account, now: () => now }) : readCodexUsageHealth({ account, now: () => now })),
      resolveRole: (role) => resolveTierTarget(options.client, role, { installedClients: installedClients.length > 0 ? installedClients : undefined, now: () => now }),
      cliModel: cliModelFor,
    });
    if (options.json) {
      console.log(JSON.stringify(overview, null, 2));
      return;
    }
    const useColor = process.env.NO_COLOR === undefined
      && (Boolean(process.stdout.isTTY) || (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0"));
    console.log(renderRoutesText(overview, { color: useColor }));
  });

const pinCommand = program
  .command("pin")
  .description("Pin specific target client/model routes per source tier (stored in ~/.config/herdr-jev/routing.json)");

pinCommand
  .command("set <sourceTier> <targetModel>")
  .description("Pin a source tier (e.g. claude.implementer) to a target client/model (e.g. codex/luna)")
  .option("--effort <effort>", "Preferred effort: standard, high, xhigh, or max")
  .option("--fallback <mode>", "Fallback policy when exhausted: auto or strict", "auto")
  .option("--json", "Print updated pin as JSON")
  .action((sourceTier: string, targetModel: string, options: { effort?: string; fallback?: string; json?: boolean }) => {
    const slash = targetModel.indexOf("/");
    if (slash <= 0 || slash === targetModel.length - 1) {
      console.error('Invalid target format. Expected <client>/<model> (e.g. codex/luna or codex/gpt-6-luna).');
      process.exitCode = 1;
      return;
    }
    const targetClient = targetModel.slice(0, slash).trim().toLowerCase() as ClientKind;
    const rawModel = targetModel.slice(slash + 1).trim();
    const fallback = options.fallback === "strict" ? "strict" : options.fallback === "auto" || !options.fallback ? "auto" : null;
    if (!fallback) {
      console.error(`Invalid --fallback "${options.fallback}". Expected auto or strict.`);
      process.exitCode = 1;
      return;
    }
    try {
      const updated = setPin(sourceTier, {
        client: targetClient,
        model: rawModel,
        ...(options.effort ? { effort: options.effort as ReasoningEffort } : {}),
        fallback,
      });
      const resolvedKey = Object.keys(updated.pins).find((k) => k === sourceTier.trim().toLowerCase().replace(":", "."))
        ?? sourceTier.trim().toLowerCase();
      const saved = updated.pins[resolvedKey];
      if (options.json) {
        console.log(JSON.stringify({ key: resolvedKey, pin: saved, config: updated }, null, 2));
        return;
      }
      console.log(`Pinned ${resolvedKey} -> ${saved?.client}/${saved?.model}${saved?.effort ? ` (${saved.effort})` : ""} [fallback: ${saved?.fallback ?? "auto"}]`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

pinCommand
  .command("list")
  .description("List all active cross-harness model pins")
  .option("--json", "Output pins as JSON")
  .action((options: { json?: boolean }) => {
    const pins = listPins();
    if (options.json) {
      console.log(JSON.stringify({ pins, config: loadRoutingConfig() }, null, 2));
      return;
    }
    if (!pins.length) {
      console.log("No active model pins. Set one with: herdr-jev pin set claude.implementer codex/luna --effort xhigh");
      return;
    }
    for (const { key, pin } of pins) {
      const resolved = resolveModelAlias(pin.client, pin.model);
      const aliasNote = resolved !== pin.model ? ` (resolves to ${resolved})` : "";
      console.log(`${key.padEnd(22)} -> ${pin.client}/${pin.model}${aliasNote}${pin.effort ? ` · ${pin.effort}` : ""} · fallback:${pin.fallback ?? "auto"}`);
    }
  });

pinCommand
  .command("unset <sourceTier>")
  .description("Remove a pinned route for a source tier")
  .option("--json", "Output updated routing config as JSON")
  .action((sourceTier: string, options: { json?: boolean }) => {
    try {
      const updated = unsetPin(sourceTier);
      if (options.json) {
        console.log(JSON.stringify({ removed: sourceTier, config: updated }, null, 2));
        return;
      }
      console.log(`Removed pin for ${sourceTier}.`);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });

program
  .command("detect", { hidden: true })
  .description("Detect installed agent harnesses, probe model quotas, and optionally auto-configure environment")
  .option("-j, --json", "Output raw JSON")
  .option("-w, --write-env [path]", "Write or update .env file with recommended configuration (default: ~/.config/herdr/.env)")
  .option("-a, --auto-config", "Automatically configure ~/.config/herdr/.env based on detected healthy harnesses")
  .action(async (options: { json?: boolean; writeEnv?: boolean | string; autoConfig?: boolean }) => {
    const harnesses = await detectInstalledHarnesses();
    const recommendation = recommendConfiguration(harnesses);

    if (options.json) {
      console.log(JSON.stringify({ harnesses, recommendation }, null, 2));
      return;
    }

    console.log("\n=== Detected AI Harnesses & Model Quotas ===");
    console.log(formatHarnessTable(harnesses));
    console.log(`\nRecommendation: ${recommendation.summary}`);
    console.log(`  HERDR_JEV_CROSS_HARNESS="${recommendation.crossHarness}"`);
    console.log(`  HERDR_JEV_SPLIT_SUBAGENTS="${recommendation.splitSubagents}"`);
    console.log(`  HERDR_JEV_SPLIT_DIRECTION="${recommendation.splitDirection}"`);
    console.log(`  HERDR_JEV_ALLOW_ALIASES="${recommendation.allowAliases}"\n`);

    if (options.autoConfig || options.writeEnv) {
      const target = typeof options.writeEnv === "string" ? options.writeEnv : join(homedir(), ".config/herdr/.env");
      mkdirSync(dirname(resolve(target)), { recursive: true });
      writeAutoConfigEnv(target, recommendation);
      console.log(`Successfully updated ${target} with recommended configuration.`);
    }
  });

program
  .command("triage <task>", { hidden: true })
  .description("Classify task complexity, research requirement, and effort via TypeSafe Jev System One")
  .option("-j, --json", "Output raw JSON")
  .action(async (task: string, options: { json?: boolean }) => {
    const decision = await triageTaskWithJev(task);
    if (options.json) {
      console.log(JSON.stringify(decision, null, 2));
      return;
    }

    console.log("\n=== TypeSafe Jev Triage Result ===");
    console.log(`Task: "${task}"`);
    console.log(`Complexity: ${decision.complexity.toUpperCase()} (confidence: ${(decision.confidence * 100).toFixed(1)}%)`);
    console.log(`Needs Research Subagent: ${decision.needsResearch ? "YES (spawn research subagent)" : "NO (direct execution)"}`);
    console.log(`Reasoning Effort: ${decision.effort.toUpperCase()}`);
    console.log(`Recommended Pipeline: ${decision.recommendedPipeline === "triad" ? "TRIAD (Advisor -> Implementer -> Reviewer)" : "DIRECT (Implementer)"}`);
    console.log(`Latency: ${decision.latencyMs}ms\n`);
  });

program
  .command("mcp-profile", { hidden: true })
  .description("Derive abstract MCP capability tags from a task and working directory; Jev triage unless --offline")
  .option("--task <text>", "Task text classified by Jev triage and keyword rules")
  .option("--cwd <dir>", "Working directory whose top-level markers add tags", process.cwd())
  .option("--offline", "Skip the Jev call and use the deterministic triage fallback")
  .option("--json", "Output JSON")
  .action(async (options: { task?: string; cwd: string; offline?: boolean; json?: boolean }) => {
    const task = options.task?.trim() || undefined;
    const decision = task
      ? options.offline ? createDeterministicFallback(task, "offline", 0) : await triageTaskWithJev(task)
      : undefined;
    const tags = resolveCapabilityTags({ task, decision, cwdTags: detectCwdCapabilityTags(resolve(options.cwd)) });
    if (options.json) {
      console.log(JSON.stringify({ tags, triage: decision ? { complexity: decision.complexity, effort: decision.effort,
        needsResearch: decision.needsResearch, fallback: decision.rawAnswers.fallback === true } : null }));
      return;
    }
    console.log(tags.join(","));
  });

program
  .command("plan <task>", { hidden: true })
  .description("Generate multi-model execution plan for target client")
  .option("-c, --client <client>", "Target client; defaults to the source pane's agent")
  .option("--source-pane <id>", "Advisor pane supplying exact session context")
  .option("-t, --triad", "Force full triad pipeline")
  .option("--model <id>", "Exact current advisor model ID")
  .option("--available-models <ids>", "Verified available exact model IDs, comma-separated")
  .option("--cross-harness <mode>", "Cross-harness delegation mode: disabled, auto, or peer mapping")
  .option("-j, --json", "Output raw JSON")
  .action(async (task: string, options: { client?: string; sourcePane?: string; triad?: boolean; crossHarness?: string; json?: boolean; model?: string; availableModels?: string }) => {
    const context = await resolveHerdrContext({ client: options.client, model: options.model,
      availableModels: options.availableModels?.split(",").filter(Boolean), sourcePaneId: options.sourcePane });
    const client = context.client as ClientKind;
    const triage = await triageTaskWithJev(task);
    const crossConfig = options.crossHarness ? parseCrossHarnessConfig(options.crossHarness) : undefined;
    const plan = planExecution(task, client, triage, { forceTriad: options.triad, crossHarness: crossConfig,
      delegation: context.delegation, requestDelegation: true });

    if (options.json) {
      console.log(JSON.stringify(plan, null, 2));
      return;
    }

    console.log("\n=== Execution Plan ===");
    console.log(`Root Client: ${plan.client.toUpperCase()}`);
    console.log(`Triage: ${plan.triage.complexity.toUpperCase()} (effort: ${plan.triage.effort}, research: ${plan.spawnResearchSubagent})`);
    console.log(`Harness: ${JSON.stringify(plan.delegation)}`);
    console.log(`Executable stages: ${plan.executionStages?.map((stage) => `${stage.role}:${stage.client ?? plan.client}/${stage.model}`).join(", ") || "direct in current session"}`);
    if (plan.consultStage) console.log(`Consult first (read-only, advisor decides): ${plan.consultStage.client ?? plan.client}/${plan.consultStage.model} (effort: ${plan.consultStage.effort})`);
    console.log(`Advisory stages (${plan.stages.length}, not launch authorization):`);
    plan.stages.forEach((stage, idx) => {
      const stageClient = (stage.client ?? plan.client).toUpperCase();
      console.log(`  [Stage ${idx + 1}] ${stage.role.toUpperCase()}: ${stageClient}/${stage.model} (${stage.description})`);
    });
    console.log(`Research Subagent: ${plan.spawnResearchSubagent ? "Enabled" : "Disabled"}`);
    console.log(`Auto-Improvement Hook: ${plan.autoImprovement ? "Enabled" : "Disabled"}\n`);
  });

program
  .command("delegation-plan", { hidden: true })
  .description("Print the AI Harness delegation decision, including any read-only consult stage, without triage or launch")
  .requiredOption("-c, --client <client>", "Advisor client")
  .option("--model <id>", "Exact current advisor model ID")
  .option("--available-models <ids>", "Verified available exact model IDs, comma-separated")
  .option("--complexity <level>", "Task complexity: trivial, routine, moderate or architectural")
  .option("--effort <level>", "Requested effort: standard, high or xhigh")
  .option("--simple", "Treat the work as simple")
  .option("-j, --json", "Output raw JSON")
  .action((options: { client: string; model?: string; availableModels?: string; complexity?: string; effort?: string; simple?: boolean; json?: boolean }) => {
    const decision = resolveHarnessDelegation(options.client, options.simple !== true, {
      model: options.model, availableModels: options.availableModels?.split(",").filter(Boolean),
      complexity: options.complexity, effort: options.effort,
    });
    if (options.json) {
      console.log(JSON.stringify(decision));
      return;
    }
    if (decision.mode === "direct") {
      console.log(`Direct: ${decision.reason}`);
      return;
    }
    console.log(`Profile: ${decision.profile.id}${decision.profile.route ? ` (route ${decision.profile.route})` : ""}`);
    if (decision.consult) console.log(`Consult first (read-only, advisor decides): ${decision.consult.model}${decision.consult.effort ? `/${decision.consult.effort}` : ""}`);
    console.log(`Executor: ${decision.profile.executor.model}; reviewer: ${decision.profile.reviewer.model}`);
  });

program
  .command("route <task>")
  .description("Triage task and launch the routed agent or triad in Herdr panes")
  .option("-c, --client <client>", "Target client; defaults to the source pane's agent")
  .option("--source-pane <id>", "Advisor pane supplying exact session context")
  .option("--tab", "Launch the implementer in a new tab instead of splitting")
  .option("--cwd <path>", "Repository for the launched worker; defaults to caller context")
  .option("-t, --triad", "Force full triad pipeline")
  .option("--model <id>", "Exact current advisor model ID")
  .option("--available-models <ids>", "Verified available exact model IDs, comma-separated")
  .option("--timeout-ms <ms>", "Bounded stage observation deadline", "900000")
  .option("--verify-command-json <path>", "JSON argv file for deterministic checks before independent review")
  .option("--split", "Force execution in a split pane side-by-side")
  .option("--wait", "Supervise launched panes until a terminal protocol state")
  .option("-d, --direction <direction>", "Split layout: auto (grid), grid, right, or down", "auto")
  .option("--cross-harness <mode>", "Cross-harness delegation mode: disabled, auto, or peer mapping")
  .option("--council <mode>", "Consult the review council beside the reviewer stage: off or auto (gated by the Jev triage, the diff hash and the cooldown); advisory only", "off")
  .option("--pick", "Open interactive MCP & skill selector before launching")
  .option("--mcp <csv>", "Comma-separated MCP server IDs to enable")
  .option("--mcp-tags <csv>", "Comma-separated capability tags (e.g. browser,postgres,deploy)")
  .option("--skills <csv>", "Comma-separated skill IDs to load")
  .option("--all-mcps", "Disable MCP filtering and keep all configured MCPs")
  .option("--all-skills", "Disable skill filtering and keep all installed skills")
  .option("--no-project-config", "Ignore .herdr-jev.json project capability config")
  .action(async (task: string, options: { client?: string; triad?: boolean; split?: boolean; tab?: boolean; sourcePane?: string; cwd?: string; wait?: boolean; direction?: string; crossHarness?: string; model?: string; availableModels?: string; timeoutMs: string; verifyCommandJson?: string; council?: string; pick?: boolean; mcp?: string; mcpTags?: string; skills?: string; allMcps?: boolean; allSkills?: boolean; projectConfig?: boolean }) => {
    const council = parsePipelineCouncilMode(options.council);
    const context = await resolveHerdrContext({ client: options.client, model: options.model,
      availableModels: options.availableModels?.split(",").filter(Boolean), sourcePaneId: options.sourcePane });
    const client = context.client as ClientKind;
    if (options.tab && options.split) throw new Error("Choose --tab or --split, not both.");
    const targetCwd = options.cwd ?? context.cwd ?? process.cwd();
    const capabilitySelection = await resolveCliCapabilitySelection({ query: task, cwd: targetCwd, client, options });
    if (capabilitySelection.cancelled) {
      console.log("[herdr-jev] Capability selection cancelled.");
      process.exitCode = 1;
      return;
    }
    console.log(`\n[herdr-jev] Triaging task: "${task}"...`);

    const triage = await triageTaskWithJev(task);
    console.log(`[herdr-jev] Decision: ${triage.complexity.toUpperCase()} (effort: ${triage.effort}, research: ${triage.needsResearch}) in ${triage.latencyMs}ms`);

    const crossConfig = options.crossHarness ? parseCrossHarnessConfig(options.crossHarness) : undefined;
    const plan = planExecution(task, client, triage, { forceTriad: options.triad, crossHarness: crossConfig,
      delegation: context.delegation, requestDelegation: true });
    const result = await runPipeline(plan, {
      delegation: context.delegation, crossHarness: crossConfig,
      layout: options.tab ? "tab" : "split", sourcePaneId: context.sourcePaneId, workspaceId: context.workspaceId, cwd: options.cwd ?? context.cwd,
      wait: options.wait, timeoutMs: Number(options.timeoutMs), direction: options.direction as SplitDirectionOption,
      verifyCommandJson: options.verifyCommandJson, council,
      ...(capabilitySelection.plan ? { capabilityPlan: capabilitySelection.plan } : {}),
    });
    console.log(JSON.stringify(withVerificationNotice(result), null, 2));
    if ("error" in result || ("mode" in result && result.mode === "direct") ||
      ("run" in result && result.run.stages.some((stage: any) => ["failed", "unknown", "blocked"].includes(stage.state)))) process.exitCode = 1;
  });

program
  .command("context", { hidden: true })
  .description("Resolve the source pane and repository without launching agents")
  .option("--json", "Output JSON context")
  .action(async () => console.log(JSON.stringify(await resolveHerdrContext({}))));

program.command("mod-route", { hidden: true })
  .description("Dispatch a Claude mod turn through the shared plan; bounded task arrives on stdin")
  .requiredOption("--session <id>", "Claude session identity")
  .requiredOption("--turn <id>", "Stable turn identity")
  .option("--model <id>", "Exact advisor model")
  .option("--cwd <path>", "Repository", process.cwd())
  .option("--shadow", "Record the decision without launching or probing models")
  .option("--auto-delegate", "Explicit authorization for automatic delegation")
  .option("--permission-mode <mode>", "Native permission mode for this turn")
  .option("--consult-reviewed", "Advisor has read the required consult")
  .option("--request-json-stdin", "Read the task and accepted consult recommendation as private JSON stdin")
  .action(async (options: { session: string; turn: string; model?: string; cwd: string; shadow?: boolean; autoDelegate?: boolean; permissionMode?: string; consultReviewed?: boolean; requestJsonStdin?: boolean }) => {
    const text = readFileSync(0, "utf8");
    if (Buffer.byteLength(text) > 200_000) throw new Error("invalid_mod_request");
    let input: { task: string; consultReport?: string } = { task: text };
    if (options.requestJsonStdin) {
      try { input = JSON.parse(text); } catch { throw new Error("invalid_mod_request"); }
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_mod_request");
    }
    const result = await dispatchModTask({ ...options, task: input.task, consultReport: input.consultReport });
    console.log(JSON.stringify(result));
  });

program.command("mod-collect <id>", { hidden: true })
  .description("Collect an existing mod run and continue its deterministic checks and independent review")
  .option("--cwd <path>", "Original repository", process.cwd())
  .option("--wait", "Run checks and independent review after collection")
  .action(async (id: string, options: { cwd: string; wait?: boolean }) => {
    const collecting = backendForRun(id);
    let run: any;
    try { run = collecting.run("status", { id }); }
    catch (error) {
      if (collecting.id === "ai-harness" && isDelegationInactive(error)) { console.log(JSON.stringify(refusedRun({ id }, collecting.id))); return; }
      throw error;
    }
    if (realpathSync(resolve(options.cwd)) !== realpathSync(resolve(run.cwd))) throw new Error("resume_repository_mismatch");
    refreshStageHeartbeats(run);
    try {
      const crossHarness = parseCrossHarnessConfig(process.env.HERDR_JEV_CROSS_HARNESS ?? "auto");
      const pending = run.stages[0]?.state === "queued" ? run.stages : run.stages.filter((stage: any, index: number) => stage.state === "queued"
        && run.stages.slice(0, index).every((previous: any) => ["reported", "verified"].includes(previous.state)));
      const probed = new Set<string>();
      const ready = !options.wait || (await Promise.all(pending.map(async (stage: any) => {
        const target = stage.client ?? run.client;
        if (target !== run.client && !availableDelegationClients(run.client, crossHarness).includes(target)) return true;
        const available = !isModelExhausted(target, stage.model) && !isModelExhausted(target, stage.cliModel ?? stage.model)
          && await probeModStage({ ...stage, client: target, effort: stage.effort ?? "standard", extraFlags: [], description: "Recovery preflight" });
        if (available) probed.add(stage.role);
        return available;
      }))).every(Boolean);
      const result = !ready ? { run, projection: projectRun(id), error: "models_unavailable" }
        : run.stages.every((stage: any) => stage.state === "verified") || !options.wait && run.stages[0]?.state === "queued"
        || !options.wait && ["unknown", "blocked", "failed"].includes(run.stages[0]?.state)
        ? { run, projection: projectRun(id) }
        : await resumePipeline(id, { delegation: {}, wait: options.wait,
          stagePreflight: stage => probed.has(stage.role) ? Promise.resolve(true) : probeModStage(stage),
          crossHarness,
          poll: !options.wait || !["reported", "verified"].includes(run.stages[0]?.state), timeoutMs: 900_000, cwd: options.cwd,
          verifyTimeoutMs: 540000,
          verifyCommandJson: options.wait ? modVerifyCommand(options.cwd, id) : undefined });
      const implementation = result.run.stages.find((stage: any) => stage.role === "implementer");
      let report: { text: string; digest: string } | null = null;
      if (implementation?.handoffPath) {
        const reporting = backendForRun(result.run.id);
        try { report = reporting.run("handoff", { path: implementation.handoffPath }); }
        catch (error) { if (!(reporting.id === "ai-harness" && isDelegationInactive(error))) throw error; }
      }
      if (report && report.digest === implementation?.handoffDigest) await closeVerifiedModWorker(result.run);
      console.log(JSON.stringify({ ...result, ...(report && report.digest === implementation?.handoffDigest ? { handoff: report.text } : {}) }));
    } catch (error) {
      if (collecting.id === "ai-harness" && isDelegationInactive(error)) { console.log(JSON.stringify(refusedRun({ id }, collecting.id))); return; }
      throw error;
    }
  });

program.command("mod-status", { hidden: true })
  .description("Recover a mod turn without repeating its dispatch")
  .requiredOption("--session <id>", "Claude session identity")
  .requiredOption("--turn <id>", "Stable turn identity")
  .option("--consult-reviewed", "The advisor already accepted the recorded consult")
  .action((options: { session: string; turn: string; consultReviewed?: boolean }) => {
    let observation: any;
    let observed: ExecutionBackend;
    try { observed = backendForObservation(options.session, options.turn); observation = observed.modDelegation(options, "status"); }
    catch (error) {
      if (!isDelegationInactive(error)) throw error;
      console.log(JSON.stringify({ mode: "direct", reason: DELEGATION_INACTIVE, recorded: false }));
      return;
    }
    if (!observation) { console.log(JSON.stringify({ mode: "unknown", recorded: false })); return; }
    if (observation.activation === "shadow") { console.log(JSON.stringify({ id: observation.id, mode: "direct", reason: "shadow" })); return; }
    if (observation.decision.mode !== "delegate") { console.log(JSON.stringify({ id: observation.id, ...observation.decision })); return; }
    let run: any;
    try { run = backendForRun(observation.id, observed).run("status", { id: observation.id }); }
    catch (error) {
      if (isDelegationInactive(error)) { console.log(JSON.stringify({ id: observation.id, mode: "direct", reason: DELEGATION_INACTIVE, recorded: true })); return; }
      if (!(error instanceof Error) || error.message !== "external_run_missing") throw error;
    }
    if (!run && !options.consultReviewed && observation.decision.mode === "delegate" && observation.decision.consult) {
      const target = observation.decision.consult;
      console.log(JSON.stringify({ id: observation.id, mode: "consult", target: { ...target, client: target.client ?? "claude", cliModel: target.cliModel ?? target.model },
        ...(observation.targets ? { targets: observation.targets } : {}) }));
      return;
    }
    if (!run && observation.decision.mode === "delegate") {
      console.log(JSON.stringify({ id: observation.id, mode: "unknown", recorded: true, runMissing: true, ...(observation.targets ? { targets: observation.targets } : {}) }));
      return;
    }
    console.log(JSON.stringify({ id: observation.id, ...(run ? { run } : observation.decision) }));
  });

program
  .command("run-status <id>", { hidden: true })
  .description("Reconcile deadlines and refresh the sanitized Dagr projection without redispatch")
  .action((id: string) => console.log(JSON.stringify(withVerificationNotice(describeRun(id)), null, 2)));

program
  .command("run-resume <id>", { hidden: true })
  .description("Observe the existing attempt and continue verified dependencies without redispatching uncertain work")
  .option("--timeout-ms <ms>", "Deadline for a newly claimed stage", "900000")
  .option("--verify-command-json <path>", "Deterministic check argv file")
  .option("--cwd <path>", "Original worker repository")
  .option("--cross-harness <mode>", "Cross-harness delegation mode: disabled, auto, or peer mapping")
  .option("--council <mode>", "Consult the review council beside the reviewer stage: off or auto (gated by the Jev triage, the diff hash and the cooldown); advisory only", "off")
  .action(async (id: string, options: { timeoutMs: string; verifyCommandJson?: string; cwd?: string; crossHarness?: string; council?: string }) => {
    const result = await resumePipeline(id, { delegation: {}, wait: true, council: parsePipelineCouncilMode(options.council),
      timeoutMs: Number(options.timeoutMs), verifyCommandJson: options.verifyCommandJson, cwd: options.cwd,
      crossHarness: options.crossHarness ? parseCrossHarnessConfig(options.crossHarness) : undefined });
    console.log(JSON.stringify(withVerificationNotice(result), null, 2));
    if ("error" in result || result.run.stages.some((stage: any) => ["failed", "unknown", "blocked"].includes(stage.state))) process.exitCode = 1;
  });

const runsCommand = program.command("runs", { hidden: true }).description("Inspect and retry recorded runs");

runsCommand
  .command("list")
  .description("List recorded runs newest first")
  .option("--limit <n>", "Maximum number of runs", "20")
  .option("--json", "Output JSON")
  .action((options: { limit: string; json?: boolean }) => {
    try {
      const limit = parseListLimit(options.limit);
      const runs = mergeRunHistory(listRunHistory(undefined, limit), listHarnessRuns({ limit, kind: "all" }), limit);
      if (options.json) console.log(JSON.stringify(runs, null, 2));
      else for (const run of runs) console.log(formatRunHistory(run));
    } catch (error) {
      console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      process.exitCode = 1;
    }
  });

runsCommand
  .command("get <id>")
  .description("Alias of run-status")
  .action((id: string) => {
    assertRunId(id);
    console.log(JSON.stringify(withVerificationNotice(describeRun(id)), null, 2));
  });

runsCommand
  .command("retry <id>")
  .description("Retry failed, unknown, and blocked stages")
  .option("--from-failed", "Retry only failed, unknown, and blocked stages")
  .option("--timeout-ms <ms>", "Deadline for a newly claimed stage", "900000")
  .option("--verify-command-json <path>", "Deterministic check argv file")
  .option("--cwd <path>", "Original worker repository")
  .option("--cross-harness <mode>", "Cross-harness delegation mode: disabled, auto, or peer mapping")
  .action(async (id: string, options: { fromFailed?: boolean; timeoutMs: string; verifyCommandJson?: string; cwd?: string; crossHarness?: string }) => {
    assertRunId(id);
    if (!options.fromFailed) throw new Error("from_failed_required");
    const result = await resumePipeline(id, { delegation: {}, wait: true, fromFailed: true,
      timeoutMs: Number(options.timeoutMs), verifyCommandJson: options.verifyCommandJson, cwd: options.cwd,
      crossHarness: options.crossHarness ? parseCrossHarnessConfig(options.crossHarness) : undefined });
    console.log(JSON.stringify(withVerificationNotice(result), null, 2));
    if ("error" in result || result.run.stages.some((stage: any) => ["failed", "unknown", "blocked"].includes(stage.state))) process.exitCode = 1;
  });

program
  .command("daily")
  .description("Deterministic end-of-day summary per agent")
  .option("--json", "Output JSON")
  .option("--md", "Output Markdown in Brazilian Portuguese")
  .option("--plain", "Output plain Markdown without title line")
  .option("--project <name>", "Filter by repository name or workspace project label (repeatable)", (val: string, prev: string[]) => (prev ? [...prev, val] : [val]))
  .option("--since <date-time>", "Commits and runs since ISO date-time")
  .option("--write", "Save Markdown report to disk and print path")
  .action(async (options: { json?: boolean; md?: boolean; plain?: boolean; project?: string[]; since?: string; write?: boolean }) => {
    const report = await buildDailyReport(undefined, { since: options.since, projects: options.project });
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (options.md || options.plain) {
      console.log(formatDailyMarkdown(report, { plain: options.plain }));
    } else if (!options.write) {
      console.log(formatDailyText(report));
    }
    if (options.write) {
      const savedPath = writeDailyMarkdown(report, undefined, { plain: options.plain });
      console.log(savedPath);
    }
  });

program
  .command("subagent <prompt>", { hidden: true })
  .description("Spawn an autonomous subagent in a split pane or inline native harness")
  .option("-c, --client <client>", "Source harness; defaults to the caller agent")
  .option("-t, --target <target>", "Explicit target peer client to delegate to")
  .option("-r, --role <role>", "Subagent role (researcher, implementer, reviewer, advisor)", "researcher")
  .option("--split", "Force execution in a split pane side-by-side")
  .option("--tab", "Open a persistent peer conversation in a new tab")
  .option("--name <handle>", "Stable peer name; retries retain an existing peer without respawning")
  .option("--model <id>", "Exact peer model ID")
  .option("--effort <effort>", "Peer effort: standard, high, xhigh; defaults to Jev triage")
  .option("--worker-profile <profile>", "Claude worker profile: default or slim (short prompt, Bash/Read/Edit, no MCP or settings)")
  .option("--brief-file <path>", "Orchestrator brief appended to the slim worker system prompt (max 64 KiB)")
  .option("--source-pane <id>", "Caller pane")
  .option("--cwd <path>", "Peer repository")
  .option("--no-split", "Execute subagent inline in current terminal without splitting pane")
  .option("-d, --direction <direction>", "Split layout: auto (grid), grid, right, or down", "auto")
  .option("--cross-harness <mode>", "Cross-harness delegation mode: disabled, auto, or peer mapping")
  .option("-p, --print", "Run non-interactively in inline mode (print output directly)")
  .option("--worktree [name]", "Create a sibling worktree for the subagent")
  .option("--decide <mode>", "Who answers the child's questions: yolo (the parent decides) or permission (the parent asks the user); defaults to the parent's own permission mode")
  .option("--pick", "Open interactive MCP & skill selector before launching")
  .option("--mcp <csv>", "Comma-separated MCP server IDs to enable")
  .option("--mcp-tags <csv>", "Comma-separated capability tags (e.g. browser,postgres,deploy)")
  .option("--skills <csv>", "Comma-separated skill IDs to load")
  .option("--all-mcps", "Disable MCP filtering and keep all configured MCPs")
  .option("--all-skills", "Disable skill filtering and keep all installed skills")
  .option("--no-project-config", "Ignore .herdr-jev.json project capability config")
  .action(async (promptText: string, options: { client?: string; target?: string; role: string; split?: boolean; tab?: boolean; name?: string; model?: string; effort?: string; workerProfile?: string; briefFile?: string; sourcePane?: string; cwd?: string; direction?: string; crossHarness?: string; print?: boolean; worktree?: boolean | string; decide?: string; gitRunner?: any; pick?: boolean; mcp?: string; mcpTags?: string; skills?: string; allMcps?: boolean; allSkills?: boolean; projectConfig?: boolean }) => {
    if (options.decide !== undefined) assertDecideMode(options.decide);
    const isHerdr = process.env.HERDR_ENV === "1";
    if (options.tab && options.split !== undefined) throw new Error("Choose --tab or --split/--no-split");
    if (options.tab && !isHerdr) throw new Error("A peer tab requires Herdr");
    const splitMode = options.tab || shouldSplitSubagents(options.split);
    if (options.name && (!isHerdr || !splitMode)) throw new Error("Stable peer names require a Herdr tab or split");
    if (options.decide !== undefined && (!isHerdr || !splitMode)) throw new Error("--decide requires a Herdr tab or split");
    const { setupWorktree } = await import("./herdr/agents.js");
    const context = await resolveHerdrContext({ client: options.client, sourcePaneId: options.sourcePane });
    let finalCwd = options.cwd ?? context.cwd ?? process.cwd();
    let worktreeBranch = null;
    let worktreePath = null;
    
    if (options.worktree !== undefined) {
      const res = await setupWorktree(options, finalCwd);
      if (res.error) {
        console.error(`[herdr-jev] ${res.error}`);
        process.exitCode = 1;
        return;
      }
      if (res.worktreePath && res.worktreeBranch) {
        worktreePath = res.worktreePath;
        worktreeBranch = res.worktreeBranch;
        finalCwd = worktreePath;
      }
    }

    const sourceClient = context.client as ClientKind;
    const role = (options.role || "researcher") as RoleKind;
    const { client: effectiveClient, stage: resolvedStage, triage } = await resolvePeerStage({ prompt: promptText, source: sourceClient,
      target: options.target, role, model: options.model, effort: options.effort, crossHarness: options.crossHarness });
    const capabilitySelection = await resolveCliCapabilitySelection({ query: promptText, cwd: finalCwd, client: effectiveClient, options });
    if (capabilitySelection.cancelled) {
      console.log("[herdr-jev] Capability selection cancelled.");
      process.exitCode = 1;
      return;
    }
    let stage = resolvedStage;
    if (capabilitySelection.plan) {
      const compiled = compileClientCapabilityLaunch({ client: effectiveClient, plan: capabilitySelection.plan });
      if (compiled.flags.length > 0 || Object.keys(compiled.env).length > 0 || compiled.notes.length > 0) {
        stage = {
          ...resolvedStage,
          capabilityLaunch: {
            flags: compiled.flags,
            ...(Object.keys(compiled.env).length > 0 ? { env: compiled.env } : {}),
            ...(compiled.notes.length > 0 ? { notes: compiled.notes } : {}),
          },
        };
      }
    }
    const decision = splitMode && isHerdr
      ? await resolveDecideMode({ explicit: options.decide, parentPane: context.sourcePaneId })
      : undefined;
    const workerProfile = { profile: options.workerProfile, briefFile: options.briefFile };
    if (!(splitMode && isHerdr)) stage = applyWorkerProfile(effectiveClient, stage, workerProfile);

    if (splitMode) {
      if (!isHerdr) {
        console.log("\n[herdr-jev] Split pane requested, but HERDR_ENV != 1 (not inside a Herdr pane).");
        console.log(`[herdr-jev] Executing subagent (${effectiveClient}/${stage.model}) in native harness mode...\n`);
        const inlineResult = (() => { process.chdir(finalCwd); return runAgentInline({ client: effectiveClient, stage, promptText, nonInteractive: options.print ?? false }); })();
        if (!inlineResult.ok) {
          console.error(`[herdr-jev] Inline execution failed: ${inlineResult.error || `exit code ${inlineResult.exitCode}`}`);
          process.exit(inlineResult.exitCode || 1);
        }
        return;
      }

      const herdr = createHerdrClient();
      const dir = resolveSplitLayout(role, undefined, options.direction);
      console.log(`\n[herdr-jev] Opening ${options.tab ? "tab" : `split (${dir})`} for ${role} peer (${effectiveClient}/${stage.model}, Jev effort: ${stage.effort})...`);
      const result = await launchStageInHerdr({
        client: effectiveClient,
        stage,
        workerProfile,
        handoffPrompt: promptText,
        direction: (options.direction as SplitDirectionOption) || "auto",
        herdr,
        triage, layout: options.tab ? "tab" : "split", sourcePaneId: context.sourcePaneId,
        agentName: options.name, reuseExisting: !!options.name,
        workspaceId: context.workspaceId, cwd: finalCwd,
        ...(decision ? { supervision: { decide: decision.mode, objective: summarizeObjective(promptText) } } : {}),
      });

      if (!result.ok) {
        console.error(`[herdr-jev] Failed to spawn subagent: ${result.error}`);
        console.log(JSON.stringify(result));
        process.exitCode = 1;
        return;
      }

      const callerPane = context.sourcePaneId ?? process.env.HERDR_PANE_ID;
      let runId: string | null = null;
      try {
        if (worktreePath && worktreeBranch && result.paneId && callerPane) {
          const { updateGridWorkers } = await import("./herdr/launcher.js");
          updateGridWorkers(callerPane, (records) => records.some(r => r.paneId === result.paneId)
            ? records.map(r => r.paneId === result.paneId ? { ...r, cwd: worktreePath, branch: worktreeBranch } : r) : null);
        }
        runId = result.paneId && result.agentName
          ? registerWorkerRun({ client: effectiveClient, model: stage.model, role, cwd: finalCwd, pane: result.paneId, handle: result.agentName,
            prompt: promptText, callerPaneId: callerPane })
          : null;
      } catch (error) {
        console.error(`[herdr-jev] Worker bookkeeping failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      const supervisor = decision && callerPane ? await ensureSupervisorRunning() : undefined;
      console.log(`[herdr-jev] Subagent active in pane ${result.paneId} (${result.agentName})`);
      console.log(JSON.stringify({ ...result, ...(runId ? { runId } : {}), client: effectiveClient, model: stage.model, effort: nativeStageEffort(effectiveClient, stage.effort) ?? null,
        recommendedEffort: stage.effort, effortApplied: nativeStageEffort(effectiveClient, stage.effort) !== undefined,
        ...(decision ? { decide: decision.mode, decideSource: decision.source, ...(supervisor ? { supervisor } : {}) } : {}) }));
      await herdr.notify("Herdr-Jev", `Subagent spawned in pane ${result.paneId}`, "done");
      return;
    }

    // Inline native harness mode (splitMode === false)
    console.log(`\n[herdr-jev] Running ${role} subagent (${effectiveClient}/${stage.model}) in native harness mode...`);
    const inlineResult = (() => { process.chdir(finalCwd); return runAgentInline({ client: effectiveClient, stage, promptText, nonInteractive: options.print ?? false }); })();

    if (!inlineResult.ok) {
      console.error(`[herdr-jev] Inline subagent failed: ${inlineResult.error || `exit code ${inlineResult.exitCode}`}`);
      process.exit(inlineResult.exitCode || 1);
    }
  
  });

program
  .command("review")
  .description("Verify with the repository tests, then run one independent read-only judge per scope through the AI Harness")
  .option("--scopes <spec>", "Scopes as name=path1,path2;name2=path3; defaults to up to four scopes derived from the changed files")
  .option("--timeout-ms <ms>", "Deadline for each judge", "600000")
  .option("--verify-command-json <path>", "JSON argv file for the deterministic check; defaults to bun test when package.json has a test script")
  .option("--base <ref>", "Review the changes since this ref (merge base with HEAD) plus the working tree; defaults to the default branch")
  .option("--client <client>", "Client whose reviewer profile is used; defaults to the caller agent")
  .option("--cwd <path>", "Repository to review; defaults to the current repository")
  .option("--session <id>", "Review session id; generated when omitted")
  .option("--model <id>", "Exact current model used to resolve the delegation profile")
  .option("--available-models <ids>", "Verified available exact model IDs, comma-separated")
  .option("--council [mode]", "Also consult the review council (codex, kimi, antigravity) on the same base; advisory only, never changes the status or exit code. Bare --council always runs it; --council auto runs it only when the Jev triage of --task is moderate or architectural, the diff changed since the last council run and the cooldown is over. The diff is sent to the provider of each selected CLI and the finding text to TypeSafe")
  .option("--task <text>", "One-line task summary triaged by --council auto; defaults to the objective of the pipeline run named by --session")
  .option("--council-cooldown <ms>", "Minimum time between two automatic council runs for this repository, in milliseconds; 0 disables the cooldown; defaults to 600000")
  .option("--council-members <list>", "Council members, comma-separated from codex,kimi,antigravity; implies --council and cannot add a client the cross-harness configuration excludes")
  .option("--council-timeout <ms>", "Deadline for each council member in milliseconds; defaults to 8 minutes")
  .option("--council-wait <ms>", "How long to wait for the council after the review has settled, in milliseconds; the council is then cancelled and the review is printed", "60000")
  .option("--json", "Output the full report as JSON")
  .action(async (options: { scopes?: string; timeoutMs: string; verifyCommandJson?: string; base?: string; client?: string; cwd?: string; session?: string; model?: string; availableModels?: string; json?: boolean; council?: string | boolean; task?: string; councilCooldown?: string; councilMembers?: string; councilTimeout?: string; councilWait?: string }) => {
    let alongside: CouncilAlongside | undefined;
    let tracker: ShutdownTracker | undefined;
    try {
      const councilMode = parseReviewCouncilMode(options.council, options.councilMembers);
      const start = options.cwd ?? process.cwd();
      const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: start, encoding: "utf8" });
      const cwd = top.status === 0 && top.stdout.trim() ? top.stdout.trim() : start;
      const context = await resolveHerdrContext({ client: options.client, model: options.model, availableModels: options.availableModels?.split(",").filter(Boolean) });
      if (councilMode === "always") {
        tracker = trackShutdownSignals();
        alongside = startCouncilAlongside({ members: options.councilMembers, base: options.base, timeout: options.councilTimeout, wait: options.councilWait }, { cwd, client: context.client });
      } else if (councilMode === "auto") {
        tracker = trackShutdownSignals();
        alongside = startAutoCouncilAlongside({ members: options.councilMembers, base: options.base, timeout: options.councilTimeout, wait: options.councilWait, task: options.task ?? readRunObjective(options.session), cooldown: options.councilCooldown }, { cwd, client: context.client });
      }
      const report = await runReview({ cwd, client: context.client, session: options.session, scopes: options.scopes, timeoutMs: Number(options.timeoutMs),
        verifyCommandJson: options.verifyCommandJson, base: options.base, excludeEnv: envFileKeys(), model: options.model ?? context.delegation.model,
        availableModels: options.availableModels?.split(",").filter(Boolean) ?? context.delegation.availableModels });
      const interrupted = tracker?.code() !== undefined;
      if (interrupted) alongside?.abort();
      const council = alongside && !interrupted ? await alongside.settle() : undefined;
      console.log(renderReview(report, formatReviewReport(report), council, options.json));
      if (report.status !== "ready") process.exitCode = 1;
    } catch (error) {
      alongside?.abort();
      await alongside?.promise.catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      console.log(options.json ? JSON.stringify({ error: message }) : `Review failed: ${message}`);
      process.exitCode = 1;
    }
    if (alongside) exitAfterFlush(tracker?.code() ?? Number(process.exitCode ?? 0));
  });

program
  .command("council", { hidden: true })
  .description("Ask codex, kimi and antigravity to review the current diff in isolated directories and summarize where they agree; advisory only. The diff is sent to the provider of each selected CLI and the finding text to TypeSafe")
  .option("--client <client>", "Client of the current session, which is never a member of its own council; defaults to the caller agent")
  .option("--council-members <list>", "Members, comma-separated from codex,kimi,antigravity; cannot add a client the cross-harness configuration excludes")
  .addOption(new Option("--members <list>").hideHelp())
  .option("--base <ref>", "Review the changes since this ref (merge base with HEAD) plus the working tree; defaults to the working tree against HEAD")
  .option("--question <text>", "Ask the members a question about the diff instead of a general review")
  .option("--timeout <ms>", "Deadline for each member in milliseconds")
  .option("--auto", "Run only when the Jev triage of --task is moderate or architectural, the diff changed since the last council run and the cooldown is over; otherwise print the reason and exit 2")
  .option("--task <text>", "One-line task summary triaged by --auto")
  .option("--council-cooldown <ms>", "Minimum time between two automatic council runs for this repository, in milliseconds; 0 disables the cooldown; defaults to 600000")
  .option("--json", "Output the run and the summary as JSON")
  .action(async (options: { client?: string; councilMembers?: string; members?: string; base?: string; question?: string; timeout?: string; json?: boolean; auto?: boolean; task?: string; councilCooldown?: string }) => {
    const controller = new AbortController();
    let code = 2;
    try {
      const context = await resolveHerdrContext({ client: options.client });
      const result = await runCouncilCommand({ members: options.councilMembers ?? options.members, base: options.base, question: options.question, timeout: options.timeout, json: options.json, auto: options.auto, task: options.task, cooldown: options.councilCooldown }, { cwd: process.cwd(), client: context.client }, {}, controller.signal);
      console.log(result.output);
      code = result.exitCode;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(options.json ? JSON.stringify({ error: message }) : `Council failed: ${message}`);
    }
    controller.abort();
    exitAfterFlush(code);
  });

program
  .command("prove", { hidden: true })
  .description("Show that the tests changed by the diff fail without the source change and pass with it, in a throwaway copy")
  .option("--base <ref>", "Compare against the merge base of this ref and HEAD; defaults to HEAD plus the working tree")
  .option("--test-command-json <path>", "JSON argv file for the test command; defaults to the repository test script")
  .option("--setup-command-json <path>", "JSON argv file run once in the copy before the first test run; without it node_modules is symlinked when present")
  .option("--test-file <path>", "Changed file to treat as a test file besides the built-in conventions, relative to the current directory or the repository root; repeatable", (value: string, previous: string[]) => [...previous, value], [] as string[])
  .option("--timeout <ms>", "Deadline for each command", String(DEFAULT_PROVE_TIMEOUT_MS))
  .option("--json", "Output the full report as JSON")
  .action(async (options: { base?: string; testCommandJson?: string; setupCommandJson?: string; testFile: string[]; timeout: string; json?: boolean }) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const name of signals) process.on(name, abort);
    try {
      const start = process.cwd();
      const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: start, encoding: "utf8" });
      const cwd = top.status === 0 && top.stdout.trim() ? top.stdout.trim() : start;
      const detected = options.testCommandJson ? null : detectVerifyCommand(cwd);
      const testCommand = options.testCommandJson ? readCommandJson(options.testCommandJson, "test_command") : detected;
      if (!testCommand) throw new Error("no_test_command: pass --test-command-json or add a test script to package.json");
      const setupCommand = options.setupCommandJson ? readCommandJson(options.setupCommandJson, "setup_command") : undefined;
      const report = await runProve({ cwd: start, base: options.base, testCommand, setupCommand, testFiles: options.testFile, testAtRoot: detected !== null, timeoutMs: Number(options.timeout), signal: controller.signal });
      console.log(options.json ? JSON.stringify(report, null, 2) : formatProveReport(report));
      if (report.verdict !== "proven") process.exitCode = 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(options.json ? JSON.stringify({ error: message }) : `Prove failed: ${message}`);
      process.exitCode = 1;
    } finally {
      for (const name of signals) process.removeListener(name, abort);
    }
  });

program.command("peer-message [agent] [text]", { hidden: true })
  .description("Send the next turn to an existing peer without spawning another agent")
  .option("--expected-pane-id <id>", "Require the handle to resolve to this pane")
  .option("--all", "Broadcast to all tracked grid workers")
  .option("--exclude <handles>", "Comma-separated list of peer handles to exclude")
  .option("--wait", "Wait for the peer response")
  .option("--lines <n>", "Terminal snapshot line limit", "2000")
  .option("--timeout-ms <ms>", "Peer wait deadline", "900000")
  .action(async (agentOrText: string | undefined, maybeText: string | undefined, options: { all?: boolean; expectedPaneId?: string; exclude?: string; wait?: boolean; lines: string; timeoutMs: string }) => {
    try {
      if (options.all) {
        if (options.expectedPaneId !== undefined) throw new Error("Cannot specify both --expected-pane-id and --all");
        if (maybeText !== undefined) throw new Error("Cannot specify both <agent> and --all");
        if (!agentOrText?.trim()) throw new Error("A nonempty message is required");
        const result = await converseWithPeer({
          all: true,
          text: agentOrText,
          exclude: options.exclude,
          wait: options.wait,
          lines: Number(options.lines),
          timeoutMs: Number(options.timeoutMs),
        });
        console.log(result);
        if (peerBroadcastFailed(result)) process.exitCode = 1;
        return;
      }
      if (!agentOrText || !maybeText) throw new Error("Peer agent handle and message text are required");
      console.log(await converseWithPeer({
        target: agentOrText,
        expectedPaneId: options.expectedPaneId,
        text: maybeText,
        wait: options.wait,
        lines: Number(options.lines),
        timeoutMs: Number(options.timeoutMs),
      }));
    } catch (error) {
      console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      process.exitCode = 1;
    }
  });

program.command("peer-read <agent>", { hidden: true })
  .description("Read the existing peer conversation")
  .option("--wait", "Wait for completion before reading")
  .option("--lines <n>", "Terminal snapshot line limit", "2000")
  .option("--timeout-ms <ms>", "Peer wait deadline", "900000")
  .action(async (agent: string, options: { wait?: boolean; lines: string; timeoutMs: string }) => console.log(await converseWithPeer({ target: agent, wait: options.wait, lines: Number(options.lines), timeoutMs: Number(options.timeoutMs) })));

program.command("standup", { hidden: true })
  .description("Send the instruction of the day to eligible idle agents")
  .option("--file <path>", "Path to standup markdown file")
  .option("--auto", "Run unattended with skip guards and idempotency")
  .option("--dry-run", "Print plan without sending")
  .option("--yes", "Send instructions without confirmation")
  .option("--force", "Run even if already ran today")
  .option("--json", "Output result in JSON format")
  .option("--pane <id>", "Eligible pane id (repeatable)", (val: string, prev: string[]) => (prev ? [...prev, val] : [val]))
  .action(async (options: {
    file?: string;
    auto?: boolean;
    dryRun?: boolean;
    yes?: boolean;
    force?: boolean;
    json?: boolean;
    pane?: string[];
  }) => {
    await executeStandupCommand(options);
  });

function recognisedClient(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (BASE_CLIENTS as string[]).includes(lower) || Object.hasOwn(loadClientAliases(), lower)
    || lower.includes("claude") || resolveBaseClientKind(lower) !== "claude";
}

// Models Subcommand
const modelsCommand = program.command("models").description("Manage client models and fallback cascades");

modelsCommand
  .command("list")
  .description("List all configured models, active overrides, and fallback cascades per client")
  .option("--json", "Print the role matrix as JSON")
  .option("--client <client>", "Client for the JSON role matrix", "claude")
  .action(async (options: { json?: boolean; client: string }) => {
    if (options.json) {
      if (!recognisedClient(options.client)) {
        console.error(`Unknown client: ${options.client}`);
        process.exit(1);
      }
      console.log(JSON.stringify(await resolveRoleMatrix(options.client as ClientKind)));
      return;
    }
    const catalog = loadBaseCatalog();
    const userOverrides = loadUserOverrides();
    console.log("\n=== Herdr-Jev Model Matrix & Fallback Chains ===");

    for (const [clientKey, roles] of Object.entries(catalog.clients)) {
      console.log(`\nClient: [${clientKey.toUpperCase()}]`);
      for (const [roleKey, def] of Object.entries(roles)) {
        const overrideKey = `${clientKey}.${roleKey}`;
        const active = resolveActiveModel(clientKey as ClientKind, roleKey as RoleKind);
        const overrideMsg = userOverrides[overrideKey] ? ` (Override: ${userOverrides[overrideKey]})` : "";
        const fallbackMsg = active.usedFallback ? ` [FALLBACK ACTIVE -> ${active.model}]` : "";

        console.log(`  ${roleKey.padEnd(12)}: Active=${active.model}${overrideMsg}${fallbackMsg}`);
        console.log(`    Cascade   : ${def.fallbackChain ? def.fallbackChain.join(" -> ") : def.model}`);
        console.log(`    Default   : ${def.model} (effort: ${def.defaultEffort})`);
      }
    }
    console.log();
  });

modelsCommand
  .command("set <key> <model>")
  .description("Set a custom model override (e.g. claude.advisor fable-6 or codex.advisor lamodelonueva)")
  .action((key: string, model: string) => {
    if (!key.includes(".")) {
      console.error("Invalid key format. Use <client>.<role> (e.g. claude.advisor or codex.implementer)");
      process.exit(1);
    }
    saveUserOverride(key, model);
    console.log(`Override saved: ${key} = ${model}`);
    console.log("This model will take precedence over default models unless quota is exhausted.");
  });

modelsCommand
  .command("classify <client> <modelName>", { hidden: true })
  .description("Evaluate and auto-classify a newly discovered model via TypeSafe Jev System One")
  .action(async (client: string, modelName: string) => {
    console.log(`\n[herdr-jev] Evaluating model "${modelName}" for client "${client}" with TypeSafe Jev...`);
    const result = await processNewModel(client as ClientKind, modelName);

    console.log("\n=== Jev Model Classification Result ===");
    console.log(`Model: ${result.modelName}`);
    console.log(`Client: ${result.client.toUpperCase()}`);
    console.log(`Optimal Role: ${result.classification.role.toUpperCase()}`);
    console.log(`Capability Tier: ${result.classification.tier.toUpperCase()}`);
    console.log(`Recommended Effort: ${result.classification.effort.toUpperCase()}`);
    console.log(`Promoted to Primary: ${result.promotedToPrimary ? "YES (new default in role)" : "NO (added to fallback chain)"}`);
    console.log(`Confidence: ${(result.classification.confidence * 100).toFixed(1)}%`);
    console.log(`Rationale: ${result.classification.rationale}`);
    console.log(`Latency: ${result.classification.latencyMs}ms\n`);
  });

modelsCommand
  .command("catalog [client]", { hidden: true })
  .description("Print the model catalog answered by the AI Harness: CLI ids, efforts, bypass and read-only arguments")
  .action((client?: string) => {
    if (client && !recognisedClient(client)) {
      console.error(JSON.stringify({ error: "unknown_client", client, known: [...BASE_CLIENTS] }));
      process.exitCode = 1;
      return;
    }
    const probe = harnessModelCatalog(client ? resolveBaseClientKind(client) : undefined);
    if (probe.ok) {
      console.log(JSON.stringify(probe.value, null, 2));
      return;
    }
    console.log(JSON.stringify({ available: false, reason: probe.error ?? "harness_unavailable", fallback: builtinLaunchArgs() }, null, 2));
    process.exitCode = 1;
  });

modelsCommand
  .command("scan [client]", { hidden: true })
  .description("Scan known vs new models and list registered cascade chains")
  .action((client?: string) => {
    const targetClients: ClientKind[] = client ? [client as ClientKind] : ["claude", "codex", "antigravity"];
    console.log("\n=== Herdr-Jev Registered Model Discovery ===");
    for (const c of targetClients) {
      const known = getKnownModels(c);
      console.log(`Client: [${c.toUpperCase()}] (${known.size} registered models)`);
      console.log(`  Models: ${Array.from(known).join(", ")}`);
    }
    console.log("\nTo evaluate and register a newly released model automatically, run:");
    console.log("  herdr-jev models classify <client> <model_name>\n");
  });

modelsCommand
  .command("sync")
  .description("Discover live models from installed CLIs and update user-scoped ~/.config/herdr-jev/models.local.json")
  .option("--quiet", "Suppress routine output (for scheduled runs; warnings still print)")
  .option("--dry-run", "Discover and classify without writing models.local.json")
  .option("--offline", "Use deterministic offline 4-tier classifier instead of TypeSafe Jev API")
  .option("--probe-claude", "Opt-in: probe cataloged Claude IDs with a one-word request")
  .option("--update-repo", "Maintainer flag: also patch ai-harness-core/harness.yml and config/models.json")
  .addOption(new Option("--apply", "Alias for --update-repo").hideHelp())
  .option("--json", "Print the sync report as JSON")
  .action(async (options: {
    quiet?: boolean;
    dryRun?: boolean;
    offline?: boolean;
    probeClaude?: boolean;
    updateRepo?: boolean;
    apply?: boolean;
    json?: boolean;
  }) => {
    const { syncUserModels, formatUserSyncReport } = await import("./discovery/model-sync.js");
    try {
      const report = await syncUserModels({
        dryRun: Boolean(options.dryRun),
        offline: Boolean(options.offline),
        probeClaude: Boolean(options.probeClaude),
        updateRepo: Boolean(options.updateRepo || options.apply),
      });
      if (options.json) {
        console.log(JSON.stringify(report, null, 2));
      } else if (!options.quiet) {
        console.log(formatUserSyncReport(report));
      } else if (report.stalePins.length || report.staleCodexProfiles.length) {
        for (const pin of report.stalePins) {
          console.error(`warning: stale pin ${pin.key} -> ${pin.client}/${pin.model}`);
        }
        for (const prof of report.staleCodexProfiles) {
          console.error(`warning: stale Codex profile ${prof.file} references ${prof.model}`);
        }
      }
      if (report.status === "validation_failed") process.exitCode = 1;
    } catch (error) {
      console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      process.exitCode = 1;
    }
    if (!options.dryRun) {
      try {
        const { runDailyStatePrune } = await import("./herdr/state-prune.js");
        const pruned = runDailyStatePrune();
        if (pruned && pruned.failures.length > 0) console.error(`warning: state prune had ${pruned.failures.length} failures`);
      } catch (error) {
        console.error(`warning: state prune skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });

modelsCommand
  .command("sync-schedule <action>")
  .description("Manage daily automatic model catalog sync schedule (install | status | remove)")
  .option("--backend <backend>", "Scheduler backend override: systemd, launchd, or crontab")
  .option("--hour <hour>", "Daily run hour (0-23) for launchd/crontab", "9")
  .option("--minute <minute>", "Daily run minute (0-59) for launchd/crontab", "17")
  .option("--json", "Print schedule result as JSON")
  .action(async (action: string, options: { backend?: string; hour?: string; minute?: string; json?: boolean }) => {
    const {
      installModelsSyncSchedule,
      getModelsSyncScheduleStatus,
      removeModelsSyncSchedule,
    } = await import("./scheduler/models-sync.js");
    const backend = options.backend === "systemd" || options.backend === "launchd" || options.backend === "crontab"
      ? options.backend
      : undefined;
    if (options.backend && !backend) {
      console.error(`Unsupported backend "${options.backend}". Expected systemd, launchd, or crontab.`);
      process.exitCode = 1;
      return;
    }
    const normalized = action.trim().toLowerCase();
    if (normalized === "install") {
      const hour = Number(options.hour ?? "9");
      const minute = Number(options.minute ?? "17");
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error("--hour must be an integer from 0 to 23");
      if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error("--minute must be an integer from 0 to 59");
      const res = installModelsSyncSchedule({ backend, hour, minute });
      console.log(options.json ? JSON.stringify(res, null, 2) : res.message);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (normalized === "status") {
      const res = getModelsSyncScheduleStatus({ backend });
      console.log(
        options.json
          ? JSON.stringify(res, null, 2)
          : `Daily sync schedule (${res.backend}): ${res.installed ? (res.active ? "active" : "installed") : "not installed"} (${res.detail})`,
      );
      return;
    }
    if (normalized === "remove" || normalized === "uninstall") {
      const res = removeModelsSyncSchedule({ backend });
      console.log(options.json ? JSON.stringify(res, null, 2) : res.message);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    console.error(`Unknown sync-schedule action "${action}". Expected install, status, or remove.`);
    process.exitCode = 1;
  });

// Quota Subcommand
const quotaCommand = program.command("quota", { hidden: true }).description("Manage model quota status and circuit breakers");

quotaCommand
  .command("status")
  .description("List currently exhausted models and expiration times")
  .action(() => {
    const records = loadQuotaRecords();
    console.log("\n=== Model Quota Status ===");
    console.log(JSON.stringify(readUsageQuota(), null, 2));
    if (records.length === 0) {
      console.log("No manual circuit breakers. Provider availability is unknown without fresh scoped observations.");
      return;
    }
    records.forEach((r) => {
      const remainingMin = Math.max(0, Math.round((new Date(r.expiresAt).getTime() - Date.now()) / 60000));
      console.log(`  [EXHAUSTED] Client=${r.client}, Model=${r.model}, ExpiresIn=${remainingMin} min (${r.expiresAt})`);
    });
    console.log();
  });

quotaCommand
  .command("exhaust <client> <model>")
  .description("Mark a model as quota exhausted (triggers automatic fallback cascade)")
  .option("-m, --minutes <minutes>", "Duration in minutes until quota reset", "120")
  .action((client: string, model: string, options: { minutes: string }) => {
    const minutes = parseInt(options.minutes, 10) || 120;
    markModelExhausted(client, model, minutes);
    console.log(`Model marked as quota exhausted: ${client}/${model} for ${minutes} minutes.`);
    console.log("Future tasks will automatically cascade to the next model in the fallback chain.");
  });

quotaCommand
  .command("reset [client]")
  .description("Reset quota status for a specific client or all clients")
  .action((client?: string) => {
    resetQuotas(client);
    console.log(`Quota circuit breaker reset for: ${client || "ALL clients"}.`);
  });

program
  .command("mcp", { hidden: true })
  .description("Start the Herdr-Jev MCP stdio server for in-prompt subagent spawning and clink tool execution")
  .action(() => {
    startMcpServer();
  });

program
  .command("prewarm", { hidden: true })
  .description("Prewarm TypeSafe Jev TLS connection and socket pool before real turns")
  .action(async () => {
    console.log("\n[herdr-jev] Prewarming connection pool to api.typesafe.ai (2 warmup queries)...");
    const client = getGlobalJevClient();
    const success = await client.prewarm();
    if (success) {
      console.log("[herdr-jev] Connection prewarmed successfully. TLS socket pool active.\n");
    } else {
      console.log("[herdr-jev] Prewarm skipped or offline (safe fallback mode active).\n");
    }
  });

program
  .command("calibrate", { hidden: true })
  .description("Measure network latency to api.typesafe.ai and calibrate deadline for this machine")
  .option("-s, --samples <samples>", "Number of latency probe samples", "25")
  .option("--spacing <ms>", "Spacing between samples in milliseconds", "150")
  .option("--margin <margin>", "Safety multiplier margin on p98", "1.25")
  .option("--ceiling <ms>", "Maximum allowable deadline in ms", "1500")
  .option("-w, --write-env [path]", "Write HERDR_JEV_DEADLINE_MS to .env")
  .action(async (options: { samples: string; spacing: string; margin: string; ceiling: string; writeEnv?: boolean | string }) => {
    const samples = parseInt(options.samples, 10) || 25;
    const spacingMs = parseInt(options.spacing, 10) || 150;
    const margin = parseFloat(options.margin) || 1.25;
    const ceilingMs = parseInt(options.ceiling, 10) || 1500;
    const shouldWrite = Boolean(options.writeEnv);
    const envPath = typeof options.writeEnv === "string" ? options.writeEnv : ".env";

    console.log(`\n=== Calibrating TypeSafe Jev Latency (${samples} samples, spacing: ${spacingMs}ms, margin: ${margin}x) ===`);
    process.stdout.write("Probing: ");

    try {
      const result = await calibrateJevLatency(
        { samples, spacingMs, margin, ceilingMs, writeEnv: shouldWrite, envPath },
        (step, total, ms) => {
          process.stdout.write(`.`);
        },
      );
      process.stdout.write("\n\n");

      console.log("=== Calibration Results ===");
      console.log(`Samples: ${result.samplesCount}`);
      console.log(`Min    : ${result.minMs}ms`);
      console.log(`p50    : ${result.p50Ms}ms`);
      console.log(`p90    : ${result.p90Ms}ms`);
      console.log(`p95    : ${result.p95Ms}ms`);
      console.log(`p98    : ${result.p98Ms}ms`);
      console.log(`Max    : ${result.maxMs}ms`);
      console.log(`Mean   : ${result.meanMs}ms`);
      console.log(`\nRecommended Deadline: ${result.recommendedDeadlineMs}ms (margin: ${margin}x on p98)`);

      if (result.ceilingExceeded) {
        console.warn(`WARNING: Raw recommended deadline exceeded ceiling of ${ceilingMs}ms; capped at ceiling.`);
      }

      if (shouldWrite) {
        console.log(`Updated ${envPath} with HERDR_JEV_DEADLINE_MS="${result.recommendedDeadlineMs}".`);
      } else {
        console.log(`Tip: Run with -w to automatically record HERDR_JEV_DEADLINE_MS in .env`);
      }
      console.log();
    } catch (err) {
      console.error(`\nCalibration failed: ${String(err)}`);
      process.exitCode = 1;
    }
  });

program
  .command("route-turn <turn>", { hidden: true })
  .description("Route turn in ~350ms: pick model tier, effort, safe tools, and gated skill preserving prefix cache")
  .option("-c, --client <client>", "Source harness client", "claude")
  .option("-j, --json", "Output raw JSON")
  .option("--prompt", "Show generated system prompt suffix (<skill_relevance>)")
  .option("--cold", "Skip connection prewarming (default on one-shot CLI)")
  .option("--prewarm", "Prewarm TLS/HTTP connection before routing")
  .option("--deadline <ms>", "Override deadline in milliseconds")
  .addOption(new Option("--mode <mode>", "Apply Jev, compare it with the heuristic, or skip it").choices(["off", "shadow", "active"]).default("active"))
  .option("--record", "Record value-free decision metadata in AI Harness")
  .option("--skills <skills>", "Comma-separated candidate skill names")
  .action(async (turn: string, options: { client?: string; json?: boolean; prompt?: boolean; cold?: boolean; prewarm?: boolean; deadline?: string; mode: RouteMode; record?: boolean; skills?: string }) => {
    const { parseSkillsCsv, ROUTE_WRITE_SETTLE_MS } = await import("./routing/route-turn-fast.js");
    const deadlineMs = options.deadline ? parseInt(options.deadline, 10) : undefined;
    const client = (options.client?.trim().toLowerCase() || "claude") as ClientKind;
    const skills = options.skills ? parseSkillsCsv(options.skills) : undefined;
    const router = new TurnRouter({
      jevOptions: deadlineMs ? { deadlineMs } : undefined,
      mode: options.mode,
      client,
      skills: skills && Object.keys(skills).length > 0 ? skills : undefined,
      diskCache: options.mode === "off" ? null : openRouteDiskCache(),
    });

    if (options.prewarm && !options.cold && options.mode !== "off" && !isShortcut({ message: turn, client })) {
      await router.prewarm();
    }

    const result = await router.route({ message: turn, client });
    if (options.record || options.mode === "shadow") {
      try {
        result.telemetry.recorded = harnessCommand<{ recorded: boolean }>(["route-observation", "--input-json", JSON.stringify(result.observation)], 1000).recorded;
      } catch {
        result.telemetry.recorded = false;
      }
    }

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      await router.settleWrites(ROUTE_WRITE_SETTLE_MS);
      return;
    }

    console.log("\n=== Jev Turn Route Decision ===");
    console.log(`Turn   : "${turn}"`);
    console.log(`Source : ${result.telemetry.source.toUpperCase()} (${result.telemetry.totalMs.toFixed(1)}ms total, ${result.telemetry.jevMs.toFixed(1)}ms Jev)`);
    console.log(`Tier   : ${result.decision.tier.toUpperCase()} -> Model: ${result.decision.model}`);
    console.log(`Effort : ${result.decision.effort.toUpperCase()}`);
    console.log(`Tools  : [${result.decision.tools.join(", ") || "none"}]`);
    console.log(`Skill  : ${result.decision.skill ?? "none"} (gate: ${result.decision.gateScore.toFixed(2)})`);
    console.log(`Why    :`);
    result.decision.why.forEach((w) => console.log(`  - ${w}`));

    if (options.prompt) {
      const parts = systemPromptParts("SYSTEM_PROMPT_PREFIX_ROSTER", result.decision.skill, {}, result.decision.delegation);
      console.log(`\n=== Prompt Cache-Friendly Suffix ===`);
      console.log(parts.suffix);
    }
    console.log();
    await router.settleWrites(ROUTE_WRITE_SETTLE_MS);
  });

const workers = program
  .command("workers", { hidden: true })
  .description("Inspect and clean up tracked grid worker panes");

workers
  .command("list")
  .description("List tracked grid workers per caller pane with live agent status")
  .option("-j, --json", "Output raw JSON")
  .action(async (options: { json?: boolean }) => {
    const tracked = listAllGridWorkers();
    const client = createHerdrClient();
    const results: Array<{ callerPaneId: string; workerPaneId: string; status: string }> = [];
    for (const item of tracked) {
      const res = await client.getAgent?.(item.workerPaneId);
      const status = res && res.ok ? (readHerdrObservedState(res) ?? "unknown") : "unknown";
      results.push({ callerPaneId: item.callerPaneId, workerPaneId: item.workerPaneId, status });
    }

    if (options.json) {
      console.log(JSON.stringify(results));
      return;
    }

    if (results.length === 0) {
      console.log("No tracked grid workers.");
      return;
    }

    const grouped = new Map<string, Array<{ paneId: string; status: string }>>();
    for (const r of results) {
      const list = grouped.get(r.callerPaneId) ?? [];
      list.push({ paneId: r.workerPaneId, status: r.status });
      grouped.set(r.callerPaneId, list);
    }

    for (const [caller, list] of grouped) {
      console.log(`${caller}:`);
      for (const w of list) {
        console.log(`  ${w.paneId}: ${w.status}`);
      }
    }
  });

workers
  .command("close")
  .description("Close tracked worker panes whose status is idle or done")
  .option("--pane <id>", "Specific worker pane to close")
  .option("--all-idle", "Close all idle or done tracked workers")
  .option("--yes", "Execute the close plan")
  .action(async (options: { pane?: string; allIdle?: boolean; yes?: boolean }) => {
    const tracked = listAllGridWorkers();
    const client = createHerdrClient();
    const candidateIds = options.pane ? [options.pane] : tracked.map((t) => t.workerPaneId);
    const statuses: Record<string, string> = {};
    for (const paneId of new Set(candidateIds)) {
      const res = await client.getAgent?.(paneId);
      statuses[paneId] = res && res.ok ? (readHerdrObservedState(res) ?? "unknown") : "unknown";
    }

    const plan = filterWorkerClosePlan(tracked, statuses, options);

    if (!options.yes) {
      if (plan.length === 0) {
        console.log("Plan: no worker panes to close.");
        return;
      }
      console.log(`Plan: close ${plan.length} worker pane${plan.length === 1 ? "" : "s"}:`);
      for (const item of plan) {
        console.log(`  ${item.paneId} (${item.status}, caller: ${item.callerPaneId})`);
      }
      return;
    }

    if (plan.length === 0) {
      console.log("No matching idle or done worker panes to close.");
      return;
    }

    const outcome = await closeWorkerPanes(client, plan);
    for (const failure of outcome.pruneFailures) {
      console.error(`Could not update worker tracking in ${failure.file}: ${failure.error}`);
      process.exitCode = 1;
    }
    for (const item of plan) {
      const failure = outcome.failed.find((candidate) => candidate.paneId === item.paneId);
      if (failure) {
        console.error(`Could not close ${item.paneId} (${item.status}): ${failure.error}`);
        process.exitCode = 1;
        continue;
      }
      const settlement = outcome.settlements.find((candidate) => candidate.paneId === item.paneId);
      console.log(`Closed ${item.paneId} (${item.status})${settlement ? ` run ${settlement.runId} ${settlement.settled ? "settled" : "not settled"}` : ""}`);
    }
  });

program.command("classify-pane", { hidden: true })
  .description("Classify pane text using Jev")
  .option("--json", "Output raw JSON")
  .action(async (options: { json?: boolean }) => {
    const input = await readClassifyInput(process.stdin);
    let data;
    try {
      data = parseClassifyInput(input);
    } catch (e: any) {
      console.error(e.message);
      process.exit(1);
    }
    const client = getGlobalJevClient();
    let result;
    try {
      result = await classifyPaneText(data, client);
    } catch (error) {
      if (!(error instanceof JevError) || error.failure !== "missing_key") throw error;
      if (options.json) console.log(JSON.stringify({ status: "error", reason: "missing_key" }));
      else console.error("classify-pane: TYPESAFE_API_KEY is not set");
      process.exitCode = 1;
      return;
    }
    if (options.json) {
      console.log(JSON.stringify(result));
    } else {
      console.log(`state=${result.state} attention=${result.attention} blockedReason=${result.blockedReason} activity=${result.activity}`);
    }
  });

program.command("notify", { hidden: true })
  .description("Notify user about pane state (cooldown, escalation)")
  .option("--pane <id>", "Pane ID")
  .option("--name <text>", "Agent name")
  .option("--project <text>", "Project name")
  .option("--task <text>", "Task description")
  .option("--attention <level>", "Attention level (none|soon|now)")
  .option("--reason <reason>", "Reason (approval|question|error|none)")
  .option("--confidence <n>", "Confidence score")
  .option("--native-status <s>", "Native status")
  .option("--agent <label>", "Agent label")
  .option("--jev-state <s>", "Jev state")
  .option("--reason-confidence <n>", "Reason confidence score")
  .option("--dry-run", "Dry run")
  .option("--json", "JSON output")
  .option("--release", "Release escalation")
  .option("--release-stale", "Release stale escalations")
  .option("--release-all", "Release all escalations")
  .option("--owner <id>", "Escalation owner id (<pid>-<instance>)")
  .action(async (options: any) => {
    const { handleNotifyCommand } = await import("./herdr/notify.js");
    const { createProcessCommandAdapter } = await import("./herdr/client.js");
    if (options.confidence !== undefined) options.confidence = parseFloat(options.confidence);
    if (options.reasonConfidence !== undefined) options.reasonConfidence = parseFloat(options.reasonConfidence);
    const result = await handleNotifyCommand(options, createProcessCommandAdapter());
    if (options.json) {
      console.log(JSON.stringify(result));
    }
  });

program.command("rules", { hidden: true })
  .description("Rule engine: check a hook payload from stdin (exit 2 on deny)")
  .argument("<action>", "check")
  .option("--client <name>", "claude or codex (codex turns ask into exit 2)")
  .action(async (action: string, options: { client?: string }) => {
    const { main } = await import("./rules/cli.js");
    process.exit(await main([action, ...(options.client ? ["--client", options.client] : [])]));
  });

program.command("improve", { hidden: true })
  .description("Mine failures into proposals; nothing changes until approve")
  .argument("<action>", "mine|list|show|approve|reject")
  .argument("[id]", "proposal id")
  .option("--events <file>", "route/health events jsonl")
  .option("--failed <file>", "failed-attempts.jsonl")
  .option("--json", "JSON output")
  .option("--dry-run", "mine without writing to the ledger")
  .action(async (action: string, id: string | undefined, options: { events?: string; failed?: string; json?: boolean; dryRun?: boolean }) => {
    const { improveMain } = await import("./improve/cli.js");
    process.exit(await improveMain(action, id, options));
  });

program.command("router", { hidden: true })
  .description("Router shadow tools")
  .argument("<action>", "compare")
  .option("--shadow <file>", "route-shadow.jsonl")
  .option("--log <file>", "external route-log.jsonl")
  .option("--json", "JSON output")
  .action(async (action: string, options: { shadow?: string; log?: string; json?: boolean }) => {
    const { routerMain } = await import("./improve/cli.js");
    process.exit(await routerMain(action, options));
  });

program.command("diff-gate", { hidden: true })
  .description("Fast Jev metadata hygiene pre-filter over local git diff with secret blocking (not a code review; exit 0 pass, 1 blocked verdict, 2 invalid/error)")
  .option("--base <ref>", "Base git ref to diff against HEAD")
  .option("--staged", "Inspect staged diff instead of branch diff")
  .option("--stdin", "Read unified diff from stdin")
  .option("--message <text>", "Commit or PR description to check against diff summary")
  .option("--assert <verdict>", "Expected verdict (ship|revise|block)", "ship")
  .option("--min-p <probability>", "Minimum verdict probability in [0, 1]", "0.7")
  .option("--max-bytes <bytes>", "Maximum raw diff size in bytes", "64000")
  .option("--timeout-ms <ms>", "Jev request deadline in milliseconds")
  .option("--include-redacted-diff", "Opt-in: attach redacted diff excerpt (sends file paths and diff context off-machine)")
  .option("--json", "JSON output")
  .action(async (options: any) => {
    const { diffGateCli } = await import("./gate/diff.js");
    const minP = Number(options.minP);
    const maxBytes = Number(options.maxBytes);
    const timeoutMs = options.timeoutMs !== undefined ? Number(options.timeoutMs) : undefined;
    process.exit(await diffGateCli({
      base: options.base,
      staged: Boolean(options.staged),
      stdin: Boolean(options.stdin),
      message: options.message,
      assertVerdict: options.assert,
      minP,
      maxBytes,
      timeoutMs,
      includeRedactedDiff: Boolean(options.includeRedactedDiff),
      json: Boolean(options.json),
    }));
  });

const statuslineCommand = program
  .command("statusline", { hidden: true })
  .description("Render compact status line for Claude Code and Antigravity CLI (agy) from stdin JSON and local Jev state")
  .option("--width <columns>", "Override terminal width in columns")
  .option("--style <style>", "Statusline style: powerline, arc, or minimal")
  .option("--theme <theme>", "Color theme: arc, tokyo-night, catppuccin, rose-pine, nord, or dark")
  .option("--caps <caps>", "Powerline cap glyph style: powerline, round, or minimal")
  .option("--hud <mode>", "Second-line worker HUD mode: auto, on, or off")
  .option("--ascii", "Render ASCII-only glyphs")
  .option("--plain", "Disable ANSI colors and Powerline glyphs")
  .action(async (options: {
    width?: string;
    style?: string;
    theme?: string;
    caps?: string;
    hud?: string;
    ascii?: boolean;
    plain?: boolean;
  }) => {
    const {
      runStatusLineCli,
      normalizeStatusLineStyle,
      normalizeStatusLineTheme,
      normalizeStatusLineCaps,
      normalizeStatusLineHud,
    } = await import("./statusline/render.js");
    const parsedWidth = options.width !== undefined ? Number(options.width) : undefined;
    const output = await runStatusLineCli({
      width: parsedWidth !== undefined && Number.isFinite(parsedWidth) ? parsedWidth : undefined,
      style: options.style !== undefined ? normalizeStatusLineStyle(options.style) : undefined,
      theme: options.theme !== undefined ? normalizeStatusLineTheme(options.theme) : undefined,
      caps: options.caps !== undefined ? normalizeStatusLineCaps(options.caps) : undefined,
      hud: options.hud !== undefined ? normalizeStatusLineHud(options.hud) : undefined,
      ascii: options.ascii ? true : undefined,
      noColor: options.plain ? true : undefined,
    });
    process.stdout.write(`${output}\n`);
  });

statuslineCommand
  .command("install")
  .description("Install or uninstall herdr-jev statusline in Claude Code and/or Antigravity CLI (agy) settings.json")
  .option("--target <harness>", "Target harness: claude, agy, or all", "claude")
  .option("--style <style>", "Statusline style: powerline, arc, or minimal")
  .option("--theme <theme>", "Color theme: arc, tokyo-night, catppuccin, rose-pine, nord, or dark")
  .option("--caps <caps>", "Powerline cap glyph style: powerline, round, or minimal")
  .option("--hud <mode>", "Second-line worker HUD mode: auto, on, or off")
  .option("--ascii", "Render ASCII-only glyphs")
  .option("--dry-run", "Show diff without modifying settings.json")
  .option("--uninstall", "Restore previous statusLine from backup or remove it")
  .action(async (options: {
    target?: string;
    style?: string;
    theme?: string;
    caps?: string;
    hud?: string;
    ascii?: boolean;
    dryRun?: boolean;
    uninstall?: boolean;
  }) => {
    const parentOpts = statuslineCommand.opts<{
      style?: string;
      theme?: string;
      caps?: string;
      hud?: string;
      ascii?: boolean;
    }>();
    const style = options.style ?? parentOpts.style;
    const theme = options.theme ?? parentOpts.theme;
    const caps = options.caps ?? parentOpts.caps;
    const hud = options.hud ?? parentOpts.hud;
    const ascii = Boolean(options.ascii ?? parentOpts.ascii);
    const { installStatusLineForTargets } = await import("./statusline/install.js");
    const results = installStatusLineForTargets({
      target: options.target as "claude" | "agy" | "all" | undefined,
      style: style as import("./statusline/render.js").StatusLineStyle | undefined,
      theme: theme as import("./statusline/render.js").StatusLineTheme | undefined,
      caps: caps as import("./statusline/render.js").StatusLineCaps | undefined,
      hud: hud as import("./statusline/render.js").StatusLineHudMode | undefined,
      ascii: ascii ? true : undefined,
      dryRun: Boolean(options.dryRun),
      uninstall: Boolean(options.uninstall),
    });
    for (const result of results) {
      if (results.length > 1) console.log(`[${result.target}]`);
      console.log(result.diff);
      if (options.dryRun) {
        console.log(`Dry run (${result.target}): ${result.settingsPath} was not modified.`);
      } else if (!result.changed) {
        console.log(`No changes needed in ${result.settingsPath}.`);
      } else {
        console.log(`${result.action === "uninstall" ? "Restored" : "Updated"} ${result.settingsPath} (backup: ${result.backupPath}).`);
      }
    }
  });

program
  .command("hud", { hidden: true })
  .description("Shared cross-harness terminal HUD for Agents, Evidence, and Health")
  .option("--once", "Render a single ANSI frame and exit")
  .option("--json", "Output aggregated HUD state as JSON")
  .option("--tab <tab>", "Initial tab: agents, evidence, or health", "agents")
  .option("--interval <ms>", "Refresh interval in milliseconds", "1000")
  .action(async (options: { once?: boolean; json?: boolean; tab?: string; interval?: string }) => {
    const { runHud, parseHudTab, parseHudInterval } = await import("./hud/runner.js");
    try {
      parseHudTab(options.tab);
      parseHudInterval(options.interval);
    } catch (error) {
      console.error(`hud: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      return;
    }
    const code = await runHud({
      once: Boolean(options.once),
      json: Boolean(options.json),
      tab: options.tab,
      interval: options.interval,
    });
    if (code !== 0) process.exitCode = code;
  });

const adapterCommand = program
  .command("adapter", { hidden: true })
  .description("Manage native harness adapters");

adapterCommand
  .command("install <target>")
  .description("Install a native harness adapter (opencode, codex, agy)")
  .option("--dry-run", "Preview target paths without writing files")
  .action(async (target: string, options: { dryRun?: boolean }) => {
    const { installAdapter } = await import("./adapters/install.js");
    const result = installAdapter(target, { dryRun: Boolean(options.dryRun) });
    if (options.dryRun) {
      console.log(`Dry run (${result.target}): ${result.sourcePath} -> ${result.destPath} (changed: ${result.changed})`);
      return;
    }
    if (!result.changed) {
      console.log(`Adapter ${result.target} is already up to date at ${result.destPath}.`);
      return;
    }
    console.log(`Installed ${result.target} adapter to ${result.destPath}${result.backedUp ? ` (backup: ${result.backupPath})` : ""}.`);
  });

const themeCommand = program
  .command("theme", { hidden: true })
  .description("Install the Arc skin as a theme in other agent CLIs (pi, opencode, kimi, codex)");

function parseThemeOptions(options: { target?: string; mode?: string }): {
  targets?: import("./theme/arc-map.js").ThemeTarget[];
  mode: import("./theme/arc-map.js").ArcPaletteMode;
} {
  const mode = (options.mode ?? "dark").trim().toLowerCase();
  if (mode !== "dark" && mode !== "light") throw new Error(`Unsupported theme mode "${options.mode}". Supported: dark, light.`);
  if (options.target === undefined) return { mode };
  const known = ["pi", "opencode", "kimi", "codex"] as const;
  const targets = options.target.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
  const unknown = targets.filter((name) => !(known as readonly string[]).includes(name));
  if (targets.length === 0 || unknown.length > 0) {
    throw new Error(`Unsupported theme target "${unknown.join(",") || options.target}". Supported: ${known.join(", ")}. kiro and antigravity have no custom theme support.`);
  }
  return { targets: targets as import("./theme/arc-map.js").ThemeTarget[], mode };
}

function printThemeActions(actions: import("./theme/install.js").ThemeAction[]): void {
  for (const action of actions) {
    console.log(`[${action.target}] ${action.status} ${action.subject}${action.note ? ` (${action.note})` : ""}`);
    if (action.status === "failed") process.exitCode = 1;
  }
}

themeCommand
  .command("install")
  .description("Add Arc theme files to pi, opencode, kimi and codex; --activate also selects the theme")
  .option("--target <list>", "Comma-separated targets: pi, opencode, kimi, codex (default: every installed client)")
  .option("--mode <mode>", "Variant to activate: dark or light", "dark")
  .option("--activate", "Set the client's active theme key (previous value is kept for uninstall)")
  .option("--dry-run", "Show what would change without writing")
  .action(async (options: { target?: string; mode?: string; activate?: boolean; dryRun?: boolean }) => {
    try {
      const { installThemes } = await import("./theme/install.js");
      printThemeActions(installThemes({ ...parseThemeOptions(options), activate: Boolean(options.activate), dryRun: Boolean(options.dryRun) }));
    } catch (error) {
      console.error(`theme: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

themeCommand
  .command("status")
  .description("Show installed Arc theme files and active-theme state per client")
  .option("--json", "Print status as JSON")
  .action(async (options: { json?: boolean }) => {
    try {
      const { themeStatus, UNSUPPORTED_THEME_CLIENTS } = await import("./theme/install.js");
      const statuses = themeStatus();
      if (options.json) {
        console.log(JSON.stringify({ clients: statuses, unsupported: UNSUPPORTED_THEME_CLIENTS }, null, 2));
        return;
      }
      for (const status of statuses) {
        console.log(`[${status.target}] client ${status.client}, theme ${status.activation}${status.current === undefined ? "" : ` (current: ${String(status.current)})`}`);
        for (const file of status.files) console.log(`  ${file.state} ${file.path}`);
      }
      for (const client of UNSUPPORTED_THEME_CLIENTS) console.log(`[${client}] no custom theme support`);
    } catch (error) {
      console.error(`theme: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

themeCommand
  .command("uninstall")
  .description("Restore the previous active theme and remove only the files theme install created")
  .option("--target <list>", "Comma-separated targets: pi, opencode, kimi, codex (default: all recorded)")
  .option("--dry-run", "Show what would change without writing")
  .action(async (options: { target?: string; dryRun?: boolean }) => {
    try {
      const { uninstallThemes } = await import("./theme/install.js");
      printThemeActions(uninstallThemes({ targets: parseThemeOptions(options).targets, dryRun: Boolean(options.dryRun) }));
    } catch (error) {
      console.error(`theme: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

program
  .command("filter-capabilities <query>", { hidden: true })
  .description("Rank the most relevant Skills and MCP servers for a task using Jev System One (with fail-open lexical fallback)")
  .option("--cwd <dir>", "Project directory for project-local skill boost", process.cwd())
  .option("--kind <kind>", "Filter target: both, skills, or mcps", "both")
  .option("--limit <n>", "Max entries per category", "5")
  .option("--no-jev", "Skip Jev API call and use fast local lexical ranking only")
  .option("--json", "Output structured JSON")
  .action(async (query: string, options: { cwd?: string; kind?: string; limit?: string; jev?: boolean; json?: boolean }) => {
    const { filterCapabilitiesWithJev } = await import("./routing/capability-filter.js");
    const kind = options.kind === "skills" || options.kind === "mcps" ? options.kind : "both";
    const limit = Number.parseInt(options.limit ?? "5", 10) || 5;
    const res = await filterCapabilitiesWithJev({
      query,
      cwd: options.cwd,
      kind,
      limit,
      useJev: options.jev !== false,
    });
    if (options.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`[filter-capabilities] source=${res.source}${res.fallbackReason ? ` (${res.fallbackReason})` : ""} scanned=${res.totalScanned.skills} skills / ${res.totalScanned.mcps} mcps (${res.latencyMs}ms, jev=${res.jevMs}ms)`);
    if (res.skills.length) {
      console.log("\nSkills:");
      for (const s of res.skills) {
        console.log(`  - ${s.id}${s.bestPick ? " [BEST]" : ""} (score=${s.score}, jev=${s.jevScore ?? "n/a"}, scope=${s.scope}): ${s.description}`);
      }
    }
    if (res.mcps.length) {
      console.log("\nMCPs:");
      for (const m of res.mcps) {
        console.log(`  - ${m.id} (score=${m.score}, jev=${m.jevScore ?? "n/a"}${m.tags.length ? `, tags=${m.tags.join(",")}` : ""}): ${m.description}`);
      }
    }
  });

const capabilitiesCmd = program
  .command("capabilities", { hidden: true })
  .description("Select, save, and compile on-demand MCP servers and skills for a project or task");

capabilitiesCmd
  .command("select")
  .description("Interactively or deterministically select MCPs and skills and emit client flags")
  .option("--task <text>", "Task query for Jev capability ranking")
  .option("--cwd <dir>", "Project directory for .herdr-jev.json and local skills", process.cwd())
  .option("-c, --client <client>", "Target client: claude, codex, opencode, kimi, agy")
  .option("--save-project", "Save resolved selection to <cwd>/.herdr-jev.json")
  .option("--print-flags", "Print shell-ready client CLI flags and env summary")
  .option("--json", "Output resolved capability plan and compiled flags as JSON")
  .option("--no-project-config", "Ignore .herdr-jev.json project capability config")
  .option("--mcp <csv>", "Comma-separated MCP server IDs to enable")
  .option("--mcp-tags <csv>", "Comma-separated capability tags (e.g. browser,postgres,deploy)")
  .option("--skills <csv>", "Comma-separated skill IDs to load")
  .option("--all-mcps", "Disable MCP filtering and keep all configured MCPs")
  .option("--all-skills", "Disable skill filtering and keep all installed skills")
  .option("--no-jev", "Skip Jev API call and use fast local lexical ranking only")
  .action(async (options: {
    task?: string;
    cwd?: string;
    client?: string;
    saveProject?: boolean;
    printFlags?: boolean;
    json?: boolean;
    projectConfig?: boolean;
    mcp?: string;
    mcpTags?: string;
    skills?: string;
    allMcps?: boolean;
    allSkills?: boolean;
    jev?: boolean;
  }) => {
    const cwd = options.cwd ?? process.cwd();
    let plan = await resolveCapabilityPlan({
      query: options.task,
      cwd,
      client: options.client as ClientKind | undefined,
      mcpCsv: options.mcp,
      mcpTagsCsv: options.mcpTags,
      skillsCsv: options.skills,
      allMcps: options.allMcps,
      allSkills: options.allSkills,
      noProjectConfig: options.projectConfig === false,
      useJev: options.jev !== false,
    });

    let shouldSave = Boolean(options.saveProject);
    const interactiveAllowed = !options.json && !options.printFlags && Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (interactiveAllowed) {
      const outcome = await runInteractiveCapabilityPicker(plan);
      if (outcome.cancelled) {
        console.error("[herdr-jev] Capability selection cancelled.");
        process.exitCode = 1;
        return;
      }
      plan = applyInteractiveOutcomeToPlan(plan, outcome);
      if (outcome.saveRequested) shouldSave = true;
    }

    const savedProjectConfigPath = shouldSave
      ? saveProjectCapabilityConfig(cwd, buildProjectConfigFromPlan(plan))
      : undefined;

    const compiled = compileClientCapabilityLaunch({
      client: plan.client,
      plan,
    });

    const recommendedMcpFlags = {
      client: compiled.client,
      flags: compiled.flags,
      env: compiled.env,
      mcps: plan.mcp.selected,
      skills: plan.skills.selected,
      notes: compiled.notes,
      shellSummary: formatShellFlagsSummary(compiled),
      ...(compiled.profilePath ? { profilePath: compiled.profilePath } : {}),
      ...(compiled.skillsDir ? { skillsDir: compiled.skillsDir } : {}),
    };

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            cwd: plan.cwd,
            client: plan.client,
            source: plan.source,
            projectConfigPath: savedProjectConfigPath ?? plan.projectConfigPath,
            mcp: {
              mode: plan.mcp.mode,
              selected: plan.mcp.selected,
              alwaysOn: plan.mcp.alwaysOn,
              onDemand: plan.mcp.onDemand,
              tags: plan.mcp.tags,
              excluded: plan.mcp.excluded,
            },
            skills: {
              mode: plan.skills.mode,
              selected: plan.skills.selected,
              pinned: plan.skills.pinned,
              suggested: plan.skills.suggested,
              excluded: plan.skills.excluded,
              maxAuto: plan.skills.maxAuto,
            },
            recommendedMcpFlags,
            ...(savedProjectConfigPath ? { savedProjectConfigPath } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (options.printFlags) {
      if (recommendedMcpFlags.shellSummary) {
        console.log(recommendedMcpFlags.shellSummary);
      }
      if (savedProjectConfigPath) {
        console.error(`[herdr-jev] Saved ${savedProjectConfigPath}`);
      }
      if (compiled.notes.length > 0) {
        console.error(`[herdr-jev] Notes: ${compiled.notes.join("; ")}`);
      }
      return;
    }

    console.log(`[capabilities] client=${plan.client} source=${plan.source} cwd=${plan.cwd}`);
    if (savedProjectConfigPath) {
      console.log(`  saved: ${savedProjectConfigPath}`);
    } else if (plan.projectConfigPath) {
      console.log(`  config: ${plan.projectConfigPath}`);
    }
    console.log(`  mcps (${plan.mcp.mode}): ${plan.mcp.selected.join(", ") || "(none)"}`);
    console.log(`  skills (${plan.skills.mode}): ${plan.skills.selected.join(", ") || "(none)"}`);
    if (recommendedMcpFlags.shellSummary) {
      console.log(`  flags: ${recommendedMcpFlags.shellSummary}`);
    }
    if (compiled.notes.length > 0) {
      console.log(`  notes: ${compiled.notes.join("; ")}`);
    }
  });

program
  .command("commands", { hidden: true })
  .description("List all commands including internal and plumbing subcommands")
  .option("--json", "Print command inventory as JSON")
  .action((options: { json?: boolean }) => {
    const visible: Array<{ name: string; description: string }> = [];
    const internal: Array<{ name: string; description: string }> = [];
    for (const cmd of program.commands) {
      const entry = { name: cmd.name(), description: cmd.description() };
      if ((cmd as unknown as { _hidden?: boolean })._hidden) internal.push(entry);
      else visible.push(entry);
    }
    if (options.json) {
      console.log(JSON.stringify({ everyday: visible, internal }, null, 2));
      return;
    }
    console.log("Everyday commands:");
    for (const c of visible) console.log(`  ${c.name.padEnd(22)} ${c.description}`);
    console.log("\nInternal & plumbing commands:");
    for (const c of internal) console.log(`  ${c.name.padEnd(22)} ${c.description}`);
  });

const userErrorSentences: Record<string, string> = {
  invalid_run_id: "run id is invalid (invalid_run_id)",
  from_failed_required: "retry requires --from-failed (from_failed_required)",
  invalid_mod_request: "mod request is invalid or too large (invalid_mod_request)",
  resume_repository_mismatch: "run belongs to a different repository; pass the original --cwd (resume_repository_mismatch)",
};

try {
  await program.parseAsync(process.argv);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`error: ${userErrorSentences[message] ?? message}`);
  process.exitCode = 1;
}
