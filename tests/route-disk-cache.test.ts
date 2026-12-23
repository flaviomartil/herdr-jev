import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RouteDiskCache, ROUTE_CACHE_MAX_ENTRIES, ROUTE_CACHE_TTL_MS } from "../src/routing/route-cache.js";
import { TurnRouter } from "../src/routing/router.js";

const SECRET_PROMPT = "refactor the zebra-quokka-7731 billing module across 6 files";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "route-disk-cache-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function fakeFetch(counter: { requests: number }, delayMs = 0) {
  return (async (_url: unknown, options?: { body?: unknown }) => {
    counter.requests++;
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const { questions } = JSON.parse(String(options?.body));
    const answers: Record<string, any> = {};
    for (const [id, question] of Object.entries(questions) as Array<[string, any]>) {
      answers[id] =
        question.type === "noul"
          ? { type: "noul", noul: id === "tool::Read" ? 1 : 0.1 }
          : question.type === "score"
            ? { type: "score", score: 2, probabilities: { "2": 1 } }
            : {
                type: "choice",
                choice: id === "turn::intent" ? "modify" : id === "turn::work_shape" ? "implement" : "none",
                probabilities: { [id === "turn::intent" ? "modify" : id === "turn::work_shape" ? "implement" : "none"]: 1 },
                confidence: 1,
              };
    }
    return new Response(JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 2 } }), {
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

function makeRouter(cache: RouteDiskCache, counter: { requests: number }, extra: { deadlineMs?: number; delayMs?: number; mode?: "active" | "shadow" } = {}) {
  return new TurnRouter({
    mode: extra.mode ?? "active",
    diskCache: cache,
    jevOptions: { apiKey: "test-key", deadlineMs: extra.deadlineMs, fetch: fakeFetch(counter, extra.delayMs) },
  });
}

async function routeSettled(router: TurnRouter, input: Parameters<TurnRouter["route"]>[0]) {
  const routed = await router.route(input);
  await router.settleWrites(5000);
  return routed;
}

test("a second identical prompt in a fresh router is served from the disk cache with no classification call", async () => {
  const cache = new RouteDiskCache({ dir });
  const first = { requests: 0 };
  const a = await routeSettled(makeRouter(cache, first), { message: SECRET_PROMPT });
  expect(first.requests).toBe(1);
  expect(a.telemetry.source).toBe("jev");

  const second = { requests: 0 };
  const b = await makeRouter(cache, second).route({ message: SECRET_PROMPT });
  expect(second.requests).toBe(0);
  expect(b.telemetry.source).toBe("cache");
  expect(b.decision).toEqual(a.decision);
  expect(b.observation.reason).toBe("judged");
});

test("a different prompt is not served from the disk cache", async () => {
  const cache = new RouteDiskCache({ dir });
  await routeSettled(makeRouter(cache, { requests: 0 }), { message: SECRET_PROMPT });
  const counter = { requests: 0 };
  const other = await makeRouter(cache, counter).route({ message: `${SECRET_PROMPT} and also the invoices` });
  expect(counter.requests).toBe(1);
  expect(other.telemetry.source).toBe("jev");
});

test("shadow and active share the stored classification and each applies its own mode", async () => {
  const cache = new RouteDiskCache({ dir });
  const active = await routeSettled(makeRouter(cache, { requests: 0 }), { message: SECRET_PROMPT });
  const counter = { requests: 0 };
  const shadow = await makeRouter(cache, counter, { mode: "shadow" }).route({ message: SECRET_PROMPT });
  expect(counter.requests).toBe(0);
  expect(shadow.observation.reason).toBe("shadow");
  expect(shadow.observation.judged).toEqual(active.observation.applied);
  expect(shadow.decision).not.toEqual(active.decision);
});

test("an expired entry is not served and the prompt is classified again", async () => {
  let clock = 1_000_000;
  const cache = new RouteDiskCache({ dir, now: () => clock });
  await routeSettled(makeRouter(cache, { requests: 0 }), { message: SECRET_PROMPT });

  clock += ROUTE_CACHE_TTL_MS - 1;
  const fresh = { requests: 0 };
  await makeRouter(cache, fresh).route({ message: SECRET_PROMPT });
  expect(fresh.requests).toBe(0);

  clock += 2;
  const stale = { requests: 0 };
  await makeRouter(cache, stale).route({ message: SECRET_PROMPT });
  expect(stale.requests).toBe(1);
});

test("a corrupt, truncated or foreign cache file behaves as empty and is repaired on the next write", async () => {
  const file = join(dir, "route-cache.json");
  for (const garbage of ["{not json", "", "[]", '{"v":99,"entries":[]}', '{"v":1,"entries":"nope"}', '{"v":1,"entries":[{"k":1}]}', "\u0000\u0000\u0000"]) {
    writeFileSync(file, garbage);
    const cache = new RouteDiskCache({ dir });
    const counter = { requests: 0 };
    const routed = await routeSettled(makeRouter(cache, counter), { message: SECRET_PROMPT });
    expect(counter.requests).toBe(1);
    expect(routed.telemetry.source).toBe("jev");
    const again = { requests: 0 };
    await makeRouter(cache, again).route({ message: SECRET_PROMPT });
    expect(again.requests).toBe(0);
  }
});

test("an unreadable cache location never breaks or delays routing", async () => {
  const blocked = join(dir, "blocked");
  writeFileSync(blocked, "a file where the state directory should be");
  const cache = new RouteDiskCache({ dir: join(blocked, "state") });
  const counter = { requests: 0 };
  const routed = await makeRouter(cache, counter).route({ message: SECRET_PROMPT });
  expect(routed.telemetry.source).toBe("jev");
  expect(await cache.set("k", {})).toBe(false);
});

test("the cache file never contains the prompt text or the recent context", async () => {
  const cache = new RouteDiskCache({ dir });
  const context = "quokka-context-sentinel-4411";
  await routeSettled(makeRouter(cache, { requests: 0 }), { message: SECRET_PROMPT, recentContext: context });
  const raw = readFileSync(join(dir, "route-cache.json"), "utf8");
  expect(raw.length).toBeGreaterThan(50);
  expect(raw).not.toContain(SECRET_PROMPT);
  expect(raw).not.toContain("zebra-quokka");
  expect(raw).not.toContain("billing");
  expect(raw).not.toContain(context);
  for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), "utf8")).not.toContain("zebra-quokka");
});

