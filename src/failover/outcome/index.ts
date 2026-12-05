import { classifyAgy } from "./agy.js";

export { AGY_AUTH, AGY_AUTH_EARLY } from "./agy.js";
import { classifyClaude } from "./claude.js";
import { classifyCodex } from "./codex.js";
import { classifyWith } from "./common.js";
import type { AttemptResult, Classifier, Outcome } from "./types.js";

export type { AttemptResult, Outcome, OutcomeKind } from "./types.js";

const classifyGenericProvider: Classifier = (result) =>
  classifyWith(
    {
      quota: /quota|usage limit|credit balance|insufficient_quota|limit reached|exceeded your current quota/i,
      auth: /unauthorized|invalid api key|authentication|not logged in|expired token|\b401\b|\b403\b/i,
      transient: /\b429\b|rate.?limit|\b50[0234]\b|\b529\b|overloaded|ECONNREFUSED|ECONNRESET|ETIMEDOUT|temporarily unavailable/i,
      request: /invalid_request|\b400\b|model.*not found|context_length_exceeded/i,
    },
    result,
  );

const CLASSIFIERS: Record<string, Classifier> = {
  codex: classifyCodex,
  agy: classifyAgy,
  claude: classifyClaude,
  kimi: classifyGenericProvider,
  opencode: classifyGenericProvider,
};

export function classify(cli: string, result: AttemptResult): Outcome {
  const one = CLASSIFIERS[cli];
  if (!one) return result.code === 0 ? { kind: "Success", why: "exit 0" } : { kind: "Failed", why: `unknown cli ${cli}` };
  return one(result);
}
