export type ConfigFormat = "json" | "toml";

export interface ConfigEdit {
  text: string;
  inserted?: string;
  at?: number;
}

interface JsonMember {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

interface JsonObject {
  open: number;
  close: number;
  members: JsonMember[];
}

function skipSpace(text: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end + 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new Error("unterminated comment");
      i = end + 2;
    } else {
      return i;
    }
  }
}

function skipString(text: string, from: number): number {
  let i = from + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  if (i >= text.length) throw new Error("unterminated string");
  return i + 1;
}

function skipJsonValue(text: string, from: number): number {
  const start = skipSpace(text, from);
  if (text[start] === '"') return skipString(text, start);
  if (text[start] === "{") return scanObject(text, start).close + 1;
  if (text[start] === "[") {
    let i = skipSpace(text, start + 1);
    while (text[i] !== "]") {
      i = skipSpace(text, skipJsonValue(text, i));
      if (text[i] === ",") i = skipSpace(text, i + 1);
      else if (text[i] !== "]") throw new Error("invalid array");
    }
    return i + 1;
  }
  let i = start;
  while (i < text.length && !/[\s,}\]]/.test(text[i]) && !text.startsWith("//", i) && !text.startsWith("/*", i)) i += 1;
  if (i === start) throw new Error("invalid value");
  return i;
}

function scanObject(text: string, open: number): JsonObject {
  if (text[open] !== "{") throw new Error("expected object");
  const members: JsonMember[] = [];
  let i = skipSpace(text, open + 1);
  while (text[i] !== "}") {
    if (text[i] !== '"') throw new Error("invalid object");
    const keyStart = i;
    const keyEnd = skipString(text, i);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    i = skipSpace(text, keyEnd);
    if (text[i] !== ":") throw new Error("invalid object");
    const valueStart = skipSpace(text, i + 1);
    const valueEnd = skipJsonValue(text, valueStart);
    members.push({ key, keyStart, valueStart, valueEnd });
    i = skipSpace(text, valueEnd);
    if (text[i] === ",") i = skipSpace(text, i + 1);
    else if (text[i] !== "}") throw new Error("invalid object");
  }
  return { open, close: i, members };
}

function jsonRoot(text: string): JsonObject {
  return scanObject(text, skipSpace(text, 0));
}

function jsonFind(text: string, path: string[]): { object: JsonObject; depth: number; member?: JsonMember } {
  let object = jsonRoot(text);
  for (let depth = 0; depth < path.length; depth += 1) {
    const member = object.members.find((m) => m.key === path[depth]);
    if (!member) return { object, depth };
    if (depth === path.length - 1) return { object, depth, member };
    if (text[member.valueStart] !== "{") throw new Error(`${path.slice(0, depth + 1).join(".")} is not an object`);
    object = scanObject(text, member.valueStart);
  }
  throw new Error("empty path");
}

function jsonGet(text: string, path: string[]): unknown {
  const { member } = jsonFind(text, path);
  return member ? JSON.parse(text.slice(member.valueStart, member.valueEnd)) : undefined;
}

function jsonSet(text: string, path: string[], value: unknown): ConfigEdit {
  const { object, depth, member } = jsonFind(text, path);
  if (member) {
    return { text: `${text.slice(0, member.valueStart)}${JSON.stringify(value)}${text.slice(member.valueEnd)}` };
  }
  let nested = value;
  for (let i = path.length - 1; i > depth; i -= 1) nested = { [path[i]]: nested };
  const entry = `${JSON.stringify(path[depth])}: ${JSON.stringify(nested)}`;
  const first = object.members[0];
  const multiline = first ? text.slice(object.open, first.keyStart).includes("\n") : false;
  const lineStart = first ? text.lastIndexOf("\n", first.keyStart) + 1 : 0;
  const indent = first && multiline ? text.slice(lineStart, first.keyStart) : "";
  const last = object.members[object.members.length - 1];
  const inserted = last ? `,${multiline ? `\n${indent}` : " "}${entry}` : entry;
  const at = last ? last.valueEnd : object.open + 1;
  return { text: `${text.slice(0, at)}${inserted}${text.slice(at)}`, inserted, at };
}

interface TomlLine {
  index: number;
  match: RegExpMatchArray;
}

