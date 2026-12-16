import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { parseEvents, type RunEvent } from "./events.js";

export const DEFAULT_EVENT_HEAD_BYTES = 8 * 1024;
export const DEFAULT_EVENT_TAIL_BYTES = 256 * 1024;

export interface ReadBoundedEventsOptions {
  headBytes?: number;
  tailBytes?: number;
}

export interface BoundedEventsResult {
  /** Ready-to-summarize events; when truncated and tail lacks `start`, prepends latest head `start`. */
  events: RunEvent[];
  /** Events parsed from the head chunk (empty when file fits within tailBytes). */
  headEvents: RunEvent[];
  /** Events parsed from the tail chunk (all events when not truncated). */
  tailEvents: RunEvent[];
  /** True when the file exceeded tailBytes and intermediate lines were skipped. */
  truncated: boolean;
  mtimeMs: number;
  size: number;
}

function readRangeUtf8(fd: number, start: number, length: number): string {
  if (length <= 0) return "";
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = readSync(fd, buf, offset, length - offset, start + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset).toString("utf8");
}

/**
 * Symlink-safe bounded head + tail JSONL reader for `runs/<id>/events.jsonl`.
 * Returns `null` when the file is missing, empty, non-regular, or a symlink.
 */
export function readBoundedEvents(
  path: string,
  options: ReadBoundedEventsOptions = {},
): BoundedEventsResult | null {
  const headBytes = options.headBytes ?? DEFAULT_EVENT_HEAD_BYTES;
  const tailBytes = options.tailBytes ?? DEFAULT_EVENT_TAIL_BYTES;
  if (tailBytes <= 0) return null;

  try {
    const lstat = lstatSync(path);
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size === 0) return null;

    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(path, flags);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0) return null;

      if (stat.size <= tailBytes) {
        const raw = readRangeUtf8(fd, 0, stat.size);
        const tailEvents = parseEvents(raw);
        return {
          events: tailEvents,
          headEvents: [],
          tailEvents,
          truncated: false,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        };
      }

      const headLen = Math.min(stat.size, Math.max(0, headBytes));
      const rawHead = headLen > 0 ? readRangeUtf8(fd, 0, headLen) : "";
      let headChunk = "";
      if (rawHead) {
        if (headLen === stat.size) {
          headChunk = rawHead;
        } else {
          const lastNewline = rawHead.lastIndexOf("\n");
          headChunk = lastNewline === -1 ? "" : rawHead.slice(0, lastNewline);
        }
      }

      const tailStart = Math.max(0, stat.size - tailBytes);
      const rawTail = readRangeUtf8(fd, tailStart - 1, stat.size - tailStart + 1);
      const firstNewline = rawTail.indexOf("\n");
      const tailChunk = firstNewline === -1 ? "" : rawTail.slice(firstNewline + 1);

      const headEvents = headChunk ? parseEvents(headChunk) : [];
      const tailEvents = tailChunk ? parseEvents(tailChunk) : [];
      const tailHasStart = tailEvents.some((e) => e.type === "start");
      const headStart = !tailHasStart
        ? [...headEvents].reverse().find((e) => e.type === "start")
        : undefined;
      const events = headStart ? [headStart, ...tailEvents] : tailEvents;

      return {
        events,
        headEvents,
        tailEvents,
        truncated: true,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