test("free text smuggled into an answer is not stored", async () => {
  const cache = new RouteDiskCache({ dir });
  await cache.set("k1", { "turn::intent": { type: "choice", choice: "modify", probabilities: { modify: 1 }, reasoning: SECRET_PROMPT, nested: { text: SECRET_PROMPT } } });
  const raw = readFileSync(join(dir, "route-cache.json"), "utf8");
  expect(raw).not.toContain("zebra-quokka");
  expect(raw).toContain("modify");
});

test("the entry cap holds and the oldest entries are evicted first", async () => {
  let clock = 5_000;
  const cache = new RouteDiskCache({ dir, maxEntries: 3, now: () => (clock += 10) });
  for (const key of ["a", "b", "c", "d", "e"]) await cache.set(key, { q: { type: "noul", noul: 0.5 } });
  expect(cache.get("a")).toBeNull();
  expect(cache.get("b")).toBeNull();
  expect(cache.get("c")).not.toBeNull();
  expect(cache.get("d")).not.toBeNull();
  expect(cache.get("e")).not.toBeNull();
  const stored = JSON.parse(readFileSync(join(dir, "route-cache.json"), "utf8")) as { entries: unknown[] };
  expect(stored.entries).toHaveLength(3);
  expect(ROUTE_CACHE_MAX_ENTRIES).toBe(256);
});

test("a rewrite of an existing key refreshes it instead of duplicating it", async () => {
  let clock = 100;
  const cache = new RouteDiskCache({ dir, maxEntries: 2, now: () => (clock += 10) });
  await cache.set("a", { q: { type: "noul", noul: 0.1 } });
  await cache.set("b", { q: { type: "noul", noul: 0.2 } });
  await cache.set("a", { q: { type: "noul", noul: 0.3 } });
  await cache.set("c", { q: { type: "noul", noul: 0.4 } });
  expect(cache.get("b")).toBeNull();
  expect(cache.get("a")?.q?.noul).toBe(0.3);
  expect(cache.get("c")).not.toBeNull();
});

