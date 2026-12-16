import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrJevPlugin, redactSecrets as opencodeRedact } from "../adapters/opencode/herdr-jev.js";
import { installAdapter } from "../src/adapters/install.js";
import { redact as councilRedact } from "../src/council/text.js";
import { writeAutoConfigEnv } from "../src/discovery/harness-detector.js";
import { Health } from "../src/failover/health.js";
import { updateEscalations } from "../src/herdr/notify.js";
import { redactSecrets } from "../src/herdr/pane-text.js";
import { readRadarReceipts, receiptId, writeRadarReceipts } from "../src/herdr/radar-receipts.js";
import { resolveHerdrSocketPath } from "../src/herdr/socket.js";
import { nodePorts, routeLogPath } from "../src/improve/cli.js";
import { parseFailedAttempts } from "../src/improve/index.js";
import { ghosttyHost } from "../src/panes/host.js";
import { buildLine } from "../src/panes/manager.js";
import { runWorkerDetailed } from "../src/panes/worker-run.js";
import { isValidHealthPath, isValidServiceUnit, parseRegistry } from "../src/proxies/registry.js";
import { fileLock, fileStore } from "../src/proxies/monitor.js";
import { shadowEntry } from "../src/router/shadow.js";
import { renderSystemdService, installModelsSyncSchedule } from "../src/scheduler/models-sync.js";
import { installStatusLine } from "../src/statusline/install.js";
import { resolveTypeSafeApiKey } from "../src/triage/client.js";
import { assertSafeState, DEFAULT_JEV_MODEL } from "../src/triage/jev-client.js";
import { classifyModelWithJev } from "../src/triage/model-classifier.js";
import { classifyPaneText } from "../src/triage/pane-classifier.js";
import { resolveSocketPath as resolveOfficeSocketPath } from "../herdr-plugin/office/src/socket.mjs";
import { save as saveOfficeState } from "../herdr-plugin/office/src/state.mjs";
import { prependPath, POSIX_MODES } from "./helpers.js";

const mkTmp = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

const FAKE_SK = ["sk-", "liveHardeningSecret1234567890"].join("");
const FAKE_GHO = ["gh", "o_1234567890abcdef123456"].join("");
const FAKE_GHPAT = ["github_", "pat_11AAAAAA0123456789abcdef"].join("");
const FAKE_XOXP = ["xo", "xp-1234567890-abcdef12345"].join("");
const FAKE_AIZA = ["AI", "zaSyAbCdEfGhIjKlMnOpQrStUvWxYzAbCd"].join("");
const FAKE_HF = ["h", "f_AbCdEfGhIjKlMnOpQrStUvWx"].join("");
const FAKE_NPM = ["np", "m_AbCdEfGhIjKlMnOpQrStUvWx"].join("");
const FAKE_PYPI = ["py", "pi-AbCdEfGhIjKlMnOpQrStUvWx"].join("");
const FAKE_ASIA = ["ASI", "A1234567890ABCDEF"].join("");
const FAKE_JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NSJ9", "sigAbCd123"].join(".");
const FAKE_PEM_LF = [
  `-----BEGIN ${"RSA"} PRIVATE KEY-----`,
  "MIIEowIBAAKCAQEAnFakeKeyBodyLineOne1234",
  "MIIEowIBAAKCAQEAnFakeKeyBodyLineTwo5678",
  `-----END ${"RSA"} PRIVATE KEY-----`,
].join("\n");
const FAKE_PEM_CRLF_TRUNC = [
  `-----BEGIN ${"EC"} PRIVATE KEY-----`,
  "MHcCAQEEIFakeTruncatedCrlfBodyLineOne123",
  "MHcCAQEEIFakeTruncatedCrlfBodyLineTwo456",
].join("\r\n");

