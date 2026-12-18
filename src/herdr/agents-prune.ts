import { createHerdrClient, type HerdrClient } from "./client.js";
import { parseLivePanes } from "./agents.js";
import {
  pruneGridRecordsWhere,
  readGridRecordsByCaller,
  settleDeadRecords,
  type GridWorkerRecord,
  type PruneFailure,
  type WorkerSettlement,
} from "./launcher.js";
import { sameServerIdentity, type HerdrServerIdentity, type SocketInstanceReader } from "./server-identity.js";
import { classifyRecord, type PaneListing } from "./stale-records.js";

export interface PruneCandidate {
  callerPaneId: string;
  record: GridWorkerRecord;
  server: HerdrServerIdentity;
  serverState: "replaced" | "gone";
}

export interface AgentsPrunePlan {
  listing: "available" | "unavailable";
  dead: PruneCandidate[];
  alive: number;
  legacy: number;
  unverifiable: number;
}

export interface AgentsPruneDeps {
  stateDir?: string;
  client?: HerdrClient;
  instanceReader?: SocketInstanceReader;
}

export interface AgentsPruneResult {
  removed: GridWorkerRecord[];
  settlements: WorkerSettlement[];
  failures: PruneFailure[];
}

async function readServerListing(client: HerdrClient): Promise<PaneListing | null> {
  try {
    if (!client.listPanes) return null;
    const res = await client.listPanes();
    if (!res.ok) return null;
    const panes = parseLivePanes(res.stdout);
    return panes ? { scope: "all", panes } : null;
  } catch {
    return null;
  }
}

export async function planAgentsPrune(deps: AgentsPruneDeps = {}): Promise<AgentsPrunePlan> {
  const listing = await readServerListing(deps.client ?? createHerdrClient());
  const plan: AgentsPrunePlan = { listing: listing ? "available" : "unavailable", dead: [], alive: 0, legacy: 0, unverifiable: 0 };
  for (const { callerPaneId, records } of readGridRecordsByCaller(deps.stateDir)) {
    for (const record of records) {
      const verdict = classifyRecord(record, listing, deps.instanceReader);
      if (verdict.kind === "dead") plan.dead.push({ callerPaneId, record, server: verdict.server, serverState: verdict.serverState });
      else if (verdict.kind === "alive") plan.alive += 1;
      else if (verdict.kind === "legacy") plan.legacy += 1;
      else plan.unverifiable += 1;
    }
  }
  return plan;
}

export function applyAgentsPrune(plan: AgentsPrunePlan, stateDir?: string): AgentsPruneResult {
  if (plan.dead.length === 0) return { removed: [], settlements: [], failures: [] };
  const failures: PruneFailure[] = [];
  const { settlements, kept } = settleDeadRecords(plan.dead.map((candidate) => candidate.record));
  const removed = pruneGridRecordsWhere(
    (record, callerPaneId) => plan.dead.some((candidate) =>
      candidate.callerPaneId === callerPaneId && candidate.record.paneId === record.paneId && sameServerIdentity(candidate.server, record.server)),
    stateDir,
    { failures, kept },
  );
  return { removed, settlements, failures };
}

export function describeAgentsPrune(plan: AgentsPrunePlan, result?: AgentsPruneResult): string {
  const lines: string[] = [];
  const mode = result ? "applied" : "dry run";
  lines.push(`agents prune (${mode}): ${plan.dead.length} provably dead, ${plan.legacy} legacy without server identity (kept), ${plan.unverifiable} unverifiable (kept), ${plan.alive} alive`);
  if (plan.listing === "unavailable") {
    lines.push("Herdr returned no server-wide pane listing: nothing can be proven dead.");
  }
  for (const candidate of plan.dead) {
    lines.push(`  dead  ${candidate.record.paneId}  ${candidate.record.handle ?? "-"}  caller ${candidate.callerPaneId}  server ${candidate.server.socket} (${candidate.serverState})`);
  }
  if (result) {
    lines.push(`Removed ${result.removed.length} of ${plan.dead.length} records.`);
    for (const failure of result.failures) lines.push(`  failed  ${failure.file}: ${failure.error}`);
  } else if (plan.dead.length > 0) {
    lines.push("Nothing was removed. Run `herdr-jev agents prune --apply` to remove these records.");
  } else {
    lines.push("Nothing to remove.");
  }
  return lines.join("\n");
}

export function agentsPruneJson(plan: AgentsPrunePlan, result?: AgentsPruneResult): Record<string, unknown> {
  return {
    applied: !!result,
    listing: plan.listing,
    counts: { dead: plan.dead.length, legacy: plan.legacy, unverifiable: plan.unverifiable, alive: plan.alive },
    dead: plan.dead.map((candidate) => ({
      paneId: candidate.record.paneId,
      handle: candidate.record.handle ?? null,
      callerPaneId: candidate.callerPaneId,
      server: candidate.server,
      serverState: candidate.serverState,
    })),
    ...(result ? { removed: result.removed.length, failures: result.failures } : {}),
  };
}
