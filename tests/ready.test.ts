import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { launchStageInHerdr, type StageSpec } from "../src/herdr/launcher.js";
import type { HerdrCommandResult, HerdrClient } from "../src/herdr/client.js";

const stage: StageSpec = { role: "implementer", model: "fake-model", effort: "high", extraFlags: [], description: "" };

let savedEnv: Record<string, string | undefined>;
beforeEach(() => {
  savedEnv = { HERDR_ENV: process.env.HERDR_ENV, HERDR_JEV_READY_TIMEOUT_MS: process.env.HERDR_JEV_READY_TIMEOUT_MS,
    HERDR_JEV_PROMPT_START_GRACE_MS: process.env.HERDR_JEV_PROMPT_START_GRACE_MS };
  process.env.HERDR_ENV = "1";
  delete process.env.HERDR_JEV_PROMPT_START_GRACE_MS;
});
afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function commandResult(ok: boolean, stdout = "", stderr = ""): HerdrCommandResult {
  return { ok, code: ok ? 0 : 1, stdout, stderr };
}

describe("launcher prompt readiness and retry", () => {
  it("waits for readiness, times out if text never appears, retries once on agent_prompt_stalled, no retry if text visible", async () => {
    let mockNow = 1000000;
    const fakeClock = {
      now: () => mockNow,
      sleep: async (ms: number) => {
        mockNow += ms;
        await Promise.resolve(); // yield to microtask queue
      }
    };

    process.env.HERDR_JEV_READY_TIMEOUT_MS = "5000";

    // 1. Slow boot then delivery
    let readCount = 0;
    let promptCalls = 0;
    let client: HerdrClient = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => {
        readCount++;
        if (promptCalls > 0) return commandResult(true, "some text\n>\nhello");
        if (readCount >= 3) return commandResult(true, "some text\n>\nmore text");
        return commandResult(true, "booting...");
      },
      readAgent: async () => {
        readCount++;
        if (promptCalls > 0) return commandResult(true, "some text\n>\nhello");
        if (readCount >= 3) return commandResult(true, "some text\n>\nmore text");
        return commandResult(true, "booting...");
      },
      prompt: async () => { promptCalls++; return commandResult(true); },
    };

    let res = await launchStageInHerdr({
      client: "antigravity", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock
    } as any);
    if(!res.ok) console.log(res); expect(res.ok).toBe(true);
    expect(readCount).toBeGreaterThanOrEqual(3);
    expect(promptCalls).toBe(1);

    // 2. Timeout without sending
    readCount = 0;
    promptCalls = 0;
    client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => { readCount++; return commandResult(true, "never ready text"); },
      readAgent: async () => { readCount++; return commandResult(true, "never ready text"); },
      prompt: async () => { promptCalls++; return commandResult(true); },
    };

    res = await launchStageInHerdr({
      client: "antigravity", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock
    } as any);
    expect(res.ok).toBe(false);
    expect(res.ackStatus).toBe("unknown");
    expect(res.error).toContain("timed out");
    expect(promptCalls).toBe(0);

    // 3. Stalled once then delivered on the single retry
    readCount = 0;
    promptCalls = 0;
    client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => {
        readCount++;
        if (promptCalls === 0) return commandResult(true, "\n>\n");
        if (promptCalls === 1) return commandResult(true, "\n>\n");
        return commandResult(true, "\n>\nhello");
      },
      readAgent: async () => {
        readCount++;
        if (promptCalls === 0) return commandResult(true, "\n>\n");
        if (promptCalls === 1) return commandResult(true, "\n>\n");
        return commandResult(true, "\n>\nhello");
      },
      prompt: async () => {
        promptCalls++;
        if (promptCalls === 1) return commandResult(false, "agent_prompt_stalled");
        return commandResult(true);
      },
    };

    res = await launchStageInHerdr({
      client: "antigravity", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock
    } as any);
    expect(res.ok).toBe(true);
    expect(promptCalls).toBe(2);

    // 4. Text already visible means no retry
    readCount = 0;
    promptCalls = 0;
    client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => {
        readCount++;
        if (promptCalls === 0) return commandResult(true, "\n>\n");
        return commandResult(true, "\n>\nhello");
      },
      readAgent: async () => {
        readCount++;
        if (promptCalls === 0) return commandResult(true, "\n>\n");
        return commandResult(true, "\n>\nhello");
      },
      prompt: async () => {
        promptCalls++;
        return commandResult(false, "agent_prompt_stalled");
      },
    };

    res = await launchStageInHerdr({
      client: "antigravity", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock
    } as any);
    expect(res.ok).toBe(false);
    expect(promptCalls).toBe(1);
  });

  it("detects agy trust dialog and returns blocked", async () => {
    const fakeClock = { now: () => 1000000, sleep: async () => {} };
    const client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => commandResult(true, "Do you trust this folder? Yes, I trust this folder / No, exit"),
      readAgent: async () => commandResult(true, "Do you trust this folder? Yes, I trust this folder / No, exit"),
      prompt: async () => commandResult(true),
    };
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock } as any);
    expect(res.ok).toBe(false);
    expect(res.ackStatus).toBe("blocked");
    expect(res.trustRequired).toBe(true);
    expect(res.promptPending).toBe(true);
    expect(res.hint).toContain("confirm trust in the pane, then send the task with peer-message");
  });

  it("detects Claude Code trust dialog and returns blocked", async () => {
    const fakeClock = { now: () => 1000000, sleep: async () => {} };
    const client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => commandResult(true, "1) Trust and continue\n2) Exit"),
      readAgent: async () => commandResult(true, "1) Trust and continue\n2) Exit"),
      prompt: async () => commandResult(true),
    };
    const res = await launchStageInHerdr({ client: "claude", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock } as any);
    expect(res.ok).toBe(false);
    expect(res.ackStatus).toBe("blocked");
    expect(res.trustRequired).toBe(true);
  });

  it("detects Codex trust dialog and returns blocked", async () => {
    const fakeClock = { now: () => 1000000, sleep: async () => {} };
    const client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => commandResult(true, "Yes, I trust this folder\nEnter to confirm"),
      readAgent: async () => commandResult(true, "Yes, I trust this folder\nEnter to confirm"),
      prompt: async () => commandResult(true),
    };
    const res = await launchStageInHerdr({ client: "codex", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock } as any);
    expect(res.ok).toBe(false);
    expect(res.ackStatus).toBe("blocked");
    expect(res.trustRequired).toBe(true);
  });

  it("polls for the trust dialog on every tick and returns immediately on appearance", async () => {
    let tickCount = 0;
    const fakeClock = { 
      now: () => 1000000 + tickCount * 500, 
      sleep: async () => { tickCount++; } 
    };
    
    let readAgentCount = 0;
    const client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"starting"}}}'),
      readAgent: async () => {
        readAgentCount++;
        if (readAgentCount === 3) {
          return commandResult(true, "Do you trust the contents\nof this project?\n\n> Yes, I trust this\nfolder");
        }
        return commandResult(true, "Loading...");
      },
      prompt: async () => commandResult(true),
    };
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock } as any);
    expect(res.ok).toBe(false);
    expect(res.ackStatus).toBe("blocked");
    expect(res.trustRequired).toBe(true);
    // It should exit exactly on the 3rd readAgent call.
    expect(readAgentCount).toBe(3);
    // Which means it slept exactly 2 times (initial check + tick 1 + tick 2). Wait: 
    // initial check (1) -> loop start -> getAgent/readAgent (2) -> sleep -> loop start -> getAgent/readAgent (3) -> detected!
    expect(tickCount).toBe(1);
  });

  it("detects 27-column agy trust dialog from fixture and returns trustRequired", async () => {
    const fixturePath = require("path").join(process.cwd(), "tests/fixtures/agy-trust-dialog-27cols.txt");
    const stdout = require("fs").readFileSync(fixturePath, "utf-8");
    const fakeClock = { now: () => 1000000, sleep: async () => {} };
    const client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, '{"result":{"agent":{"agent_status":"idle"}}}'),
      readPane: async () => commandResult(true, stdout),
      readAgent: async () => commandResult(true, stdout),
      prompt: async () => commandResult(true),
    };
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: client, handoffPrompt: "hello", clock: fakeClock } as any);
    expect(res.ok).toBe(false);
    expect(res.ackStatus).toBe("blocked");
    expect(res.trustRequired).toBe(true);
  });
});