describe("H1: worker-run Codex result.txt and multi-line redaction", () => {
  test("redacts Codex -o result.txt on disk (0600) and in events.jsonl", async () => {
    const dir = mkTmp("sec-h1-");
    const binDir = join(dir, "bin");
    const stateDir = join(dir, "state");
    const promptFile = join(dir, "prompt.txt");
    writeFileSync(promptFile, "say hello");
    const codexStub = join(binDir, "codex");
    const script = [
      "#!/bin/sh",
      "out=''",
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--output-last-message" ]; then out="$2"; shift 2; continue; fi',
      "  shift",
      "done",
      "cat >/dev/null",
      `printf 'answer %s\\n%s\\n' '${FAKE_SK}' '${FAKE_PEM_LF}' > "$out"`,
      "chmod 644 \"$out\"",
      "echo 'done'",
    ].join("\n");
    try {
      await nodePorts.write(codexStub, `${script}\n`);
      chmodSync(codexStub, 0o755);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: prependPath(binDir, process.env.PATH ?? ""),
        HERDR_JEV_STATE_DIR: stateDir,
        HERDR_JEV_NO_TELEMETRY: "1",
      };
      const report = await runWorkerDetailed({
        runId: "sec-h1-run",
        cli: "codex",
        model: "gpt-5.4",
        promptFile,
        cwd: dir,
        env,
        echo: () => undefined,
      });
      expect(report.code).toBe(0);
      expect(report.result).toContain("[REDACTED]");
      expect(report.result).not.toContain("liveHardeningSecret");
      expect(report.result).not.toContain("FakeKeyBodyLineOne");

      const resultPath = join(stateDir, "runs", "sec-h1-run", "result.txt");
      const eventsPath = join(stateDir, "runs", "sec-h1-run", "events.jsonl");
      const diskResult = readFileSync(resultPath, "utf8");
      const diskEvents = readFileSync(eventsPath, "utf8");
      if (POSIX_MODES) expect(statSync(resultPath).mode & 0o777).toBe(0o600);
      expect(diskResult).not.toContain("liveHardeningSecret");
      expect(diskResult).not.toContain("FakeKeyBodyLineOne");
      expect(diskEvents).not.toContain("liveHardeningSecret");
      expect(diskEvents).not.toContain("FakeKeyBodyLineOne");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("H2: improve CLI file modes and external router contract", () => {
  test("nodePorts writes 0600 files inside 0700 dirs and routeLogPath uses EXTERNAL_ROUTE_LOG", async () => {
    const dir = mkTmp("sec-h2-");
    const savedExt = process.env.EXTERNAL_ROUTE_LOG;
    const savedHome = process.env.HOME;
    try {
      const target = join(dir, "nested", "proposal.json");
      await nodePorts.write(target, '{"ok":true}\n');
      if (POSIX_MODES) expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(target).mode & 0o777).toBe(0o600);

      delete process.env.EXTERNAL_ROUTE_LOG;
      process.env.HOME = dir;
      expect(routeLogPath()).toBe(join(dir, ".config", "herdr-jev", "external-route-log.jsonl"));

      process.env.EXTERNAL_ROUTE_LOG = join(dir, "custom.jsonl");
      expect(routeLogPath()).toBe(join(dir, "custom.jsonl"));
    } finally {
      if (savedExt === undefined) delete process.env.EXTERNAL_ROUTE_LOG;
      else process.env.EXTERNAL_ROUTE_LOG = savedExt;
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("H3 + L2: unified redaction, ANSI stripping, and OpenCode tail redaction", () => {
  test("pane-text redactSecrets covers PEM, provider tokens, JWTs, and ANSI-split secrets", () => {
    const ansiBearer = `\x1b[33mBea\x1b[0mrer \x1b[32m${FAKE_SK}\x1b[0m`;
    const ansiKv = `\x1b[31mAPI_KEY\x1b[0m=\x1b[32mtopsecretvalue99\x1b[0m`;
    for (const sample of [
      FAKE_PEM_LF,
      FAKE_PEM_CRLF_TRUNC,
      FAKE_GHO,
      FAKE_GHPAT,
      FAKE_XOXP,
      FAKE_AIZA,
      FAKE_HF,
      FAKE_NPM,
      FAKE_PYPI,
      FAKE_ASIA,
      FAKE_JWT,
      ansiBearer,
      ansiKv,
    ]) {
      const out = redactSecrets(sample);
      expect(out).toContain("[REDACTED]");
      expect(out).not.toContain("FakeKeyBody");
      expect(out).not.toContain("FakeTruncatedCrlf");
      expect(out).not.toContain("liveHardeningSecret");
      expect(out).not.toContain("topsecretvalue99");
      expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
      expect(out).not.toContain("AbCdEfGhIjKlMnOpQrStUvWx");
    }
  });

  test("jev-client assertSafeState catches ANSI-split secrets and npm/pypi tokens", () => {
    expect(() => assertSafeState({ text: `\x1b[31mAPI_KEY\x1b[0m=mySecretValue123` })).toThrow("Refusing to send unredacted secret material");
    expect(() => assertSafeState({ text: `tok \x1b[32m${FAKE_SK.slice(0, 5)}\x1b[0m${FAKE_SK.slice(5)}` })).toThrow("Refusing to send unredacted secret material");
    expect(() => assertSafeState({ text: FAKE_NPM })).toThrow("Refusing to send unredacted secret material");
    expect(() => assertSafeState({ text: FAKE_PYPI })).toThrow("Refusing to send unredacted secret material");
  });

  test("pane-classifier strips ANSI before redacting and sending to Jev", async () => {
    let seen = "";
    const fakeClient = {
      ask: async (state: { paneText: string }) => {
        seen = state.paneText;
        return { answers: {}, jevMs: 1, model: "test" };
      },
    } as never;
    await classifyPaneText(
      { paneText: `\x1b[31mTOKEN\x1b[0m=\x1b[32msuperSecretAnsi99\x1b[0m\n${FAKE_PEM_LF}`, agent: "codex", status: "working" },
      fakeClient,
    );
    expect(seen).toContain("[REDACTED]");
    expect(seen).not.toContain("superSecretAnsi99");
    expect(seen).not.toContain("FakeKeyBody");
    expect(seen).not.toContain("\x1b");
  });

  test("council redact covers AIza, hf_, npm_, pypi-, and truncated CRLF PEM", () => {
    for (const sample of [FAKE_AIZA, FAKE_HF, FAKE_NPM, FAKE_PYPI, FAKE_PEM_CRLF_TRUNC]) {
      const out = councilRedact(sample);
      expect(out).toContain("[REDACTED]");
      expect(out).not.toContain("AbCdEfGhIjKlMnOpQrStUvWx");
      expect(out).not.toContain("FakeTruncatedCrlf");
    }
  });

  test("opencode adapter redacts before tail-slicing so boundary secrets do not leak", async () => {
    const dir = mkTmp("sec-opencode-");
    const saved = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = dir;
    try {
      expect(opencodeRedact(FAKE_PEM_LF)).toContain("[REDACTED]");
      expect(opencodeRedact(FAKE_HF)).toContain("[REDACTED]");

      const hooks = await HerdrJevPlugin({ directory: dir });
      const padding = "ok line\n".repeat(40);
      // Place API_KEY= right across the -500 boundary so naive raw.slice(-500) would sever "API_KEY="
      const tailPad = "x".repeat(492);
      const boundarySecret = ["API_KEY", "=", "BoundarySecret", "9876543210"].join("");
      const output = `${padding}${boundarySecret} ${tailPad}`;
      await hooks["tool.execute.after"](
        { sessionID: "ses_tail", callID: "c1", tool: "bash", args: { command: "bun test" } },
        { output, metadata: { exit: 0 } },
      );
      await hooks.event({ event: { type: "session.deleted", properties: { sessionID: "ses_tail" } } });

      const eventsPath = join(dir, "runs", "opencode-ses_tail", "events.jsonl");
      const raw = readFileSync(eventsPath, "utf8");
      expect(raw).not.toContain("BoundarySecret9876543210");
    } finally {
      if (saved === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty-user URL creds and 100KB ReDoS safety across all Partition B redactors", () => {
    const emptyUser = ["redis://", ":", "emptyUserSecret42@db.local:6379"].join("");
    expect(redactSecrets(emptyUser)).toBe("redis://:[REDACTED]@db.local:6379");
    expect(opencodeRedact(emptyUser)).toBe("redis://:[REDACTED]@db.local:6379");
    expect(() => assertSafeState({ url: emptyUser })).toThrow("Refusing to send unredacted secret material");
    const d = { class: "search", worker: "codex", model: "m", effort: "low", tier: "luna", reason: "r" };
    expect(shadowEntry({ prompt: `connect ${emptyUser}` }, d, 1).summary).toContain("redis://:[REDACTED]@");
    const impObs = parseFailedAttempts(
      JSON.stringify({ ts: "1700000000", tool: "Bash", input: { command: `curl ${emptyUser}` }, error: `failed ${emptyUser}`, project: "acme", cwd: "/a" }),
    );
    expect(impObs[0]!.command).toBe("curl redis://:[REDACTED]@db.local:6379");
    expect(impObs[0]!.sample).toContain("redis://:[REDACTED]@db.local:6379");

    const big = "a".repeat(100_000);
    const bigUrl = `https://user:${big}`;
    const started = performance.now();
    for (const payload of [big, bigUrl]) {
      redactSecrets(payload);
      opencodeRedact(payload);
      assertSafeState({ text: payload });
      shadowEntry({ prompt: payload }, d, 1);
      parseFailedAttempts(JSON.stringify({ ts: "1700000000", tool: "Bash", input: { command: payload }, error: payload, project: "acme", cwd: "/a" }));
    }
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("H4: atomic owner-checked file locks", () => {
  test("Health.locked never renames a live lock file while contending", () => {
    const dir = mkTmp("sec-h4-health-");
    try {
      const lockPath = join(dir, "health.json.lock");
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: "owner-1", expires: Date.now() + 60_000 }));
      const inoBefore = statSync(lockPath).ino;
      const health = new Health({ env: { HERDR_JEV_HEALTH_DIR: dir }, lockWaitMs: 60 });
      expect(() => health.lock("codex/m", "quota", Date.now() + 1000)).toThrow("health lock timeout");
      expect(statSync(lockPath).ino).toBe(inoBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("proxies fileLock does not steal an empty fresh lock and checks ownership on release", () => {
    const dir = mkTmp("sec-h4-proxy-");
    try {
      const lp = join(dir, "proxies.lock");
      writeFileSync(lp, "", { mode: 0o600 });
      const lock = fileLock(lp, 60_000);
      expect(lock()).toBeNull();
      expect(existsSync(lp)).toBe(true);

      rmSync(lp);
      const release1 = lock();
      expect(release1).not.toBeNull();
      // Simulate another owner taking the path after stale eviction
      rmSync(lp);
      const release2 = lock();
      expect(release2).not.toBeNull();
      const ino2 = statSync(lp).ino;
      release1!();
      expect(existsSync(lp)).toBe(true);
      expect(statSync(lp).ino).toBe(ino2);
      release2!();
      expect(existsSync(lp)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("M1: buildLine shell interpolation validation", () => {
  test("rejects shell metacharacters in cli and invalid numeric fields, quotes valid cli", () => {
    const ctx = { env: {}, cmd: async () => ({ code: 0, stdout: "", stderr: "" }), bin: "/tmp/herdr-jev" };
    const base = {
      runId: "r1",
      name: "worker",
      cli: "codex" as const,
      model: "gpt-5.4",
      effort: null,
      cwd: "/tmp",
      promptFile: "/tmp/p.txt",
      host: "background" as const,
      paneId: null,
      tab: null,
      status: "queued" as const,
      session: null,
      createdAt: 1,
      lingerSec: 10,
      timeoutSec: 60,
      inactivitySec: 30,
      generation: 1,
    };
    const valid = buildLine(ctx, base, true);
    expect(valid).toContain("--cli 'codex'");
    expect(valid).not.toContain("HERDR_JEV_PARENT");
    const owned = buildLine(ctx, { ...base, session: "sess-1'; id #" }, false);
    expect(owned.startsWith("HERDR_JEV_PARENT='sess-1'\\''; id #' '/tmp/herdr-jev' worker-run ")).toBe(true);
    expect(valid).toContain("sleep 10;");

    expect(() => buildLine(ctx, { ...base, cli: "codex; id" as never }, true)).toThrow("invalid cli");
    expect(() => buildLine(ctx, { ...base, lingerSec: "0; id" as never }, true)).toThrow("invalid lingerSec");
    expect(() => buildLine(ctx, { ...base, timeoutSec: -5 }, false)).toThrow("invalid timeoutSec");
    expect(() => buildLine(ctx, { ...base, inactivitySec: Number.NaN }, false)).toThrow("invalid inactivitySec");
    expect(() => buildLine(ctx, { ...base, attemptsLeft: 1.5 }, false)).toThrow("invalid attemptsLeft");
  });
});

describe("M3 + M4 + M5 + M7: model-classifier, radar-receipts, file permissions, vault opt-in", () => {
  test("M3: classifyModelWithJev refuses secret-bearing input, pins model, and aborts on timeout", async () => {
    let calls = 0;
    let seenModel = "";
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      seenModel = JSON.parse(String(init?.body ?? "{}")).model;
      return new Response(JSON.stringify({ answers: { optimal_role: { choice: "reviewer", confidence: 0.9 } } }), { status: 200 });
    }) as typeof fetch;

    const blocked = await classifyModelWithJev("claude", `model-${FAKE_SK}`, "test-key", { fetch: mockFetch });
    expect(calls).toBe(0);
    expect(blocked.rationale).toContain("Deterministic heuristic");

    await classifyModelWithJev("claude", "claude-opus-4-7", "test-key", { fetch: mockFetch });
    expect(calls).toBe(1);
    expect(seenModel).toBe(DEFAULT_JEV_MODEL);

    let aborted = false;
    const slowFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          rej(new Error("aborted"));
        });
      })) as typeof fetch;

    const timedOut = await classifyModelWithJev("claude", "claude-opus-4-7", "test-key", { fetch: slowFetch, timeoutMs: 30 });
    expect(aborted).toBe(true);
    expect(timedOut.rationale).toContain("Deterministic heuristic");
  });

  test("M4: radar-receipts breaks same-ms ties by insertion order (rowid DESC)", () => {
    const dir = mkTmp("sec-m4-");
    try {
      const ts = 1_750_000_000_000;
      const firstId = receiptId(["same-ms", "first", "zzzz"]);
      const secondId = receiptId(["same-ms", "second", "aaaa"]);
      writeRadarReceipts([{ id: firstId, observedAt: ts, kind: "pr", label: "first", state: "failed", session: "s1" }], "s1", dir);
      writeRadarReceipts([{ id: secondId, observedAt: ts, kind: "pr", label: "second", state: "reconciling", session: "s1" }], "s1", dir);
      const rows = readRadarReceipts(["s1"], dir);
      expect(rows[0]!.id).toBe(secondId);
      expect(rows[0]!.state).toBe("reconciling");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M5: .env, proxy store, notify escalations, and office state write mode 0600", async () => {
    const dir = mkTmp("sec-m5-");
    try {
      const envPath = join(dir, ".env");
      writeAutoConfigEnv(envPath, {
        crossHarness: "true",
        splitSubagents: "true",
        splitDirection: "right",
        allowAliases: "true",
        rationale: "test",
      });
      if (POSIX_MODES) expect(statSync(envPath).mode & 0o777).toBe(0o600);

      const proxyFile = join(dir, "proxy", "state.json");
      fileStore(proxyFile).save({ p1: [1] });
      if (POSIX_MODES) expect(statSync(join(dir, "proxy")).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(proxyFile).mode & 0o777).toBe(0o600);

      const escFile = join(dir, "notify", "escalations.json");
      await updateEscalations(escFile, () => []);
      if (POSIX_MODES) expect(statSync(join(dir, "notify")).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(escFile).mode & 0o777).toBe(0o600);

      const officeFile = join(dir, "office", "punchclock.json");
      expect(saveOfficeState({ clocks: {} }, Date.now(), officeFile)).toBe(true);
      if (POSIX_MODES) expect(statSync(join(dir, "office")).mode & 0o777).toBe(0o700);
      if (POSIX_MODES) expect(statSync(officeFile).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M6: panes event --line - reads from stdin and redacts secrets", () => {
    const dir = mkTmp("sec-m6-");
    try {
      const bin = join(import.meta.dir, "..", "src", "panes", "cli.ts");
      const res = spawnSync(
        process.execPath,
        ["-e", `import { main } from ${JSON.stringify(bin)}; process.exit(await main(["panes", "event", "--run", "r-stdin", "--type", "out", "--line", "-"], process.env));`],
        {
          input: `running with ${FAKE_SK} and ${FAKE_HF}\n`,
          encoding: "utf8",
          env: { ...process.env, HERDR_JEV_STATE_DIR: dir },
        },
      );
      expect(res.status).toBe(0);
      const events = readFileSync(join(dir, "runs", "r-stdin", "events.jsonl"), "utf8");
      expect(events).toContain("[REDACTED]");
      expect(events).not.toContain("liveHardeningSecret");
      expect(events).not.toContain("AbCdEfGhIjKlMnOpQrStUvWx");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M7: resolveTypeSafeApiKey only calls vault when TYPESAFE_VAULT_ENTRY is set", () => {
    const dir = mkTmp("sec-m7-");
    const marker = join(dir, "called");
    const savedPath = process.env.PATH;
    const savedKey = process.env.TYPESAFE_API_KEY;
    const savedVault = process.env.TYPESAFE_VAULT_ENTRY;
    writeFileSync(join(dir, "vault"), `#!/bin/sh\necho "$*" > '${marker}'\necho 'key-from-vault'\n`);
    chmodSync(join(dir, "vault"), 0o755);
    process.env.PATH = prependPath(dir, savedPath);
    delete process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_VAULT_ENTRY;
    try {
      expect(resolveTypeSafeApiKey()).toBeNull();
      expect(existsSync(marker)).toBe(false);

      process.env.TYPESAFE_VAULT_ENTRY = "custom/typesafe";
      expect(resolveTypeSafeApiKey()).toBe("key-from-vault");
      expect(readFileSync(marker, "utf8").trim()).toBe("get custom/typesafe");
    } finally {
      process.env.PATH = savedPath;
      if (savedKey === undefined) delete process.env.TYPESAFE_API_KEY;
      else process.env.TYPESAFE_API_KEY = savedKey;
      if (savedVault === undefined) delete process.env.TYPESAFE_VAULT_ENTRY;
      else process.env.TYPESAFE_VAULT_ENTRY = savedVault;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M8: ghosttyHost escapes AppleScript control chars/newlines and clamps direction", async () => {
    const scripts: string[] = [];
    const host = ghosttyHost(async (argv) => {
      scripts.push(argv[2] ?? "");
      return { ok: true, stdout: "term-1\n", stderr: "" };
    });
    await host.split("echo ok", "/tmp", "t", {
      anchor: 'id"\ndo shell script "evil"',
      direction: 'right; do shell script "evil"' as "right",
    });
    await host.send('id"\r\nquit', "hello\nworld\x00\x07");
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toContain("direction right\n");
    expect(scripts[0]).not.toContain('"\ndo shell script');
    expect(scripts[0]).toContain('id\\"\\ndo shell script \\"evil\\"');
    expect(scripts[1]).toContain('id\\"\\r\\nquit');
    expect(scripts[1]).toContain('input text "hello\\nworld\\n" to t');
  });

  test("M9: proxy registry rejects systemctl flag injection and unsafe health paths", () => {
    expect(isValidServiceUnit("alpha.service")).toBe(true);
    expect(isValidServiceUnit("-evil.service")).toBe(false);
    expect(isValidServiceUnit("--root=x.service")).toBe(false);
    expect(isValidServiceUnit("../evil.service")).toBe(false);
    expect(isValidHealthPath("/health")).toBe(true);
    expect(isValidHealthPath("//evil.example/x")).toBe(false);
    expect(isValidHealthPath("/../admin")).toBe(false);
    expect(isValidHealthPath("/health\r\nX-Injected: 1")).toBe(false);
    expect(() =>
      parseRegistry("proxies:\n  - id: bad\n    port: 9000\n    unit: --root=x.service\n"),
    ).toThrow("invalid unit name");
    expect(() =>
      parseRegistry("proxies:\n  - id: bad\n    port: 9000\n    health: //evil.example/health\n"),
    ).toThrow("invalid health path");
  });

  test("M10: socket path resolution blocks HERDR_SESSION path traversal", () => {
    expect(resolveHerdrSocketPath({ HOME: "/tmp/fake-home", HERDR_SESSION: "dev-1" })).toBe(
      "/tmp/fake-home/.config/herdr/sessions/dev-1/herdr.sock",
    );
    expect(resolveHerdrSocketPath({ HOME: "/tmp/fake-home", HERDR_SESSION: "../../../tmp/evil" })).toBeNull();
    expect(resolveHerdrSocketPath({ HOME: "/tmp/fake-home", HERDR_SESSION: "a/b" })).toBeNull();
    expect(resolveHerdrSocketPath({ HOME: "/tmp/fake-home", HERDR_SESSION: ".." })).toBeNull();

    const savedSock = process.env.HERDR_SOCKET_PATH;
    const savedSess = process.env.HERDR_SESSION;
    delete process.env.HERDR_SOCKET_PATH;
    process.env.HERDR_SESSION = "../escape";
    try {
      expect(() => resolveOfficeSocketPath()).toThrow("Invalid HERDR_SESSION");
    } finally {
      if (savedSock === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = savedSock;
      if (savedSess === undefined) delete process.env.HERDR_SESSION;
      else process.env.HERDR_SESSION = savedSess;
    }
  });

  test("M11: installAdapter and installStatusLine enforce 0700 dirs and 0600 files/backups", () => {
    const dir = mkTmp("sec-m11-");
    try {
      const destDir = join(dir, "opencode", "plugins");
      const destPath = join(destDir, "herdr-jev.js");
      const backupPath = `${destPath}.bak`;
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      writeFileSync(destPath, "// old\n", { mode: 0o644 });

      const adapterRes = installAdapter("opencode", { destPath, backupPath });
      expect(adapterRes.applied).toBe(true);
      expect(adapterRes.backedUp).toBe(true);
      if (POSIX_MODES) expect(statSync(destPath).mode & 0o777).toBe(0o600);
      if (POSIX_MODES) expect(statSync(backupPath).mode & 0o777).toBe(0o600);

      const settingsDir = join(dir, "claude");
      const settingsPath = join(settingsDir, "settings.json");
      const settingsBak = `${settingsPath}.jev-bak`;
      mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
      writeFileSync(settingsPath, '{"theme":"dark"}\n', { mode: 0o644 });

      const statusRes = installStatusLine({ target: "claude", settingsPath, backupPath: settingsBak });
      expect(statusRes.applied).toBe(true);
      if (POSIX_MODES) expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
      if (POSIX_MODES) expect(statSync(settingsBak).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M12: systemd scheduler escapes percent specifiers and rejects leading-dash binaries", () => {
    const unit = renderSystemdService("/opt/100%safe/herdr-jev");
    expect(unit).toContain('ExecStart="/opt/100%%safe/herdr-jev" models sync --quiet');
    expect(() =>
      installModelsSyncSchedule(
        { backend: "systemd", binaryPath: "-/usr/local/bin/herdr-jev" },
        {
          platform: "linux",
          home: "/tmp/unused",
          env: {},
          exists: () => false,
          read: () => undefined,
          write: () => {},
          remove: () => {},
          mkdir: () => {},
          run: () => ({ ok: true, stdout: "", stderr: "" }),
          which: () => null,
        },
      ),
    ).toThrow("Invalid herdr-jev binary path");
  });

  test("M13: OpenCode adapter refuses symlinked events.jsonl target", async () => {
    const dir = mkTmp("sec-m13-");
    const savedState = process.env.HERDR_JEV_STATE_DIR;
    process.env.HERDR_JEV_STATE_DIR = dir;
    try {
      const victim = join(dir, "victim.txt");
      writeFileSync(victim, "untouched\n", { mode: 0o600 });
      const runDir = join(dir, "runs", "opencode-symtest");
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
      symlinkSync(victim, join(runDir, "events.jsonl"));

      const plugin = await HerdrJevPlugin({ directory: dir });
      await plugin.event({ event: { type: "session.created", properties: { info: { id: "symtest" } } } });
      expect(readFileSync(victim, "utf8")).toBe("untouched\n");
    } finally {
      if (savedState === undefined) delete process.env.HERDR_JEV_STATE_DIR;
      else process.env.HERDR_JEV_STATE_DIR = savedState;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
