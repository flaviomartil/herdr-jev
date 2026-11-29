import { closeSync, lstatSync, openSync, readSync } from "node:fs";

export function readBoundedHead(path: string, maxBytes: number): string | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    if (stat.size > maxBytes) return null;
    if (stat.size === 0) return "";
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.allocUnsafe(stat.size);
      let offset = 0;
      while (offset < stat.size) {
        const bytesRead = readSync(fd, buf, offset, stat.size - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return buf.subarray(0, offset).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function readBoundedTail(path: string, maxBytes: number): string | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    if (stat.size === 0) return "";
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const bytesRead = readSync(fd, buf, offset, length - offset, start + offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const text = buf.subarray(0, offset).toString("utf8");
      if (start === 0) return text;
      const firstNewline = text.indexOf("\n");
      return firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
