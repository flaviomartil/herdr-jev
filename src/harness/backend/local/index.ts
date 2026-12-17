import type { ExecutionBackend } from "../types.js";
import { inspectLocalMod, recordLocalMod } from "./mod.js";
import { localReview } from "./review.js";
import { localRuns } from "./runs.js";
import { createWorker, listRuns, settleWorker, workerProjection, workerStatus } from "./workers.js";

function attempt<T>(action: () => T): T | null {
  try { return action(); } catch { return null; }
}

export const localBackend: ExecutionBackend = {
  id: "local",
  create: (request, planned) => localRuns.create(request, planned),
  run: (action, request) => {
    switch (action) {
      case "claim": return localRuns.claim(request);
      case "observe": return localRuns.observe(request);
      case "ack": return localRuns.ack(request);
      case "prompt-claim": return localRuns.promptClaim(request);
      case "settle": return localRuns.settle(request);
      case "verify": return localRuns.verify(request);
      case "status": return workerStatus(String(request.id)) ?? localRuns.status(request);
      case "project": {
        const worker = workerStatus(String(request.id));
        return worker ? workerProjection(worker) : localRuns.project(request);
      }
      case "handoff": return localRuns.handoff(request);
    }
  },
  reviewStatus: (identity) => localReview.status(identity),
  reviewFindings: (identity, options) => localReview.findings(identity, options?.reviewScope),
  reviewVerify: (request, options) => localReview.verify(request, options),
  reviewJudge: (request, options) => localReview.judge(request, options),
  createWorker: (request) => attempt(() => createWorker(request)),
  settleWorker: (request) => attempt(() => settleWorker(request)),
  list: (request) => attempt(() => listRuns(request)),
  listAsync: async (request) => attempt(() => listRuns(request)),
  modDelegation: (request, action) => (action === "status" ? inspectLocalMod(request) : recordLocalMod(request)),
};
export { hasLocalRun, hasLocalReview } from "./store.js";
