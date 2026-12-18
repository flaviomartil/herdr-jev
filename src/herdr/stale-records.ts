import type { GridWorkerRecord } from "./launcher.js";
import { readSocketInstance, serverInstanceState, type HerdrServerIdentity, type SocketInstanceReader } from "./server-identity.js";

export interface LivePane {
  paneId: string;
  terminalId?: string;
}

export interface PaneListing {
  scope: "all" | "tab";
  panes: readonly LivePane[];
}

export type RecordVerdict =
  | { kind: "alive" }
  | { kind: "legacy" }
  | { kind: "unverifiable"; reason: "no_server_listing" | "server_still_present" | "server_unknown" }
  | { kind: "dead"; server: HerdrServerIdentity; serverState: "replaced" | "gone" };

export function paneIsListed(record: GridWorkerRecord, listing: PaneListing): boolean {
  return listing.panes.some((pane) => pane.paneId === record.paneId || (!!record.terminalId && pane.terminalId === record.terminalId));
}

export function classifyRecord(
  record: GridWorkerRecord,
  listing: PaneListing | null,
  read: SocketInstanceReader = readSocketInstance,
): RecordVerdict {
  if (listing && paneIsListed(record, listing)) return { kind: "alive" };
  if (!record.server) return { kind: "legacy" };
  if (!listing || listing.scope !== "all") return { kind: "unverifiable", reason: "no_server_listing" };
  const state = serverInstanceState(record.server, read);
  if (state === "same") return { kind: "unverifiable", reason: "server_still_present" };
  if (state === "unknown") return { kind: "unverifiable", reason: "server_unknown" };
  return { kind: "dead", server: record.server, serverState: state };
}
