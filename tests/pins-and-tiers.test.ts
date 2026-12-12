import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getPinFor,
  listPins,
  loadRoutingConfig,
  resolveModelAlias,
  resolveModelsLocalPath,
  resolveRoutingConfigPath,
  saveRoutingConfig,
  setPin,
  unsetPin,
} from "../src/config/pins.js";
import { resolveActiveModel } from "../src/config/catalog.js";
import { planExecution } from "../src/pipelines/planner.js";
import { decideRoute } from "../src/routing/policy.js";
import { renderDelegationBlock } from "../src/routing/prompt.js";
import { heuristicRoute, TurnRouter } from "../src/routing/router.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { POSIX_MODES } from "./helpers.js";
import type { TriageDecision } from "../src/types/index.js";

let configDir: string;
let stateDir: string;
let harness: FakeHarness | undefined;
const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "herdr-jev-pins-cfg-"));
  stateDir = mkdtempSync(join(tmpdir(), "herdr-jev-pins-state-"));
  setEnv("HERDR_JEV_CONFIG_DIR", configDir);
  setEnv("HERDR_JEV_STATE_DIR", stateDir);
  setEnv("HERDR_JEV_HEALTH_DIR", stateDir);
  setEnv("HERDR_JEV_CROSS_HARNESS", undefined);
  setEnv("HERDR_JEV_CLAUDE_IMPLEMENTER", undefined);
});

