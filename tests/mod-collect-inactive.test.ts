import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { setPin, unsetPin } from "../src/config/pins.js";
import { resetHarnessCaches } from "../src/harness/bridge.js";
import { recordLocalMod } from "../src/harness/backend/local/mod.js";
import { createFakeHarness, type FakeHarness } from "./fake-harness.js";
import { installFakeClients, type FakeClients } from "./fake-clients.js";
import { createTestStateDir } from "./helpers.js";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const RUN_ID = "00000000-0000-4000-8000-0000000000aa";

let state: ReturnType<typeof createTestStateDir>;
let harness: FakeHarness | undefined;

beforeEach(() => {
  state = createTestStateDir();
  resetHarnessCaches();
});

afterEach(() => {
  harness?.restore();
  harness = undefined;
  state.cleanup();
  resetHarnessCaches();
});

describe("run commands when ai-harness reports delegation inactive", () => {
  it("ends mod-collect with a blocked run and a reason instead of an exception", () => {
    harness = createFakeHarness("contract", { FAKE_INACTIVE: "1" });
    for (const command of [["mod-collect", RUN_ID, "--cwd", process.cwd()], ["mod-collect", RUN_ID, "--cwd", process.cwd(), "--wait"]]) {
      const result = spawnSync(process.execPath, [CLI, ...command], { encoding: "utf8", env: { ...process.env, HOME: state.stateDir, HERDR_JEV_TEST_GUARD: "1" }, timeout: 60_000 });
      expect({ command: command[0], status: result.status, stderr: result.stderr.includes("delegation_inactive") }).toEqual({ command: command[0], status: 0, stderr: false });
      expect(JSON.parse(result.stdout)).toMatchObject({ error: "delegation_inactive", run: { id: RUN_ID, backend: "ai-harness", state: "blocked", reason: "delegation_inactive" } });
    }
  });

  it("answers mod-status with a direct decision and the reason instead of an exception", () => {
    harness = createFakeHarness("contract", { FAKE_INACTIVE: "1" });
    const result = spawnSync(process.execPath, [CLI, "mod-status", "--session", "s1", "--turn", "t1"], { encoding: "utf8", env: { ...process.env, HOME: state.stateDir, HERDR_JEV_TEST_GUARD: "1" }, timeout: 60_000 });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ mode: "direct", reason: "delegation_inactive" });
  });
});

describe("mod-status without ai-harness", () => {
  let clients: FakeClients | undefined;
  beforeEach(() => { clients = installFakeClients(["claude", "codex"]); });
  afterEach(() => { clients?.restore(); clients = undefined; });
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const request = (session: string, turn: string, work: string) => ({ session, turn, client: "claude", role: "advisor", work, complexity: work === "simple" ? "trivial" : "moderate", availableModels: [], availableClients: [],
    objectiveDigest: digest("objective"), repositoryDigest: digest("repository"), shadow: false });
  const status = (session: string, turn: string) => spawnSync(process.execPath, [CLI, "mod-status", "--session", session, "--turn", turn], { encoding: "utf8", env: { ...process.env, HERDR_JEV_TEST_GUARD: "1" }, timeout: 60_000 });

  it("returns a saved direct decision without asking for a run", () => {
    const observation = recordLocalMod(request("direct-session", "direct-turn", "simple"));
    expect(observation.decision.mode).toBe("direct");
    const result = status("direct-session", "direct-turn");
    expect({ status: result.status, stderr: result.stderr.includes("harness_unavailable") }).toEqual({ status: 0, stderr: false });
    expect(JSON.parse(result.stdout)).toEqual({ id: observation.id, ...observation.decision });
  });

  it("reports a delegated decision whose run was not created yet as missing, not as an unavailable harness", () => {
    const observation = recordLocalMod({ ...request("delegated-session", "delegated-turn", "substantive"), availableClients: ["claude"] });
    expect(observation.decision.mode).toBe("delegate");
    const result = status("delegated-session", "delegated-turn");
    expect({ status: result.status, stderr: result.stderr.includes("harness_unavailable") }).toEqual({ status: 0, stderr: false });
    expect(JSON.parse(result.stdout)).toEqual({ id: observation.id, mode: "unknown", recorded: true, runMissing: true, targets: observation.targets });
    expect(observation.targets).toHaveLength(2);
  });

  it("shows the pinned stage that will run, not the unpinned profile target", () => {
    const configDir = process.env.HERDR_JEV_CONFIG_DIR!;
    setPin("claude.reviewer", { client: "codex", model: "gpt-6.2-sol", effort: "high" }, configDir);
    try {
      const observation = recordLocalMod({ ...request("pinned-session", "pinned-turn", "substantive"), availableClients: ["claude", "codex"] });
      const profile = (observation.decision as any).profile;
      expect(profile.reviewer.model).not.toBe("gpt-6.2-sol");
      const shown = JSON.parse(status("pinned-session", "pinned-turn").stdout);
      expect(shown.targets[1]).toEqual({ role: "reviewer", client: "codex", model: "gpt-6.2-sol", cliModel: "gpt-6.2-sol", effort: "high" });
      expect(shown.targets[0]).toMatchObject({ role: "implementer", model: profile.executor.model });
    } finally { unsetPin("claude.reviewer", configDir); }
  });
});
