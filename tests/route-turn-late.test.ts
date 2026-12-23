import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_DIR = join(import.meta.dir, "..");
const PROMPT = "refactor the zebra-quokka-9917 ledger module across 6 files";

let root: string;
let server: ReturnType<typeof Bun.serve>;
let requests = 0;
let delayMs = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "route-turn-late-"));
  requests = 0;
  delayMs = 0;
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      requests++;
      const body = (await request.json()) as { questions: Record<string, any> };
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const answers: Record<string, any> = {};
      for (const [id, question] of Object.entries(body.questions)) {
        const pick = id === "turn::intent" ? "modify" : id === "turn::work_shape" ? "implement" : "none";
        answers[id] =
          question.type === "noul"
            ? { type: "noul", noul: id === "tool::Read" ? 1 : 0.1 }
            : question.type === "score"
              ? { type: "score", score: 2, probabilities: { "2": 1 } }
              : { type: "choice", choice: pick, probabilities: { [pick]: 1 }, confidence: 1 };
      }
      return new Response(JSON.stringify({ answers, model: "jev-fake", usage: { input_tokens: 5, output_tokens: 1 } }), { headers: { "Content-Type": "application/json" } });
    },
  });
});

afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function env(extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/proxy/i.test(key)) base[key] = value;
  }
  return {
    ...base,
    HOME: join(root, "home"),
    HERDR_JEV_CONFIG_DIR: join(root, "config"),
    HERDR_JEV_STATE_DIR: join(root, "state"),
    HERDR_JEV_TEST_GUARD: "1",
    AI_HARNESS_TEST_GUARD: "1",
    TYPESAFE_API_KEY: "test-key",
    TYPESAFE_BASE_URL: `http://127.0.0.1:${server.port}`,
    NO_COLOR: "1",
    ...extra,
  };
}

async function routeTurn(extraEnv: Record<string, string> = {}, deadline = "400", entry = "bin/herdr-jev.js"): Promise<{ json: any; ms: number; exitMs: number; stdout: string }> {
  const started = performance.now();
  const child = Bun.spawn(["bun", entry, "route-turn", "--client", "claude", "--cold", "--deadline", deadline, PROMPT, "--json"], {
    cwd: REPO_DIR,
    env: env(extraEnv),
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let stdout = "";
  let ms = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (value) {
      stdout += decoder.decode(value, { stream: true });
      try {
        JSON.parse(stdout);
        ms = ms || performance.now() - started;
      } catch {
        void 0;
      }
    }
    if (done) break;
  }
  await child.exited;
  return { json: JSON.parse(stdout), ms, exitMs: performance.now() - started, stdout };
}

test("route-turn serves a repeated prompt from the disk cache without calling the classifier", async () => {
  const first = await routeTurn();
  expect(first.json.telemetry.source).toBe("jev");
  expect(requests).toBe(1);
  const cacheFile = join(root, "state", "route-cache.json");
  expect(existsSync(cacheFile)).toBe(true);
  expect(readFileSync(cacheFile, "utf8")).not.toContain("zebra-quokka");

  const second = await routeTurn();
  expect(requests).toBe(1);
  expect(second.json.telemetry.source).toBe("cache");
  expect(second.json.decision.tier).toBe(first.json.decision.tier);
  expect(second.json.decision.delegation).toEqual(first.json.decision.delegation);
});

test("with late wait on, a classification that misses the deadline is kept for the next identical prompt", async () => {
  delayMs = 450;
  const first = await routeTurn({ HERDR_JEV_ROUTE_LATE: "1" }, "300");
  expect(first.json.telemetry.source).toBe("fallback");
  expect(first.json.observation.reason).toBe("deadline");
  expect(first.exitMs - first.ms).toBeGreaterThan(100);
  expect(first.exitMs - first.ms).toBeLessThan(8000);
  expect(existsSync(join(root, "state", "route-cache.json"))).toBe(true);

  delayMs = 0;
  const before = requests;
  const second = await routeTurn({}, "300");
  expect(requests).toBe(before);
  expect(second.json.telemetry.source).toBe("cache");
  expect(second.json.decision.tier).toBe("deep");
});

test("without late wait the process exits at the deadline and nothing is cached", async () => {
  delayMs = 700;
  const first = await routeTurn({}, "300");
  expect(first.json.observation.reason).toBe("deadline");
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(existsSync(join(root, "state", "route-cache.json"))).toBe(false);
});

test("late wait never outlives its window when the classification never answers in time", async () => {
  delayMs = 12_000;
  const first = await routeTurn({ HERDR_JEV_ROUTE_LATE: "1" }, "300");
  expect(first.json.observation.reason).toBe("deadline");
  expect(first.exitMs).toBeLessThan(8000);
  expect(existsSync(join(root, "state", "route-cache.json"))).toBe(false);
});

test("the cli.ts route-turn path shares the disk cache and still recomputes the decision from the current pins", async () => {
  mkdirSync(join(root, "config"), { recursive: true });
  const pin = (model: string) =>
    writeFileSync(join(root, "config", "routing.json"), JSON.stringify({ pins: { "claude.implementer": { client: "codex", model } }, overrides: {} }));
  pin("gpt-6-luna");
  const first = await routeTurn({}, "400", "src/cli.ts");
  expect(first.json.telemetry.source).toBe("jev");
  expect(requests).toBe(1);
  expect(first.json.decision.delegation.target.model).toBe("gpt-6-luna");
  const cacheFile = join(root, "state", "route-cache.json");
  expect(existsSync(cacheFile)).toBe(true);
  expect(readFileSync(cacheFile, "utf8")).not.toContain("zebra-quokka");

  pin("gpt-6-sol");
  const second = await routeTurn({}, "400", "src/cli.ts");
  expect(requests).toBe(1);
  expect(second.json.telemetry.source).toBe("cache");
  expect(second.json.decision.tier).toBe(first.json.decision.tier);
  expect(second.json.decision.delegation.target.model).toBe("gpt-6-sol");
});

test("the cli.ts and bin route-turn paths read each other's cache entries", async () => {
  await routeTurn({}, "400", "src/cli.ts");
  expect(requests).toBe(1);
  const viaBin = await routeTurn();
  expect(requests).toBe(1);
  expect(viaBin.json.telemetry.source).toBe("cache");
});
