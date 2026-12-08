import { createHash } from "node:crypto";
import { ANSI_PATTERN, isChromeLine, lastMeaningfulLine, redactSecrets } from "./pane-text.js";

export type ChildStopState = "question" | "approval" | "error" | "stalled" | "done";

export interface ChildSummary {
  state: ChildStopState;
  reason: string;
  text: string | null;
  options: string[];
}

export interface SummarizeChildInput {
  text: string;
  nativeState?: string | null;
  detectionRule?: string | null;
}

const TAIL_LINES = 60;
const OPTION_WINDOW = 30;
const APPROVAL_WINDOW = 14;
const MAX_TEXT_CHARS = 700;
const MAX_REASON_CHARS = 140;
const MAX_OPTIONS = 8;
const MAX_OPTION_CHARS = 120;
const APPROVAL_CONTEXT_LINES = 3;
const QUESTION_CONTEXT_LINES = 5;
const ERROR_WINDOW_BLOCKED = 15;
const QUESTION_WINDOW_BLOCKED = 15;
const QUESTION_WINDOW_STOPPED = 4;

const BORDER_LINE = /^[\s─━│┃╭╮╯╰┌┐└┘├┤┬┴┼═║╔╗╚╝╠╣╦╩╬▀▄█░▒▓\-_=~+*]+$/;
const MESSAGE_MARKER = /^[●⏺•]\s/;
const QUESTION_END = /[?？]["')\]`*_]*\s*$/;
const OPTION_LINE = /^(?:[❯›>▶▸►]\s*)?\(?(\d{1,2}|[A-Ea-e])[.)]\s+(\S.*)$/;
const INLINE_CHOICE = /[(\[](?:y\/n|y\/N|Y\/n|yes\/no)[)\]]/;

const APPROVAL_BARE = /\b(?:approve|approval|permissions?)\b/i;

const APPROVAL_STRICT: readonly RegExp[] = [
  /\bdo you want to (?:proceed|allow|make this edit|create|run|apply|overwrite|continue|delete|install)\b/i,
  /\bwould you like to (?:run|apply|proceed|allow|make)\b/i,
  /\ballow (?:this|once|always|the|command|tool|access|edits?)\b/i,
  /don'?t ask again/i,
  /\byes,? (?:and )?(?:allow|proceed|always)\b/i,
  /\btrust (?:this|the) (?:folder|directory|files|project)\b/i,
  /\brequires? (?:your )?(?:approval|confirmation)\b/i,
  /\bpress enter to (?:continue|confirm)\b/i,
  INLINE_CHOICE,
];

const APPROVAL_TEXT: readonly RegExp[] = [APPROVAL_BARE, ...APPROVAL_STRICT];

const APPROVAL_RULE = /permission|approval|trust/i;

const STRONG_ERROR: readonly RegExp[] = [
  /^(?:[●⏺✗✘×⚠!⎿]\s*)?(?:API Error|Error:|ERROR:|Fatal(?: error)?:|Unhandled|Traceback \(most recent call last\)|panic:)/,
  /\b(?:overloaded_error|authentication_error|invalid api key|credit balance is too low|ECONNREFUSED|ETIMEDOUT)\b/i,
];

const LIMIT_VOCABULARY = /\b(?:rate[ -]limit(?:ed)?|usage limit|quota (?:exceeded|exhausted)|session limit reached|429 Too Many Requests)\b/i;
const ERROR_CONTEXT = /\b(?:error|exceeded|exhausted|reached|refused|timed out|too many|failed)\b/i;

function isStrongError(line: string): boolean {
  return STRONG_ERROR.some((pattern) => pattern.test(line)) || (LIMIT_VOCABULARY.test(line) && ERROR_CONTEXT.test(line));
}

function clip(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

function unbox(line: string): string {
  return line.replace(/^[\s│┃|]+/, "").replace(/[\s│┃|]+$/, "").trim();
}

function toLines(raw: string): string[] {
  const clean = raw.replace(ANSI_PATTERN, "").replace(/\r/g, "").replace(/ /g, " ");
  return clean
    .split("\n")
    .map(unbox)
    .filter((line) => line && !BORDER_LINE.test(line))
    .map((line) => redactSecrets(line))
    .slice(-TAIL_LINES);
}

function isFooter(line: string): boolean {
  return isChromeLine(line) && !OPTION_LINE.test(line) && !QUESTION_END.test(line);
}

function ordinal(label: string): number {
  return /^\d+$/.test(label) ? Number(label) : label.toLowerCase().charCodeAt(0) - 96;
}

interface OptionRun {
  first: number;
  last: number;
  options: string[];
}

function findOptionRun(lines: readonly string[]): OptionRun | null {
  const floor = Math.max(0, lines.length - OPTION_WINDOW);
  let last = -1;
  for (let i = lines.length - 1; i >= floor; i--) {
    if (OPTION_LINE.test(lines[i]!)) {
      last = i;
      break;
    }
  }
  if (last < 0) return null;
  const found: Array<{ index: number; label: number; text: string }> = [];
  let gap = 0;
  let expected: number | null = null;
  for (let i = last; i >= floor; i--) {
    const match = OPTION_LINE.exec(lines[i]!);
    if (!match) {
      if (++gap > 3) break;
      continue;
    }
    const label = ordinal(match[1]!);
    if (expected !== null && label !== expected) break;
    found.unshift({ index: i, label, text: clip(match[2]!.trim(), MAX_OPTION_CHARS) });
    expected = label - 1;
    gap = 0;
    if (label <= 1) break;
  }
  if (found.length < 2) return null;
  return { first: found[0]!.index, last: found[found.length - 1]!.index, options: found.slice(0, MAX_OPTIONS).map((item) => item.text) };
}

function findQuestionLine(lines: readonly string[], upTo: number, window: number): number {
  const floor = Math.max(0, upTo - window);
  for (let i = upTo; i >= floor; i--) {
    const line = lines[i]!;
    if (OPTION_LINE.test(line) || isFooter(line)) continue;
    if (QUESTION_END.test(line)) return i;
  }
  return -1;
}

function collectBlock(lines: readonly string[], end: number, maxLines: number, includeMarker: boolean): string {
  let start = end;
  while (start > 0 && end - start < maxLines - 1) {
    if (MESSAGE_MARKER.test(lines[start]!)) {
      if (!includeMarker && start !== end) start++;
      break;
    }
    start--;
  }
  const block = lines.slice(start, end + 1).filter((line) => !isFooter(line));
  return clip(block.join("\n").replace(/^[●⏺•]\s+/, ""), MAX_TEXT_CHARS);
}

function textIndicatesApproval(lines: readonly string[]): boolean {
  const window = lines.slice(-APPROVAL_WINDOW).join("\n");
  return APPROVAL_TEXT.some((pattern) => pattern.test(window));
}

function lastMeaningfulIndex(lines: readonly string[]): number {
  let index = lines.length - 1;
  while (index >= 0 && isFooter(lines[index]!)) index--;
  return index;
}

interface PromptShape {
  question: number;
  inline: boolean;
}

function findPromptShape(lines: readonly string[], run: OptionRun | null): PromptShape | null {
  const end = lastMeaningfulIndex(lines);
  if (end < 0) return null;
  if (INLINE_CHOICE.test(lines[end]!)) return { question: end, inline: true };
  if (!run || lines.slice(run.last + 1).some((line) => !isFooter(line))) return null;
  const question = run.first - 1;
  if (question < 0 || OPTION_LINE.test(lines[question]!) || isFooter(lines[question]!) || !QUESTION_END.test(lines[question]!)) return null;
  return { question, inline: false };
}

function promptIndicatesApproval(lines: readonly string[], shape: PromptShape, run: OptionRun | null): boolean {
  const material = [lines[shape.question]!, ...(run && !shape.inline ? run.options : [])].join("\n");
  return APPROVAL_STRICT.some((pattern) => pattern.test(material));
}

function findError(lines: readonly string[], window: number): number {
  const floor = Math.max(0, lines.length - window);
  for (let i = lines.length - 1; i >= floor; i--) {
    if (isStrongError(lines[i]!)) return i;
  }
  return -1;
}

function firstLine(text: string | null, fallback: string): string {
  const line = (text ?? "").split("\n").find((item) => item.trim());
  return clip((line ?? fallback).trim(), MAX_REASON_CHARS);
}

function errorSummary(lines: readonly string[], index: number): ChildSummary {
  const block = lines.slice(index, index + 3).filter((line) => !isFooter(line)).join("\n");
  const text = clip(block, MAX_TEXT_CHARS);
  return { state: "error", reason: `Stopped on an error: ${firstLine(text, "error")}`, text, options: [] };
}

function questionSummary(
  lines: readonly string[],
  question: number,
  run: OptionRun | null,
  inline: boolean,
): ChildSummary {
  const text = collectBlock(lines, question, QUESTION_CONTEXT_LINES, true);
  const options = run ? run.options : inline ? ["yes", "no"] : [];
  return { state: "question", reason: `Asks: ${firstLine(lines[question] ?? text, "a question")}`, text, options };
}

function approvalSummary(lines: readonly string[], run: OptionRun | null, inline: boolean): ChildSummary {
  const anchor = run ? run.first - 1 : lines.length - 1;
  const questionIndex = run ? findQuestionLine(lines, anchor, 8) : findQuestionLine(lines, anchor, QUESTION_WINDOW_BLOCKED);
  const end = questionIndex >= 0 ? questionIndex : Math.max(0, anchor);
  const text = lines.length ? collectBlock(lines, end, APPROVAL_CONTEXT_LINES + 1, false) : null;
  const options = run ? run.options : inline ? ["yes", "no"] : [];
  return { state: "approval", reason: `Waiting for approval: ${firstLine(lines[end] ?? text, "approval prompt")}`, text, options };
}

function doneSummary(lines: readonly string[], tail: string): ChildSummary {
  const end = lines.length - 1;
  let last = end;
  while (last >= 0 && isFooter(lines[last]!)) last--;
  const text = last >= 0 ? collectBlock(lines, last, 6, true) : null;
  const gist = lastMeaningfulLine(tail) || firstLine(text, "no visible output");
  return { state: "done", reason: `Finished its turn: ${clip(gist, MAX_REASON_CHARS)}`, text, options: [] };
}

export function summarizeChildStop(input: SummarizeChildInput): ChildSummary | null {
  const lines = toLines(input.text);
  const native = input.nativeState ?? "unknown";
  const blocked = native === "blocked";
  const settled = native === "done" || native === "idle";
  const run = findOptionRun(lines);
  const inline = lines.slice(-OPTION_WINDOW).some((line) => INLINE_CHOICE.test(line));
  const approvalHit = textIndicatesApproval(lines) || (input.detectionRule ? APPROVAL_RULE.test(input.detectionRule) : false);

  if (blocked) {
    if (approvalHit) return approvalSummary(lines, run, inline);
    const question = findQuestionLine(lines, lines.length - 1, QUESTION_WINDOW_BLOCKED);
    if (question >= 0 || run) {
      const anchor = question >= 0 ? question : Math.max(0, (run?.first ?? 1) - 1);
      return questionSummary(lines, anchor, run, inline);
    }
    const error = findError(lines, ERROR_WINDOW_BLOCKED);
    if (error >= 0) return errorSummary(lines, error);
    const last = lastMeaningfulLine(input.text);
    return { state: "question", reason: "Blocked on an input prompt Herdr could not read", text: last || null, options: [] };
  }

  const lastLine = lastMeaningfulIndex(lines);
  if (lastLine >= 0 && isStrongError(lines[lastLine]!)) return errorSummary(lines, lastLine);
  const shape = findPromptShape(lines, run);
  if (shape && promptIndicatesApproval(lines, shape, run)) return approvalSummary(lines, shape.inline ? null : run, shape.inline);
  const question = findQuestionLine(lines, lines.length - 1, QUESTION_WINDOW_STOPPED);
  if (question >= 0) return questionSummary(lines, question, run, inline);
  if (settled && lines.length > 0) return doneSummary(lines, input.text);
  if (settled) return { state: "done", reason: "Finished its turn with no visible output", text: null, options: [] };
  return null;
}

export function summarizeStall(text: string, minutes: number): ChildSummary {
  const last = lastMeaningfulLine(text);
  return {
    state: "stalled",
    reason: `Still working but the pane has not changed for ${minutes} min`,
    text: last || null,
    options: [],
  };
}

export function summarySignature(summary: ChildSummary): string {
  const normalize = (value: string) => value.toLowerCase().replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m|h)\b/g, "").replace(/\s+/g, " ").trim();
  const material = [summary.state, normalize(summary.text ?? summary.reason), ...summary.options.map(normalize)].join("\u0001");
  return createHash("sha256").update(material).digest("hex").slice(0, 24);
}
