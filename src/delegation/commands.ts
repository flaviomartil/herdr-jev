import type { Command } from "commander";
import { isHarnessAvailable, resolveHarnessDelegation } from "../harness/bridge.js";
import { createDeterministicFallback, triageTaskWithJev } from "../triage/client.js";
import { DELEGATION_PRESETS, activeDelegationSelection, explicitDelegationSelection, localDelegationClients, writeDelegationSelection } from "./presets.js";

function executionNote(): { execution: "ai-harness" | "unavailable"; note: string } {
  return isHarnessAvailable()
    ? { execution: "ai-harness", note: "Execution: while ai-harness is installed, route, plan and mod-route follow its own decision; a chosen preset only changes delegation plan and review." }
    : { execution: "unavailable", note: "Execution: without ai-harness a preset produces a plan, but route and mod-route cannot launch its stages." };
}

export function explicitPresetNote(): string | undefined {
  return explicitDelegationSelection() ? executionNote().note : undefined;
}

export function registerDelegationCommands(program: Command) {
  const delegation = program.command("delegation", { hidden: true }).description("Inspect and choose the delegation preset");

  delegation.command("show").description("Show the active preset, where it came from and the available clients")
    .option("-c, --client <client>", "Session client", "claude")
    .option("--json", "Output JSON")
    .action((opts: { client: string; json?: boolean }) => {
      const available = localDelegationClients(opts.client);
      const active = activeDelegationSelection(available);
      const { execution, note } = executionNote();
      if (opts.json) return console.log(JSON.stringify({ active, available, execution, presets: Object.values(DELEGATION_PRESETS) }));
      console.log(`Active: ${active.name} (${active.source})`);
      console.log(`Available clients: ${available.join(", ") || "none"}`);
      console.log(note);
      for (const preset of Object.values(DELEGATION_PRESETS)) console.log(`  ${preset.name}: ${preset.description}`);
    });

  delegation.command("use <preset>").description("Choose a delegation preset; it outranks AI Harness and the setup default")
    .action((name: string) => {
      if (!Object.hasOwn(DELEGATION_PRESETS, name)) throw new Error(`Unknown delegation preset: ${name}`);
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