test("concurrent writers in one process leave a valid file holding every entry", async () => {
  const cache = new RouteDiskCache({ dir });
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => new RouteDiskCache({ dir }).set(`key-${i}`, { q: { type: "noul", noul: i / 100 } })));
  const parsed = JSON.parse(readFileSync(join(dir, "route-cache.json"), "utf8")) as { entries: { k: string }[] };
  expect(parsed.entries.length).toBe(results.filter(Boolean).length);
  expect(parsed.entries.length).toBeGreaterThan(0);
  for (const entry of parsed.entries) expect(cache.get(entry.k)).not.toBeNull();
  expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("concurrent writer processes leave a valid file", async () => {
  const script = join(dir, "writer.ts");
  writeFileSync(
    script,
    `import { RouteDiskCache } from ${JSON.stringify(join(import.meta.dir, "../src/routing/route-cache.ts"))};
const [dir, tag] = process.argv.slice(2);
const cache = new RouteDiskCache({ dir });
for (let i = 0; i < 15; i++) await cache.set(tag + "-" + i, { q: { type: "noul", noul: 0.5 } });
`,
  );
  const state = join(dir, "state");
  mkdirSync(state);
  const children = ["p1", "p2", "p3", "p4"].map((tag) => Bun.spawn(["bun", script, state, tag], { stdout: "ignore", stderr: "pipe" }));
  await Promise.all(children.map((child) => child.exited));
  for (const child of children) expect(child.exitCode).toBe(0);
  const raw = readFileSync(join(state, "route-cache.json"), "utf8");
  const parsed = JSON.parse(raw) as { v: number; entries: { k: string; a: unknown }[] };
  expect(parsed.v).toBe(1);
  expect(parsed.entries.length).toBeGreaterThan(0);
  expect(parsed.entries.length).toBeLessThanOrEqual(60);
  expect(new Set(parsed.entries.map((entry) => entry.k)).size).toBe(parsed.entries.length);
  expect(readdirSync(state).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  expect(existsSync(join(state, "route-cache.json.lock"))).toBe(false);
});

test("a classification that returns after the deadline is written to the cache and serves the next identical prompt", async () => {
  const cache = new RouteDiskCache({ dir });
  const slow = { requests: 0 };
  const router = makeRouter(cache, slow, { deadlineMs: 60, delayMs: 160 });
  const first = await router.route({ message: SECRET_PROMPT });
  expect(first.telemetry.source).toBe("fallback");
  expect(first.observation.reason).toBe("deadline");
  expect(existsSync(join(dir, "route-cache.json"))).toBe(false);

  await router.settleLate(2000);
  expect(existsSync(join(dir, "route-cache.json"))).toBe(true);

  const next = { requests: 0 };
  const second = await makeRouter(cache, next).route({ message: SECRET_PROMPT });
  expect(next.requests).toBe(0);
  expect(second.telemetry.source).toBe("cache");
  expect(second.decision.tier).toBe("deep");
});

test("settleLate returns at once when nothing is pending and stays inside its window when the answer never comes", async () => {
  const cache = new RouteDiskCache({ dir });
  await makeRouter(cache, { requests: 0 }).settleLate(600_000);

  const router = makeRouter(cache, { requests: 0 }, { deadlineMs: 40, delayMs: 20_000 });
  await router.route({ message: SECRET_PROMPT });
  const beganWaiting = performance.now();
  await router.settleLate(150);
  const waited = performance.now() - beganWaiting;
  expect(waited).toBeGreaterThanOrEqual(140);
  expect(waited).toBeLessThan(10_000);
  expect(existsSync(join(dir, "route-cache.json"))).toBe(false);
});

test("a changed tool description with the same tool names is not served from the cache", async () => {
  const cache = new RouteDiskCache({ dir });
  const withDescription = (description: string) => (counter: { requests: number }) =>
    new TurnRouter({
      mode: "active",
      diskCache: cache,
      tools: { Read: { description, risk: "read" } },
      jevOptions: { apiKey: "test-key", fetch: fakeFetch(counter) },
    });
  const first = { requests: 0 };
  await routeSettled(withDescription("Inspect files and read documentation.")(first), { message: SECRET_PROMPT });
  expect(first.requests).toBe(1);

  const same = { requests: 0 };
  expect((await withDescription("Inspect files and read documentation.")(same).route({ message: SECRET_PROMPT })).telemetry.source).toBe("cache");
  expect(same.requests).toBe(0);

  const changed = { requests: 0 };
  const rerouted = await withDescription("Open any file for reading and nothing else.")(changed).route({ message: SECRET_PROMPT });
  expect(changed.requests).toBe(1);
  expect(rerouted.telemetry.source).toBe("jev");
});

test("a changed skill description with the same skill ids is not served from the cache", async () => {
  const cache = new RouteDiskCache({ dir });
  const withSkill = (description: string) => (counter: { requests: number }) =>
    new TurnRouter({
      mode: "active",
      diskCache: cache,
      skills: { review: { description } },
      jevOptions: { apiKey: "test-key", fetch: fakeFetch(counter) },
    });
  await routeSettled(withSkill("Review a diff for correctness bugs.")({ requests: 0 }), { message: SECRET_PROMPT });
  const changed = { requests: 0 };
  await withSkill("Write release notes from commit history.")(changed).route({ message: SECRET_PROMPT });
  expect(changed.requests).toBe(1);
});

class SlowCache extends RouteDiskCache {
  finished = 0;
  constructor(options: ConstructorParameters<typeof RouteDiskCache>[0], private readonly delayMs = 300) {
    super(options);
  }
  async set(key: string, answers: unknown): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const stored = await super.set(key, answers);
    this.finished++;
    return stored;
  }
}

