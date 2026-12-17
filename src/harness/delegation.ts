import { harnessCommand, harnessDelegationInactive, noteDelegationInactive } from "./binary.js";
import { parseDecision, type DelegationInput, type HarnessDecision } from "./decision.js";
import { explicitDelegationSelection, resolveLocalDelegation } from "../delegation/presets.js";

export function resolveHarnessDelegation(client: string, substantive: boolean, input: DelegationInput = {}): HarnessDecision {
  const explicit = explicitDelegationSelection();
  if (explicit) return resolveLocalDelegation(client, substantive, input, explicit);
  if (harnessDelegationInactive()) return resolveLocalDelegation(client, substantive, input);
  try {
    const decision = parseDecision(harnessCommand<unknown>(["delegation-plan", "--client", client,
      "--work", substantive ? "substantive" : "simple", "--role", input.role ?? "advisor",
      ...(input.model ? ["--model", input.model] : []),
      ...(input.availableModels?.length ? ["--available-models", input.availableModels.join(",")] : []),
      ...(input.complexity ? ["--complexity", input.complexity] : []),
      ...(input.effort ? ["--effort", input.effort] : []),
      ...(input.availableClients?.length ? ["--available-clients", input.availableClients.join(",")] : [])]));
    return decision ?? { mode: "direct", reason: "invalid_delegation_plan" };
  } catch (error) {
    if (noteDelegationInactive(error) || error instanceof Error && error.message === "harness_unavailable") return resolveLocalDelegation(client, substantive, input);
    const reason = error instanceof Error && /^[a-z][a-z0-9_]*$/.test(error.message) ? error.message : "harness_unavailable";
    return { mode: "direct", reason };
  }
}
