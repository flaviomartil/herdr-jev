import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolveLocalDelegation } from "../src/delegation/presets.js";
import { decisionStillCurrent, type DelegatedObservation } from "../src/harness/backend/local/dispatch.js";
import { recordLocalMod } from "../src/harness/backend/local/mod.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createLocalFixture, type LocalFixture } from "./local-fixture.js";
import { createTestStateDir } from "./helpers.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

let state: ReturnType<typeof createTestStateDir>;
let fixture: LocalFixture;
let clients: FakeClients;

function record(session: string, turn: string): DelegatedObservation {
  const recorded = recordLocalMod({ session, turn, client: "claude", role: "advisor", work: "substantive", complexity: "moderate", availableModels: [], availableClients: ["claude", "codex"],
    objectiveDigest: digest("objective"), repositoryDigest: digest(realpathSync(fixture.repo)), shadow: false });
  expect(recorded.decision.mode).toBe("delegate");
  return recorded as DelegatedObservation;
}

beforeEach(() => {
  state = createTestStateDir();
  fixture = createLocalFixture();
  clients = installFakeClients(["claude", "codex"]);
});

afterEach(() => {
  clients.restore();
  fixture.cleanup();
  state.cleanup();
});

describe("local dispatch decision recomputation", () => {
  it("keeps a freshly recorded delegating decision current", () => {
    const observation = record("s1", "t1");
    expect(decisionStillCurrent(observation)).toBe(true);
  });

  it("refuses a recorded decision the resolver would no longer delegate", () => {
    const observation = record("s2", "t2");
    expect(decisionStillCurrent(observation, () => ({ mode: "direct", reason: "no_reviewer" }))).toBe(false);
  });

  it("refuses a recorded decision whose reviewer model changed", () => {
    const observation = record("s3", "t3");
    const swapReviewer: typeof resolveLocalDelegation = (_client, _substantive, _input, _explicit) => {
      const decision = structuredClone(observation.decision);
      decision.profile.reviewer.model = "another-reviewer-model";
      return decision;
    };
    expect(decisionStillCurrent(observation, swapReviewer)).toBe(false);
  });

  it("keeps a decision current when only one installed client can review", () => {
    clients.restore();
    clients = installFakeClients(["claude", "kimi"]);
    const recorded = recordLocalMod({ session: "s4", turn: "t4", client: "claude", role: "advisor", work: "substantive", complexity: "moderate", availableModels: [],
      objectiveDigest: digest("objective"), repositoryDigest: digest(realpathSync(fixture.repo)), shadow: false });
    expect(recorded.decision.mode).toBe("delegate");
    expect(decisionStillCurrent(recorded as DelegatedObservation)).toBe(true);
  });
});
