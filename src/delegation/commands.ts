import type { Command } from "commander";
import { isHarnessAvailable, resolveHarnessDelegation } from "../harness/bridge.js";
import { selectExecutionBackend } from "../harness/backend/select.js";
import type { BackendId } from "../harness/backend/types.js";
import { createDeterministicFallback, triageTaskWithJev } from "../triage/client.js";
import { DELEGATION_PRESETS, activeDelegationSelection, explicitDelegationSelection, ignoredDelegationPresetEnv, localDelegationClients, writeDelegationSelection } from "./presets.js";

function executionNote(): { execution: BackendId; note: string } {
  const execution = selectExecutionBackend().id;
  if (execution === "ai-harness") return { execution, note: "Execution: runs on ai-harness; choose a preset with `delegation use` to run it locally." };
  const why = explicitDelegationSelection() ? "preset chosen explicitly" : !isHarnessAvailable() ? "ai-harness not installed" : "ai-harness reports delegation inactive";
  return { execution, note: `Execution: runs locally in herdr-jev (${why}).` };
}

export function registerDelegationCommands(program: Command) {
  const delegation = program.command("delegation", { hidden: true }).description("Inspect and choose the delegation preset");

  delegation.command("show").description("Show the active preset, where it came from and the available clients")
    .option("-c, --client <client>", "Session client", "claude")
    .option("--json", "Output JSON")
    .action((opts: { client: string; json?: boolean }) => {
      const available = localDelegationClients(opts.client);
      const active = activeDelegationSelection(available);
      resolveHarnessDelegation(opts.client, true);
      const { execution, note } = executionNote();
      const ignored = ignoredDelegationPresetEnv();
      if (opts.json) return console.log(JSON.stringify({ active, available, execution, ...(ignored ? { ignoredEnv: ignored } : {}), presets: Object.values(DELEGATION_PRESETS) }));
      console.log(`Active: ${active.name} (${active.source})`);
      console.log(`Available clients: ${available.join(", ") || "none"}`);
      if (ignored) console.log(`Ignored HERDR_JEV_DELEGATION_PRESET=${JSON.stringify(ignored.slice(0, 40))}: not a known preset.`);
      console.log(note);
      for (const preset of Object.values(DELEGATION_PRESETS)) console.log(`  ${preset.name}: ${preset.description}`);
    });

  delegation.command("use <preset>").description("Choose a delegation preset; it outranks AI Harness and the setup default")
    .action((name: string) => {
      if (!Object.hasOwn(DELEGATION_PRESETS, name)) throw new Error(`Unknown delegation preset: ${name}. Valid presets: ${Object.keys(DELEGATION_PRESETS).join(", ")}`);
      writeDelegationSelection(name, "user");
      console.log(`Delegation preset set to ${name}.`);
    });

  delegation.command("plan <task>").description("Print the delegation plan resolved for a task")
    .option("-c, --client <client>", "Session client", "claude")
    .option("--complexity <level>", "Task complexity: trivial, routine, moderate or architectural; skips triage")
    .option("--offline", "Skip the Jev call and use the deterministic triage fallback")
    .option("--json", "Output JSON")
    .action(async (task: string, opts: { client: string; complexity?: string; offline?: boolean; json?: boolean }) => {
      const triage = opts.complexity ? undefined : opts.offline ? createDeterministicFallback(task, "offline", 0) : await triageTaskWithJev(task);
      const complexity = opts.complexity ?? triage!.complexity;
      const decision = resolveHarnessDelegation(opts.client, complexity === "moderate" || complexity === "architectural", { complexity, effort: triage?.effort });
      const { execution, note } = executionNote();
      if (opts.json) return console.log(JSON.stringify({ complexity, decision, execution }));
      if (decision.mode === "direct") return console.log(`Direct: ${decision.reason} (${complexity})\n${note}`);
      const stage = (target: { client?: string; model: string; effort?: string }) => `${target.client ?? decision.profile.client}/${target.model}${target.effort ? ` (${target.effort})` : ""}`;
      console.log(`Delegate: ${decision.profile.id} (${complexity})`);
      console.log(`Implementer: ${stage(decision.profile.executor)}`);
      console.log(`Reviewer: ${stage(decision.profile.reviewer)}`);
      console.log(note);
    });
}