afterEach(() => {
  harness?.restore();
  harness = undefined;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  rmSync(configDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
});

describe("persistent cross-harness pins & alias resolution", () => {
  it("sets, lists, resolves aliases, persists with 0600 mode, and unsets pins", () => {
    const updated = setPin(
      "claude:implementer",
      { client: "codex", model: "luna", effort: "xhigh" },
      configDir,
    );
    expect(updated.pins["claude.implementer"]).toEqual({
      client: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
      fallback: "auto",
    });

    const mode = statSync(resolveRoutingConfigPath(configDir)).mode & 0o777;
    if (POSIX_MODES) expect(mode).toBe(0o600);

    const pins = listPins(configDir);
    expect(pins).toEqual([
      {
        key: "claude.implementer",
        pin: { client: "codex", model: "gpt-6-luna", effort: "xhigh", fallback: "auto" },
      },
    ]);

    expect(getPinFor("claude", "implementer", configDir)?.pin.model).toBe("gpt-6-luna");

    unsetPin("claude.implementer", configDir);
    expect(listPins(configDir)).toEqual([]);
  });

  it("warns about a corrupt routing.json and backs it up before the next write", () => {
    const routingPath = resolveRoutingConfigPath(configDir);
    const corrupt = '{"pins":{"claude.implementer":{"client":"codex","model":"gpt-6-luna"}';
    writeFileSync(routingPath, corrupt);
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(listPins(configDir)).toEqual([]);
      setPin("claude.reviewer", { client: "codex", model: "sol" }, configDir);
    } finally {
      process.stderr.write = realWrite;
    }
    expect(writes.join("")).toContain("unreadable");
    const backups = readdirSync(configDir).filter((f) => f.startsWith("routing.json.corrupt-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(configDir, backups[0]!), "utf-8")).toBe(corrupt);
    expect(listPins(configDir).map((p) => p.key)).toEqual(["claude.reviewer"]);
  });

  it("treats a missing routing.json as no pins without warning or backup", () => {
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(listPins(configDir)).toEqual([]);
      setPin("claude.reviewer", { client: "codex", model: "sol" }, configDir);
    } finally {
      process.stderr.write = realWrite;
    }
    expect(writes.join("")).not.toContain("unreadable");
    expect(readdirSync(configDir).filter((f) => f.includes(".corrupt-"))).toEqual([]);
  });

  it("refuses symlinked routing.json target", () => {
    const target = join(configDir, "other.json");
    writeFileSync(target, "{}");
    symlinkSync(target, resolveRoutingConfigPath(configDir));
    expect(() =>
      saveRoutingConfig({ pins: {}, overrides: {} }, configDir),
    ).toThrow(/symlink/i);
  });

  it("resolves family aliases and prefers newer live ids from models.local.json", () => {
    expect(resolveModelAlias("codex", "luna", configDir)).toBe("gpt-6-luna");
    expect(resolveModelAlias("codex", "terra", configDir)).toBe("gpt-6.1-terra");
    expect(resolveModelAlias("codex", "sol", configDir)).toBe("gpt-6.2-sol");
    expect(resolveModelAlias("codex", "astra", configDir)).toBe("gpt-6.2-astra");
    expect(resolveModelAlias("claude", "fable", configDir)).toBe("claude-fable-5-2");
    expect(resolveModelAlias("claude", "sonnet", configDir)).toBe("claude-sonnet-5-5");
    expect(resolveModelAlias("antigravity", "neon", configDir)).toBe("gemini-4-neon");
    expect(resolveModelAlias("antigravity", "hydrogen", configDir)).toBe("gemini-4-hydrogen");

    writeFileSync(
      resolveModelsLocalPath(configDir),
      JSON.stringify({
        updatedAt: "2026-12-05T12:00:00.000Z",
        clients: {},
        discovered: {
          codex: { ids: ["gpt-6.3-luna", "gpt-6.2-astra"] },
        },
      }),
    );
    expect(resolveModelAlias("codex", "luna", configDir)).toBe("gpt-6.3-luna");
  });

  it("enforces layered precedence: env > routing pins > routing overrides > models.local.json > config/models.json", () => {
    // Layer 5: bundled config/models.json
    expect(resolveActiveModel("claude", "implementer", configDir).model).toBe("claude-sonnet-5-5");

    // Layer 4: models.local.json beats config/models.json
    writeFileSync(
      resolveModelsLocalPath(configDir),
      JSON.stringify({
        updatedAt: "2026-12-05T12:00:00.000Z",
        clients: {
          claude: {
            implementer: {
              model: "claude-sonnet-5-6",
              fallbackChain: ["claude-sonnet-5-6", "claude-sonnet-5-5"],
              defaultEffort: "xhigh",
            },
          },
        },
      }),
    );
    expect(resolveActiveModel("claude", "implementer", configDir).model).toBe("claude-sonnet-5-6");

    // Layer 3: routing.json override beats models.local.json
    saveRoutingConfig(
      { pins: {}, overrides: { "claude.implementer": "claude-opus-5-5" } },
      configDir,
    );
    expect(resolveActiveModel("claude", "implementer", configDir).model).toBe("claude-opus-5-5");

    // Layer 2: same-client pin beats override
    setPin("claude.implementer", { client: "claude", model: "fable", effort: "max" }, configDir);
    const pinnedRes = resolveActiveModel("claude", "implementer", configDir);
    expect(pinnedRes.model).toBe("claude-fable-5-2");
    expect(pinnedRes.entry.defaultEffort).toBe("max");

    // Layer 1: env var beats pin
    setEnv("HERDR_JEV_CLAUDE_IMPLEMENTER", "claude-haiku-5-5");
    expect(resolveActiveModel("claude", "implementer", configDir).model).toBe("claude-haiku-5-5");
  });

  it("loads legacy herdr-jev-models.json overrides non-destructively when routing.json is absent", () => {
    writeFileSync(
      join(configDir, "herdr-jev-models.json"),
      JSON.stringify({ "codex.advisor": "gpt-6.2-sol" }),
    );
    const cfg = loadRoutingConfig(configDir);
    expect(cfg.overrides["codex.advisor"]).toBe("gpt-6.2-sol");
  });
});

describe("4-tier routing, work_shape & planner integration with persistent pins", () => {
  it("applies cross-harness pin claude.implementer -> codex/luna xhigh in TurnRouter and planExecution", async () => {
    setPin("claude.implementer", { client: "codex", model: "luna", effort: "xhigh" }, configDir);
    harness = createFakeHarness("contract", { FAKE_PROFILE: "claude-fable" });

    const triage: TriageDecision = {
      complexity: "moderate",
      confidence: 0.95,
      needsResearch: false,
      effort: "high",
      recommendedPipeline: "triad",
      latencyMs: 220,
      rawAnswers: {},
    };

    const plan = planExecution("Implement oauth token refresh", "claude", triage, {
      configDir,
      stateDir,
      delegation: { model: "opus-5", availableModels: ["claude-sonnet-5", "opus-5"] },
    });

    const implStage = plan.stages.find((s) => s.role === "implementer");
    expect(implStage).toMatchObject({
      client: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
    });

    const execImpl = plan.executionStages?.find((s) => s.role === "implementer");
    expect(execImpl).toMatchObject({
      client: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
    });

    // TurnRouter offline heuristic also honors the pin and renders <delegation_route>
    const h = heuristicRoute(
      { message: "Implement oauth token refresh", client: "claude", configDir, stateDir },
    );
    expect(h.workShape).toBe("implement");
    expect(h.delegation).toMatchObject({
      mode: "delegate",
      tier: "implementer",
      pinned: true,
      target: { client: "codex", model: "gpt-6-luna", effort: "xhigh" },
    });

    const block = renderDelegationBlock(h.delegation);
    expect(block).toContain("<delegation_route>");
    expect(block).toContain("codex/gpt-6-luna (effort: xhigh) [pinned]");

    // Direct turns produce empty delegation block
    const direct = heuristicRoute({ message: "What is a mutex?", client: "claude", configDir, stateDir });
    expect(direct.delegation?.mode).toBe("direct");
    expect(renderDelegationBlock(direct.delegation)).toBe("");
  });

  it("maps Jev turn::work_shape across all 5 execution shapes", async () => {
    const shapes = [
      { shape: "direct", mode: "direct", tier: "bulk", model: "claude-haiku-5-5" },
      { shape: "bulk_parallel", mode: "delegate", tier: "bulk", model: "claude-haiku-5-5", effort: "xhigh" },
      { shape: "implement", mode: "delegate", tier: "implementer", model: "claude-sonnet-5-5", effort: "xhigh" },
      { shape: "review", mode: "delegate", tier: "reviewer", model: "claude-opus-5-5", effort: "high" },
      { shape: "architecture", mode: "delegate", tier: "advisor", model: "claude-fable-5-2", effort: "max" },
    ] as const;

    for (const tc of shapes) {
      const router = new TurnRouter({
        client: "claude",
        configDir,
        stateDir,
        jevOptions: {
          apiKey: "test-key",
          fetch: (async (_url, init) => {
            const { questions } = JSON.parse(String(init?.body));
            const answers: Record<string, any> = {};
            for (const [id, q] of Object.entries(questions) as Array<[string, any]>) {
              if (q.type === "noul") answers[id] = { type: "noul", noul: 0.2 };
              else if (q.type === "score") answers[id] = { type: "score", score: 1, probabilities: { "1": 1 } };
              else if (id === "turn::work_shape") {
                answers[id] = { type: "choice", choice: tc.shape, probabilities: { [tc.shape]: 1 }, confidence: 0.96 };
              } else if (id === "turn::intent") {
                answers[id] = { type: "choice", choice: "modify", probabilities: { modify: 1 }, confidence: 0.9 };
              } else {
                answers[id] = { type: "choice", choice: "none", probabilities: { none: 1 }, confidence: 0.9 };
              }
            }
            return new Response(JSON.stringify({ answers }), { headers: { "Content-Type": "application/json" } });
          }) as typeof fetch,
        },
      });

      const res = await router.route({ message: `run case ${tc.shape}` });
      expect(res.observation.reason).toBe("judged");
      expect(res.decision.workShape).toBe(tc.shape);
      expect(res.decision.delegation?.mode).toBe(tc.mode);
      expect(res.decision.delegation?.tier).toBe(tc.tier);
      expect(res.decision.delegation?.target.model).toBe(tc.model);
      if ("effort" in tc) {
        expect(res.decision.delegation?.target.effort).toBe(tc.effort);
      }
      if (tc.shape === "implement") {
        expect(res.decision.delegation?.reviewer?.model).toBe("claude-opus-5-5");
      }
    }
  });

  it("decideRoute infers work_shape gracefully when legacy answers omit turn::work_shape", () => {
    const decision = decideRoute(
      {
        "turn::difficulty": { probabilities: { "3": 0.9 } },
        "turn::scope": { probabilities: { "2": 0.9 } },
        "turn::intent": { choice: "modify" },
      },
      undefined,
      undefined,
      undefined,
      { client: "claude", configDir, stateDir },
    );
    expect(decision.workShape).toBe("architecture");
    expect(decision.delegation?.tier).toBe("advisor");
    expect(decision.delegation?.target.model).toBe("claude-fable-5-2");
    expect(decision.delegation?.target.effort).toBe("max");
  });
});