const TOML_HEADER = /^\s*\[(\[)?\s*([^\[\]]*?)\s*\]\]?\s*(#.*)?\r?$/;
const TOML_STRING = /^(\s*)(["']?)([A-Za-z0-9_-]+)\2(\s*=\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*')([^\n]*)$/;

function tomlScan(lines: string[], table: string, key: string): { line?: TomlLine; header: number; firstHeader: number } {
  let current = "";
  let header = -1;
  let firstHeader = -1;
  let line: TomlLine | undefined;
  lines.forEach((raw, index) => {
    const head = TOML_HEADER.exec(raw);
    if (head) {
      current = head[1] ? `[[${head[2]}]]` : head[2];
      if (firstHeader === -1) firstHeader = index;
      if (current === table) header = index;
      return;
    }
    if (current === "" && table !== "" && new RegExp(`^\\s*["']?${table}["']?\\s*[.=]`).test(raw)) {
      throw new Error(`${table} is defined outside its table`);
    }
    if (current !== table || line) return;
    const match = TOML_STRING.exec(raw);
    if (match && match[3] === key) line = { index, match };
    else if (new RegExp(`^\\s*["']?${key}["']?\\s*=`).test(raw)) throw new Error(`${key} is not a plain string`);
  });
  return { line, header, firstHeader };
}

function tomlPath(path: string[]): [string, string] {
  return path.length === 1 ? ["", path[0]] : [path[0], path[1]];
}

function tomlGet(text: string, path: string[]): unknown {
  const [table, key] = tomlPath(path);
  const { line } = tomlScan(text.split("\n"), table, key);
  if (!line) return undefined;
  const literal = line.match[5];
  return literal.startsWith('"') ? (JSON.parse(literal) as string) : literal.slice(1, -1);
}

function tomlSet(text: string, path: string[], value: unknown): ConfigEdit {
  const [table, key] = tomlPath(path);
  const lines = text.split("\n");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const { line, header, firstHeader } = tomlScan(lines, table, key);
  const literal = JSON.stringify(value);
  if (line) {
    const [, indent, quote, name, equals, , rest] = line.match;
    lines[line.index] = `${indent}${quote}${name}${quote}${equals}${literal}${rest}`;
    return { text: lines.join("\n") };
  }
  const entry = `${key} = ${literal}${eol}`;
  const realLines = lines.length - (lines[lines.length - 1] === "" ? 1 : 0);
  const insertLine = table === "" ? (firstHeader === -1 ? realLines : firstHeader) : header === -1 ? -1 : header + 1;
  if (insertLine === -1) {
    const base = text === "" || text.endsWith("\n") ? "" : eol;
    const gap = text === "" || `${text}${base}`.endsWith(`${eol}${eol}`) ? "" : eol;
    const inserted = `${base}${gap}[${table}]${eol}${entry}`;
    return { text: `${text}${inserted}`, inserted, at: text.length };
  }
  const offset = lines.slice(0, insertLine).reduce((n, l) => n + l.length + 1, 0);
  const inserted = `${offset > text.length ? eol : ""}${entry}`;
  const at = Math.min(offset, text.length);
  return { text: `${text.slice(0, at)}${inserted}${text.slice(at)}`, inserted, at };
}

export function getConfigValue(format: ConfigFormat, text: string, path: string[]): unknown {
  return format === "json" ? jsonGet(text, path) : tomlGet(text, path);
}

export function setConfigValue(format: ConfigFormat, text: string, path: string[], value: unknown): ConfigEdit {
  return format === "json" ? jsonSet(text, path, value) : tomlSet(text, path, value);
}

function removeTableInsert(text: string, inserted: string): string | undefined {
  const parsed = /^((?:\r?\n)*)(\[[^\]\r\n]+\])\r?\n([^\r\n]+)\r?\n$/.exec(inserted);
  if (!parsed) return undefined;
  const [, prefix, header, entry] = parsed;
  const bare = (line: string) => line.replace(/\r?\n$/, "");
  const lines = text.split(/(?<=\n)/);
  const headers = lines.flatMap((line, index) => (bare(line).trim() === header ? [index] : []));
  if (headers.length !== 1) return undefined;
  const start = headers[0];
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end += 1;
  const matches = lines.slice(start + 1, end).flatMap((line, index) => (bare(line) === entry ? [start + 1 + index] : []));
  if (matches.length !== 1) return undefined;
  const kept = lines.filter((_, index) => index !== matches[0]);
  if (kept.slice(start + 1, end - 1).some((line) => /\S/.test(line))) return kept.join("");
  const head = kept.slice(0, start).join("");
  return `${head.endsWith(prefix) ? head.slice(0, head.length - prefix.length) : head}${kept.slice(start + 1).join("")}`;
}

export function removeInserted(text: string, inserted: string, at?: number): string | undefined {
  if (/^(\r?\n)*\[/.test(inserted)) return removeTableInsert(text, inserted);
  const member = inserted.startsWith('"');
  const splice = (index: number) => {
    const end = index + inserted.length;
    const comma = member ? /^\s*,/.exec(text.slice(end)) : null;
    return `${text.slice(0, index)}${text.slice(end + (comma ? comma[0].length : 0))}`;
  };
  if (at !== undefined && text.startsWith(inserted, at)) return splice(at);
  const first = text.indexOf(inserted);
  if (first === -1 || first !== text.lastIndexOf(inserted)) return undefined;
  const glued = /^[\w"'-]/.test(inserted) && /[\w"'-]/.test(text[first - 1] ?? "");
  return glued ? undefined : splice(first);
}
