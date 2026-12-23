import type { Command } from "commander";
import { join } from "node:path";
import { runDir } from "../panes/events.js";
import { listRunHistory } from "./run-history.js";
import { filterTraceSpans, formatTrace } from "./trace.js";
import { formatRadar, radarJobs, validateRadar, findGraphCycle } from "../herdr/radar-deps.js";
import { formatDiff, readDiffFile } from "./turn-diff.js";

export function registerReviewCommands(program: Command) {
  const hidden = { hidden: true };
  program.command("trace [run]", hidden).description("Inspect recorded tool spans").option("--failed").option("--slow").option("--model <model>").option("--json")
    .action((run, opts) => {
      const spans = filterTraceSpans({ subagent: run, model: opts.model, minMs: opts.slow ? 30000 : undefined,
        status: opts.failed ? ["error", "timeout", "blocked"] : undefined });
      console.log(opts.json ? JSON.stringify(spans) : formatTrace(spans));
    });

  program.command("turn-diff <run> <span>", hidden).description("Show a recorded turn diff").action((run, span) => {
    if (!/^[a-f0-9-]{36}$/.test(span)) throw new Error("Invalid span ID");
    const diff = readDiffFile(join(runDir(run), span + ".diff"));
    console.log(formatDiff(diff).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""));
  });

  program.command("radar-deps [run]", hidden).description("Inspect run dependencies").option("--json").action((run, opts) => {
    const entry = listRunHistory(undefined, Number.MAX_SAFE_INTEGER).find(row => !run || row.id === run);
    if (!entry) throw new Error("Run unavailable");
    const tasks = entry.projection.tasks ?? entry.projection.stages;
    if (!Array.isArray(tasks)) throw new Error("Missing stages");
    const graph = radarJobs(tasks);
    const problems = validateRadar(graph);
    const cycle = findGraphCycle(graph);
    if (cycle) problems.push("Cycle " + cycle.join(" → "));
    console.log(opts.json ? JSON.stringify({ run: entry.id, graph, problems }) : [entry.id, formatRadar(graph), ...problems].join("\n"));
    if (problems.length) process.exitCode = 1;
  });

  program.command("presets [name]", hidden).description("Inspect capability presets").action(async name => {
    const api = await import("../routing/capability-presets.js");
    if (!name) return console.log(api.listCapabilityPresets().map(p => p.name).join("\n"));
    const preset = api.resolveCapabilityPreset(name);
    if (!preset) throw new Error(`Unknown preset: ${name}. Valid presets: ${api.listCapabilityPresets().map(p => p.name).join(", ")}`);
    const { ok, checks, problems } = api.preflightCapabilityPreset(preset);
    console.log(JSON.stringify({ ok, checks, problems }));
    if (!ok) process.exitCode = 1;
  });

  program.command("mobile", hidden).description("Start the local mobile API").option("--port <port>", "Loopback port", "0").action(async opts => {
    if (!/^(0|[1-9][0-9]{0,4})$/.test(opts.port) || Number(opts.port) > 65535) throw new Error("Invalid port");
    const { startHttpServer } = await import("../server/http-server.js");
    const app = await startHttpServer({ enabled: true, token: process.env.HERDR_JEV_MOBILE_TOKEN, port: Number(opts.port) });
    console.log(app.url);
    const stop = () => { void app.close(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });

  const approvals = program.command("approvals", hidden).description("Manage explicit approval requests").option("--json").action(async opts => {
    const api = await import("../gate/approvals.js");
    const items = api.listApprovals();
    console.log(opts.json ? JSON.stringify(items) : api.formatApprovals(items));
  });

  const addPlanOptions = (command: Command) => command
    .requiredOption("--session-id <id>", "Session binding")
    .requiredOption("--operation-id <id>", "Operation binding")
    .requiredOption("--tool <tool>", "Requested tool")
    .requiredOption("--summary <summary>", "Request summary")
    .option("--model <model>")
    .option("--cwd <cwd>")
    .option("--prompt <prompt>")
    .option("--danger <level>");
  const planFromOptions = (id: string, opts: { sessionId: string; operationId: string; tool: string; summary: string; model?: string; cwd?: string; prompt?: string; danger?: "low" | "medium" | "high" }) => ({
    id, sessionId: opts.sessionId, operationId: opts.operationId, tool: opts.tool, summary: opts.summary,
    model: opts.model, cwd: opts.cwd, prompt: opts.prompt, danger: opts.danger,
  });
  addPlanOptions(approvals.command("request <id>").description("Create a bound approval request"))
    .action(async (id, opts) => {
      const api = await import("../gate/approvals.js");
      console.log(JSON.stringify(api.createApproval(planFromOptions(id, opts))));
    });
  approvals.command("list").description("List approval requests").option("--json").action(async opts => {
    const api = await import("../gate/approvals.js");
    const items = api.listApprovals();
    console.log(opts.json || approvals.opts().json ? JSON.stringify(items) : api.formatApprovals(items));
  });
  approvals.command("decide <id> <decision>").description("Record a bound approval decision")
    .requiredOption("--session-id <id>", "Session binding")
    .requiredOption("--operation-id <id>", "Operation binding")
    .option("--by <name>", "Decision author", "user")
    .action(async (id, decision, opts) => {
      const api = await import("../gate/approvals.js");
      console.log(JSON.stringify(api.recordApprovalDecision(id, decision, { sessionId: opts.sessionId, operationId: opts.operationId }, opts.by)));
    });
  addPlanOptions(approvals.command("recover <id>").description("Recover a decision for the exact request"))
    .action(async (id, opts) => {
      const api = await import("../gate/approvals.js");
      console.log(JSON.stringify(api.recoverApproval(planFromOptions(id, opts))));
    });

  const checkpoint = program.command("checkpoint", hidden).description("Manage repository checkpoints");
  checkpoint.command("create <message>").description("Create a checkpoint").option("--include-untracked").action(async (message, opts) => {
    const api = await import("./checkpoints.js");
    console.log(JSON.stringify(api.createCheckpoint({ id: crypto.randomUUID(), message, includeUntracked: opts.includeUntracked })));
  });
  checkpoint.command("list").description("List checkpoints").action(async () => {
    const api = await import("./checkpoints.js");
    console.log(api.formatCheckpoints(api.listCheckpoints()));
  });
  checkpoint.command("rollback <id>").description("Preview or confirm a rollback").option("--confirm <preview-token>").action(async (id, opts) => {
    const api = await import("./checkpoints.js");
    const cp = api.getCheckpoint(id);
    if (!cp) throw new Error("Unknown checkpoint");
    if (!opts.confirm) return console.log(JSON.stringify(api.previewRollback(cp)));
    const result = api.rollbackTo(cp, { confirm: true, expectedToken: opts.confirm });
    if (!result.ok) throw new Error(result.error);
    console.log(JSON.stringify(result));
  });
}
