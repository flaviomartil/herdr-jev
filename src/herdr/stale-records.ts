import type { GridWorkerRecord } from "./launcher.js";
import { serverInstanceState, type HerdrServerIdentity, type SocketInstanceReader, type SocketProbeResult } from "./server-identity.js";

export interface LivePane {
  paneId: string;
  terminalId?: string;
}

export interface ListingSource {
  socket: string;
  instance: string;
}

export interface PaneListing {
  scope: "all" | "tab";
  panes: readonly LivePane[];
  source?: ListingSource | null;
}

export function sameListingSource(left: ListingSource | null, right: ListingSource | null): boolean {
  if (!left || !right) return left === right;
  return left.socket === right.socket && left.instance === right.instance;
}

export interface ServerAccess {
  listingSource(): ListingSource | null;
  listAt(socket: string, fresh?: boolean): Promise<PaneListing | null>;
  probe(socket: string): Promise<SocketProbeResult>;
  settle(): Promise<void>;
  quiet(socket: string): Promise<QuietObservation>;
  readInstance: SocketInstanceReader;
  canonical(socket: string): string;
}

export type QuietObservation = "quiet" | "stirred" | "other";

export async function observeQuiet(access: Pick<ServerAccess, "probe" | "settle">, socket: string): Promise<QuietObservation> {
  if ((await access.probe(socket)) !== "nothing_listening") return "other";
  await access.settle();
  return (await access.probe(socket)) === "nothing_listening" ? "quiet" : "stirred";
}

export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

export type UnverifiableReason =
  | "no_server_listing"
  | "weak_identity"
  | "server_still_present"
  | "server_unknown"
  | "other_server_unreachable";

export type RecordVerdict =
  | { kind: "alive" }
  | { kind: "legacy" }
  | { kind: "stale" }
  | { kind: "unverifiable"; reason: UnverifiableReason }
  | { kind: "dead"; server: HerdrServerIdentity; serverState: "replaced" | "gone" };

export interface RecordContext {
  fileAgeMs?: number | null;
}

export function paneIsListed(record: GridWorkerRecord, listing: PaneListing): boolean {
  return listing.panes.some((pane) => pane.paneId === record.paneId || (!!record.terminalId && pane.terminalId === record.terminalId));
}

function verdictFromInstance(server: HerdrServerIdentity, socket: string, access: ServerAccess): RecordVerdict {
  const state = serverInstanceState({ ...server, socket }, access.readInstance);
  if (state === "replaced") return { kind: "dead", server, serverState: "replaced" };
  return { kind: "unverifiable", reason: state === "same" ? "server_still_present" : "server_unknown" };
}

function listingStillFromSameInstance(source: ListingSource, access: ServerAccess): boolean {
  const found = access.readInstance(source.socket);
  return found.kind === "present" && !found.weak && found.instance === source.instance;
}

export async function classifyRecord(
  record: GridWorkerRecord,
  listing: PaneListing | null,
  access: ServerAccess,
  context: RecordContext = {},
): Promise<RecordVerdict> {
  if (listing && paneIsListed(record, listing)) return { kind: "alive" };
  const server = record.server;
  if (!server) {
    const idle = context.fileAgeMs !== undefined && context.fileAgeMs !== null && context.fileAgeMs > STALE_AFTER_MS;
    return listing?.scope === "all" && idle ? { kind: "stale" } : { kind: "legacy" };
  }
  if (!listing || listing.scope !== "all") return { kind: "unverifiable", reason: "no_server_listing" };
  if (server.weak) return { kind: "unverifiable", reason: "weak_identity" };
  const target = access.canonical(server.socket);
  const source = listing.source;
  if (source && access.canonical(source.socket) === target && listingStillFromSameInstance(source, access)) {
    return verdictFromInstance(server, target, access);
  }
  const fromListing = (remote: PaneListing): RecordVerdict => paneIsListed(record, remote) ? { kind: "alive" } : verdictFromInstance(server, target, access);
  const remote = await access.listAt(target);
  if (remote) return fromListing(remote);
  const observed = await access.quiet(target);
  if (observed === "quiet") return { kind: "dead", server, serverState: "gone" };
  if (observed === "stirred") {
    const again = await access.listAt(target, true);
    if (again) return fromListing(again);
  }
  return { kind: "unverifiable", reason: "other_server_unreachable" };
}
