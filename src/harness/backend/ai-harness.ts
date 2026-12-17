import { externalRun, harnessCommand } from "../binary.js";
import { harnessProbeAsync, type ProbeOptions } from "../process-scope.js";
import type { ExecutionBackend, ReviewIdentity, ReviewRunRequest } from "./types.js";

function identityArgs(identity: ReviewIdentity): string[] {
  return ["--client", identity.client, "--session", identity.session, "--cwd", identity.cwd];
}

function reviewArgs(command: "review-verify" | "review-judge", request: ReviewRunRequest): string[] {
  return [command, ...identityArgs(request), "--command-json", request.commandJson,
    ...(request.scopes ? ["--scopes", request.scopes.join(",")] : []),
    ...(request.scope ? ["--scope", request.scope] : []),
    ...(request.timeoutMs !== undefined ? ["--timeout-ms", String(request.timeoutMs)] : []),
    ...(request.reviewBase ? ["--review-base", request.reviewBase, "--review-workspace"] : [])];
}

const acceptJson = (options: ProbeOptions = {}): ProbeOptions => ({ acceptNonZeroJson: true, ...options });

export const aiHarnessBackend: ExecutionBackend = {
  id: "ai-harness",
  create: (request) => externalRun("create", request),
  run: (action, request) => externalRun(action, request),
  reviewStatus: (identity, options) => harnessProbeAsync(["review-status", ...identityArgs(identity)], acceptJson(options)),
  reviewFindings: (identity, options) => harnessProbeAsync(["review-findings", ...identityArgs(identity), ...(options?.reviewScope ? ["--scope", options.reviewScope] : [])], acceptJson(options)),
  reviewVerify: (request, options) => harnessProbeAsync(reviewArgs("review-verify", request), acceptJson(options)),
  reviewJudge: (request, options) => harnessProbeAsync(reviewArgs("review-judge", request), acceptJson(options)),
  modDelegation: (request, action) => harnessCommand(["mod-delegation", ...(action === "status" ? ["--action", "status"] : []), "--request-json", JSON.stringify(request)]),
};
