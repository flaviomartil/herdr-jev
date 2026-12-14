const answers: Record<string, unknown> = {
  state: { type: "choice", choice: "blocked", confidence: 0.92, probabilities: { blocked: 0.92 } },
  attention: { type: "score", score: 1.87, confidence: 0.81 },
  blockedReason: { type: "choice", choice: "approval", confidence: 0.48, probabilities: { approval: 0.48 } },
  activity: { type: "choice", choice: "unknown", confidence: 0, probabilities: { unknown: 1 } },
};

globalThis.fetch = (async () =>
  new Response(JSON.stringify({ answers, usage: { input_tokens: 1, output_tokens: 1 }, model: "jev-test" }), {
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;
