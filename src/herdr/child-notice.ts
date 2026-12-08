import type { ChildStopState, ChildSummary } from "./child-summary.js";
import type { DecideMode } from "./decide-mode.js";

export type HumanAlertOutcome = "alerted" | "cooldown" | "failed";

export interface ChildNoticeInput {
  decide: DecideMode;
  childName: string;
  childPane: string;
  objective?: string | null;
  summary: ChildSummary;
  nativeState?: string | null;
  humanAlert?: HumanAlertOutcome;
}

const HEADLINES: Record<ChildStopState, string> = {
  question: "asked a question",
  approval: "is waiting for an approval",
  error: "stopped on an error",
  stalled: "appears to be stalled",
  done: "finished its turn",
};

const NEEDS_ANSWER: ReadonlySet<ChildStopState> = new Set<ChildStopState>(["question", "approval", "error"]);

function indent(text: string): string[] {
  return text.split("\n").map((line) => `  ${line}`);
}

function answerCommands(name: string, native: string | null | undefined, options: readonly string[]): string[] {
  const lines = [`Answer with: herdr-jev peer-message ${name} "<your answer>"`];
  if (native === "blocked") {
    const pick = options.length > 0 ? "<option number>" : "<key>";
    lines.push(`The child is still blocked on a native dialog, so peer-message is rejected until it is answered. Pick the option instead with: herdr agent send-keys ${name} ${pick} enter`);
  }
  return lines;
}

function yoloInstructions(input: ChildNoticeInput): string[] {
  const { childName, summary, nativeState } = input;
  const head = "Decision mode: yolo.";
  if (NEEDS_ANSWER.has(summary.state)) {
    return [
      `${head} You must decide this yourself, based on the child's original objective above. Do not ask the user, do not escalate this to a human, and do not stop or hand the decision to the user until the objective is executed.`,
      ...answerCommands(childName, nativeState, summary.options),
    ];
  }
  if (summary.state === "done") {
    return [
      `${head} Check the child's result against its objective and keep going without asking the user. If more work is needed, send it with: herdr-jev peer-message ${childName} "<next instruction>". Do not stop or hand the decision to the user until the objective is executed.`,
    ];
  }
  return [
    `${head} Inspect the child with: herdr-jev peer-read ${childName}. Nudge it with: herdr-jev peer-message ${childName} "<instruction>" or take the work over yourself. Do not ask the user and do not stop until the objective is executed.`,
  ];
}

function alertSentence(outcome: HumanAlertOutcome | undefined): string {
  if (outcome === "alerted") return " The user was also alerted through the notification path.";
  if (outcome === "cooldown") return " The notification path did not alert the user this time because a recent alert for this pane is still in its cooldown, so tell the user yourself.";
  if (outcome === "failed") return " The notification path failed and the user was not alerted, so tell the user yourself.";
  return "";
}

function permissionInstructions(input: ChildNoticeInput): string[] {
  const { childName, summary, nativeState } = input;
  const head = "Decision mode: permission.";
  if (NEEDS_ANSWER.has(summary.state)) {
    return [
      `${head} Do not decide this alone. Ask the user and wait for their answer, then relay it to the child.${alertSentence(input.humanAlert)}`,
      ...answerCommands(childName, nativeState, summary.options).map((line) => line.replace("<your answer>", "<the user's answer>")),
    ];
  }
  if (summary.state === "done") {
    return [
      `${head} Review the child's result and continue your task. Ask the user before taking any decision the child's objective does not already cover. Follow up with: herdr-jev peer-message ${childName} "<next instruction>"`,
    ];
  }
  return [
    `${head} Do not decide alone. Inspect the child with: herdr-jev peer-read ${childName}, then ask the user whether to wait, nudge it with herdr-jev peer-message ${childName} "<instruction>" or replace it.`,
  ];
}

export function buildParentNotice(input: ChildNoticeInput): string {
  const { childName, childPane, summary } = input;
  const lines = [
    `[herdr-jev supervision] Child agent ${childName} (pane ${childPane}) ${HEADLINES[summary.state]}.`,
    `State: ${summary.state}`,
    `Reason: ${summary.reason}`,
  ];
  if (summary.text) lines.push("Child text:", ...indent(summary.text));
  if (summary.options.length > 0) lines.push("Options:", ...summary.options.map((option, index) => `  ${index + 1}. ${option}`));
  lines.push(`Child objective: ${input.objective?.trim() || "(not recorded)"}`);
  lines.push("", ...(input.decide === "yolo" ? yoloInstructions(input) : permissionInstructions(input)));
  return lines.join("\n");
}

export function shouldEscalateToHuman(decide: DecideMode, state: ChildStopState): boolean {
  return decide === "permission" && NEEDS_ANSWER.has(state);
}