describe("a slow prompt start does not fail the launch", () => {
  const PROMPT = "implement the billing export for the quarterly report";
  const idle = '{"result":{"agent":{"agent_status":"idle"}}}';
  const working = '{"result":{"agent":{"agent_status":"working"}}}';

  function slowStartClient(options: { startsAfterMs: number; screenAfterPrompt: string; startedState?: string; startsOnPrompt?: number }) {
    let mockNow = 1000000;
    let stalledAt: number | null = null;
    const prompts: string[] = [];
    const clock = { now: () => mockNow, sleep: async (ms: number) => { mockNow += ms; } };
    const client = {
      splitCurrent: async () => commandResult(true, '{"result":{"pane":{"pane_id":"pane-42"}}}'),
      startAgent: async () => commandResult(true),
      closePane: async () => commandResult(true),
      getAgent: async () => commandResult(true, stalledAt !== null && prompts.length >= (options.startsOnPrompt ?? 1) && mockNow - stalledAt >= options.startsAfterMs
        ? options.startedState ? JSON.stringify({ result: { agent: { agent_status: options.startedState } } }) : working
        : idle),
      readAgent: async () => commandResult(true, prompts.length === 0 ? "\n>\n" : options.screenAfterPrompt),
      readPane: async () => commandResult(true, prompts.length === 0 ? "\n>\n" : options.screenAfterPrompt),
      prompt: async (input: { text: string }) => {
        prompts.push(input.text);
        stalledAt = mockNow;
        return commandResult(false, "", '{"error":{"code":"agent_prompt_stalled","message":"agent prompt produced no observed working or blocked state within 5000 ms; current status is idle"},"id":"cli:agent:prompt"}');
      },
    } as unknown as HerdrClient;
    return { client, clock, prompts };
  }

  it("treats the prompt as delivered when the worker starts working after the herdr stall window", async () => {
    const run = slowStartClient({ startsAfterMs: 12000, screenAfterPrompt: `\n>\n${PROMPT}` });
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: run.client, handoffPrompt: PROMPT, clock: run.clock } as any);
    expect(res.ok).toBe(true);
    expect(res.promptDelivered).toBe(true);
    expect(res.error).toBeUndefined();
    expect(run.prompts).toEqual([PROMPT]);
  });

  it("does not resend the prompt when it is not yet visible but the worker starts working late", async () => {
    const run = slowStartClient({ startsAfterMs: 12000, screenAfterPrompt: "\n>\n" });
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: run.client, handoffPrompt: PROMPT, clock: run.clock } as any);
    expect(res.ok).toBe(true);
    expect(run.prompts).toEqual([PROMPT]);
  });

  it("still reports a pending prompt when the worker never starts within the grace window", async () => {
    const run = slowStartClient({ startsAfterMs: Number.MAX_SAFE_INTEGER, screenAfterPrompt: `\n>\n${PROMPT}` });
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: run.client, handoffPrompt: PROMPT, clock: run.clock } as any);
    expect(res.ok).toBe(false);
    expect(res.promptPending).toBe(true);
    expect(run.prompts).toEqual([PROMPT]);
  });

  it("watches a stalled resend too and does not send a third time when the worker starts late", async () => {
    const run = slowStartClient({ startsAfterMs: 12000, screenAfterPrompt: "\n>\n", startsOnPrompt: 2 });
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: run.client, handoffPrompt: PROMPT, clock: run.clock } as any);
    expect(res.ok).toBe(true);
    expect(res.promptDelivered).toBe(true);
    expect(run.prompts).toEqual([PROMPT, PROMPT]);
  });

  it("treats the prompt as delivered when the worker already finished a short turn when first checked", async () => {
    const run = slowStartClient({ startsAfterMs: 0, screenAfterPrompt: "\n>\n", startedState: "done" });
    const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: run.client, handoffPrompt: PROMPT, clock: run.clock } as any);
    expect(res.ok).toBe(true);
    expect(run.prompts).toEqual([PROMPT]);
  });

  it.each([["20s"], ["1e5"], ["-5"], ["abc"]])("ignores an invalid HERDR_JEV_PROMPT_START_GRACE_MS (%s)", async (value) => {
    const previous = process.env.HERDR_JEV_PROMPT_START_GRACE_MS;
    process.env.HERDR_JEV_PROMPT_START_GRACE_MS = value;
    try {
      const run = slowStartClient({ startsAfterMs: 12000, screenAfterPrompt: `\n>\n${PROMPT}` });
      const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: run.client, handoffPrompt: PROMPT, clock: run.clock } as any);
      expect(res.ok).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.HERDR_JEV_PROMPT_START_GRACE_MS; else process.env.HERDR_JEV_PROMPT_START_GRACE_MS = previous;
    }
  });

  it("lets HERDR_JEV_PROMPT_START_GRACE_MS shorten the window", async () => {
    const previous = process.env.HERDR_JEV_PROMPT_START_GRACE_MS;
    process.env.HERDR_JEV_PROMPT_START_GRACE_MS = "1000";
    try {
      const run = slowStartClient({ startsAfterMs: 12000, screenAfterPrompt: `\n>\n${PROMPT}` });
      const res = await launchStageInHerdr({ client: "antigravity", stage, layout: "split", herdr: run.client, handoffPrompt: PROMPT, clock: run.clock } as any);
      expect(res.ok).toBe(false);
      expect(res.promptPending).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.HERDR_JEV_PROMPT_START_GRACE_MS; else process.env.HERDR_JEV_PROMPT_START_GRACE_MS = previous;
    }
  });
});
