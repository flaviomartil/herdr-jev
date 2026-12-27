import { emitWorkerTelemetry, reportHcStatus, runWorkerDetailed } from "../panes/worker-run.js";
import type { WorkerCli, WorkerOptions } from "../panes/worker-run.js";
import { redactSecrets } from "../herdr/pane-text.js";
import { appendEvent } from "../panes/events.js";
import { Health } from "./health.js";
import { runChain } from "./failover.js";
import type { Target } from "./failover.js";

export interface FailoverWorkerOptions extends Omit<WorkerOptions, "cli"> {
  cli: WorkerCli;
  chain?: Target[];
  health?: Health;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  setTitle?: (title: string) => void;
  maxAttempts?: number;
}

const realSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export async function runWorkerFailover(opts: FailoverWorkerOptions): Promise<number> {
  const env = opts.env ?? process.env;
  const echo = opts.echo ?? ((line: string) => process.stdout.write(`${line}\n`));
  const health = opts.health ?? new Health({ env });
  const primary: Target = { cli: opts.cli, model: opts.model, ...(opts.effort ? { effort: opts.effort } : {}), ...(opts.account ? { account: opts.account } : {}) };
  const chain = [primary, ...(opts.chain ?? []).filter((t) => t.cli !== primary.cli || t.model !== primary.model || t.account !== primary.account)];
  const startedAt = Date.now();
  let attemptCount = 0;
  let lastOutput = "";
  let lastResult = "";
  let lastCli: string = opts.cli;
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const s of signals) process.on(s, onSignal);
  try {
    const code = await runChain(chain, {
      health,
      now: opts.now ?? Date.now,
      sleep: opts.sleep ?? realSleep,
      random: opts.random,
      signal: controller.signal,
      maxAttempts: opts.maxAttempts,
      echo,
      setTitle: opts.setTitle,
      emit: (event) => appendEvent(opts.runId, event, env),
      runAttempt: async (target) => {
        attemptCount += 1;
        lastCli = target.cli;
        try {
          const report = await runWorkerDetailed({ ...opts, cli: target.cli, model: target.model, account: target.account, effort: target.effort ?? opts.effort, finalExit: false });
          lastOutput = report.output;
          lastResult = report.result;
          return report;
        } catch (error) {
          lastOutput = error instanceof Error ? error.message : String(error);
          throw error;
        }
      },
    });
    const safeOutput = redactSecrets(lastOutput);
    const tail = code === 0 ? "" : safeOutput.slice(-4000) || `failover ended with ${code}`;
    const safeResult = lastResult ? redactSecrets(lastResult) : "";
    const outcome = code === 0 ? "done" : code === 124 ? "timeout" : code === 130 ? "interrupted" : "failed";
    appendEvent(opts.runId, { type: "exit", code, outcome, tail, ...(code === 0 && safeResult ? { result: safeResult } : {}) }, env);
    reportHcStatus(env, lastCli, code === 0 ? "idle" : "error", opts.agentStatus);
    if (!opts.telemetryOwned) {
      emitWorkerTelemetry({
        runId: opts.runId,
        cli: opts.cli,
        model: opts.model,
        effort: opts.effort,
        cwd: opts.cwd,
        promptBytes: 0,
        outcome,
        result: lastResult,
        latencyMs: Date.now() - startedAt,
        retryCount: Math.max(0, attemptCount - 1),
        escalated: attemptCount > 1,
        env,
      });
    }
    return code;
  } finally {
    for (const s of signals) process.off(s, onSignal);
  }
}
