import { existsSync } from "node:fs";
import type { HerdrClient } from "../herdr/client.js";

export interface SettlingOptions {
  herdr: Pick<HerdrClient, "prompt" | "waitFor">;
  agent: string;
  handoffPath: string;
  budgetMs?: number;
  maxTurns?: number;
  waitSliceMs?: number;
  fileExists?: (path: string) => boolean;
}

export interface SettlingResult {
  settled: boolean;
  turnsUsed: number;
  source: "settling_turn" | "timeout" | "unavailable";
}

export async function runSettlingPhase(options: SettlingOptions): Promise<SettlingResult> {
  const exists = options.fileExists ?? existsSync;
  if (exists(options.handoffPath)) {
    return { settled: true, turnsUsed: 0, source: "settling_turn" };
  }
  if (!options.herdr.prompt) {
    return { settled: false, turnsUsed: 0, source: "unavailable" };
  }

  const budgetMs = Math.max(1_000, options.budgetMs ?? 90_000);
  const maxTurns = Math.max(1, Math.min(4, options.maxTurns ?? 2));
  const waitSliceMs = Math.max(500, options.waitSliceMs ?? 30_000);
  const deadline = Date.now() + budgetMs;

  let turnsUsed = 0;
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    const notePrompt = turn === 1
      ? `Time budget reached. Stop new edits and write your bounded handoff summary (changed paths, checks run, remaining issues) immediately to ${options.handoffPath}.`
      : `Final reminder: write your brief progress/handoff note to ${options.handoffPath} now before this session closes.`;

    turnsUsed += 1;
    const sent = await options.herdr.prompt({
      target: options.agent,
      text: notePrompt,
      wait: true,
      waitForReply: true,
      timeoutMs: Math.min(waitSliceMs, remaining),
    });

    if (exists(options.handoffPath)) {
      return { settled: true, turnsUsed, source: "settling_turn" };
    }
    if (!sent.ok && !exists(options.handoffPath)) {
      const waitLeft = deadline - Date.now();
      if (waitLeft <= 0) break;
      await options.herdr.waitFor({
        target: options.agent,
        until: ["done", "blocked", "unknown"],
        timeoutMs: Math.min(waitSliceMs, waitLeft),
      }).catch(() => undefined);
      if (exists(options.handoffPath)) {
        return { settled: true, turnsUsed, source: "settling_turn" };
      }
      return { settled: false, turnsUsed, source: "unavailable" };
    }
  }

  return {
    settled: exists(options.handoffPath),
    turnsUsed,
    source: exists(options.handoffPath) ? "settling_turn" : "timeout",
  };
}