test("the disk write happens after the route result is returned and settleWrites waits for it", async () => {
  const cache = new SlowCache({ dir });
  const router = makeRouter(cache, { requests: 0 });
  const result = await router.route({ message: SECRET_PROMPT });
  expect(result.telemetry.source).toBe("jev");
  expect(cache.finished).toBe(0);
  expect(existsSync(join(dir, "route-cache.json"))).toBe(false);

  await router.settleWrites(5000);
  expect(cache.finished).toBe(1);
  const next = { requests: 0 };
  const again = await makeRouter(cache, next).route({ message: SECRET_PROMPT });
  expect(next.requests).toBe(0);
  expect(again.telemetry.source).toBe("cache");
});

test("settleWrites returns at once when nothing was written and stays inside its window when the write is slow", async () => {
  const idle = makeRouter(new RouteDiskCache({ dir }), { requests: 0 });
  await idle.settleWrites(600_000);

  const slow = new SlowCache({ dir }, 20_000);
  const router = makeRouter(slow, { requests: 0 });
  await router.route({ message: SECRET_PROMPT });
  const beganWaiting = performance.now();
  await router.settleWrites(60);
  expect(performance.now() - beganWaiting).toBeLessThan(10_000);
  expect(slow.finished).toBe(0);
});

test("a cache hit recomputes the decision from the pins in force at that moment", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "route-disk-cfg-"));
  const stateDir = mkdtempSync(join(tmpdir(), "route-disk-state-"));
  try {
    const pin = (model: string) =>
      writeFileSync(join(configDir, "routing.json"), JSON.stringify({ pins: { "claude.implementer": { client: "codex", model } }, overrides: {} }));
    const cache = new RouteDiskCache({ dir });
    const make = (counter: { requests: number }) =>
      new TurnRouter({ mode: "active", client: "claude", configDir, stateDir, diskCache: cache, jevOptions: { apiKey: "test-key", fetch: fakeFetch(counter) } });

    pin("gpt-6-luna");
    const first = await routeSettled(make({ requests: 0 }), { message: SECRET_PROMPT });
    expect(first.decision.delegation?.target).toMatchObject({ client: "codex", model: "gpt-6-luna" });

    pin("gpt-6-sol");
    const counter = { requests: 0 };
    const second = await make(counter).route({ message: SECRET_PROMPT });
    expect(counter.requests).toBe(0);
    expect(second.telemetry.source).toBe("cache");
    expect(second.decision.delegation?.target).toMatchObject({ client: "codex", model: "gpt-6-sol" });
    expect(second.decision.tier).toBe(first.decision.tier);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
