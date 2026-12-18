import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";

test("office smoke runs once with demo data and exits cleanly", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const result = spawnSync("node", [officeScript, "--once", "--demo"], {
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  expect(result.stdout.trim().length).toBeGreaterThan(0);
  expect(result.stdout).toContain("JEV OFFICE");
});

test("three consecutive --once --demo frames at different fake clock values differ", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const t0 = 1700000000000;
  const frames = [0, 320, 640].map((dt) => {
    const result = spawnSync("node", [officeScript, "--once", "--demo", `--clock=${t0 + dt}`], {
      encoding: "utf8",
      env: { ...process.env, COLUMNS: "136", LINES: "52", HERDR_OFFICE_CLOCK: String(t0 + dt) },
    });
    expect(result.status).toBe(0);
    return result.stdout;
  });

  expect(frames[0]).not.toBe(frames[1]);
  expect(frames[1]).not.toBe(frames[2]);
  expect(frames[0]).not.toBe(frames[2]);
});

test("demo frame contains swarm badge for primaries with subagents", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const result = spawnSync("node", [officeScript, "--once", "--demo"], {
    encoding: "utf8",
    env: { ...process.env, COLUMNS: "136", LINES: "52" },
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("3s 1!");
  expect(result.stdout).toContain("2s");
});

test("frame with swarm panel open contains subagent rows with slot numbers", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const result = spawnSync("node", [officeScript, "--once", "--demo", "--panel", "w1:p1"], {
    encoding: "utf8",
    env: { ...process.env, COLUMNS: "136", LINES: "52" },
  });
  expect(result.status).toBe(0);
  const plain = result.stdout.replace(/\x1b\[[0-9;]*m/g, "");
  expect(plain).toContain("SWARM");
  expect(plain).toContain("Ada (3 subagents)");
  expect(plain).toMatch(/1\s+!\s*blocked\s+worker-1-sub1/);
  expect(plain).toMatch(/2\s+\*\s*working\s+worker-1-sub2/);
  expect(plain).toMatch(/3\s+-\s*idle\s+worker-1-sub3/);
  expect(plain).toContain("worker-1-sub1");
  expect(plain).toContain("claude/sonnet-5");
  expect(plain).toContain("1-9 focus subagent");
});

test("classification helper separates primaries and subagents", async () => {
  const { classifyPanes, aggregateSwarmBadge } = await import("../herdr-plugin/office/src/swarm.mjs");
  const panes = [
    { pane_id: "w1:p1", title: "primary 1" },
    { pane_id: "w1:p2", title: "primary 2" },
    { pane_id: "sub-1", title: "subagent 1" },
    { pane_id: "sub-2", title: "subagent 2" },
  ];
  const trackingData = [
    { callerPaneId: "w1:p1", workerPaneId: "sub-1" },
    { callerPaneId: "w1:p1", workerPaneId: "sub-2" },
  ];
  const { primaries, subagents } = classifyPanes(panes, trackingData);
  expect(primaries.map((p: any) => p.pane_id)).toEqual(["w1:p1", "w1:p2"]);
  expect(subagents.map((s: any) => s.pane_id)).toEqual(["sub-1", "sub-2"]);

  const badgeBlocked = aggregateSwarmBadge([
    { slot: 1, state: "blocked" },
    { slot: 2, state: "working" },
  ]);
  expect(badgeBlocked?.text).toBe("2s 1!");
  expect(badgeBlocked?.state).toBe("blocked");

  const badgeWorking = aggregateSwarmBadge([
    { slot: 1, state: "working" },
    { slot: 2, state: "working" },
  ]);
  expect(badgeWorking?.text).toBe("2s");
  expect(badgeWorking?.state).toBe("working");

  const badgeIdle = aggregateSwarmBadge([
    { slot: 1, state: "idle" },
    { slot: 2, state: "done" },
  ]);
  expect(badgeIdle?.text).toBe("2s");

  const badgeEmpty = aggregateSwarmBadge([]);
  expect(badgeEmpty).toBeNull();
});

async function waitFor(get: () => string, text: string, deadline: number, getExited: () => { code: number | null; signal: NodeJS.Signals | null } | null, getStderr: () => string) {
  while (true) {
    const exited = getExited();
    if (exited) {
      throw new Error(`office exited (code=${exited.code} signal=${exited.signal}) while waiting for ${JSON.stringify(text)}; last stdout: ${get().slice(-300)}; last stderr: ${getStderr().slice(-300)}`);
    }
    if (get().includes(text)) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${JSON.stringify(text)}; last stdout: ${get().slice(-300)}; last stderr: ${getStderr().slice(-300)}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("F-01: demo compose never spawns child process", async () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const tmpDir = mkdtempSync(join(tmpdir(), "herdr-jev-f01-"));
  const marker = join(tmpDir, "marker");
  const mockBin = join(tmpDir, "mock-bin");
  writeFileSync(mockBin, `#!/bin/sh\nprintf 'SPAWNED' > "${marker}"\n`);
  chmodSync(mockBin, 0o755);

  const proc = spawn("node", [officeScript, "--demo"], {
    env: { ...process.env, HERDR_JEV_BIN: mockBin, COLUMNS: "120", LINES: "40" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let output = "";
  let stderr = "";
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let markerCreated = false;
  try {
    proc.stdout?.on("data", (d) => { output += d.toString("utf8"); });
    proc.stderr?.on("data", (d) => { stderr += d.toString("utf8"); });
    proc.once("exit", (code, signal) => { exitInfo = { code, signal }; });
    const deadline = Date.now() + 20000;
    await waitFor(() => output, "JEV OFFICE", deadline, () => exitInfo, () => stderr);
    proc.stdin?.write("s");
    await waitFor(() => output, "type your answer", deadline, () => exitInfo, () => stderr);
    proc.stdin?.write("reply in demo mode\r");
    await waitFor(() => output, "demo mode: would send", deadline, () => exitInfo, () => stderr);
    proc.stdin?.write("q");
    await Promise.race([
      exitInfo ? Promise.resolve() : new Promise<void>((r) => proc.once("exit", () => r())),
      new Promise<void>((r) => setTimeout(r, 5000)),
    ]);
  } finally {
    proc.kill("SIGTERM");
    const graceDeadline = Date.now() + 1000;
    while (!existsSync(marker) && Date.now() < graceDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    markerCreated = existsSync(marker);
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  expect(markerCreated).toBe(false);
  expect(output).toContain("demo mode: would send");
  expect(exitInfo?.code).toBe(0);
}, 35000);

test("F-03: argv contains '--' before the prompt for subagent and peer-message", () => {
  const officeContent = readFileSync(resolve(import.meta.dir, "../herdr-plugin/office/office.mjs"), "utf8");
  expect(officeContent).toContain("args.push('--', text)");
  expect(officeContent).toContain("['peer-message', '--', handle, text]");

  const peerProgram = new Command();
  let receivedAgent = "";
  let receivedText = "";
  peerProgram.command("peer-message [agent] [text]").action((agent: string, text: string) => {
    receivedAgent = agent;
    receivedText = text;
  });
  peerProgram.parse(["node", "cli", "peer-message", "--", "worker-1", "--fix-issue"]);
  expect(receivedAgent).toBe("worker-1");
  expect(receivedText).toBe("--fix-issue");

  const subProgram = new Command();
  let receivedPrompt = "";
  subProgram.command("subagent <prompt>").option("-r, --role <role>").action((prompt: string) => {
    receivedPrompt = prompt;
  });
  subProgram.parse(["node", "cli", "subagent", "--role", "implementer", "--", "--fix-issue"]);
  expect(receivedPrompt).toBe("--fix-issue");
});

test("F-04: parseQuotaPercent rejects '7d 14h' and parses valid percent strings", async () => {
  const { parseQuotaPercent } = await import("../herdr-plugin/office/src/render.mjs");
  expect(parseQuotaPercent("7d 14h")).toBeNull();
  expect(parseQuotaPercent("50%")).toBe(50);
  expect(parseQuotaPercent("0%")).toBe(0);
  expect(parseQuotaPercent("100%")).toBe(100);
  expect(parseQuotaPercent("75")).toBe(75);
  expect(parseQuotaPercent("150")).toBeNull();
  expect(parseQuotaPercent("150%")).toBeNull();
  expect(parseQuotaPercent("-5%")).toBeNull();
  expect(parseQuotaPercent(null)).toBeNull();
  expect(parseQuotaPercent(undefined)).toBeNull();
  expect(parseQuotaPercent(80)).toBe(80);
});

// Windows has no SIGTERM handler to run: a kill there ends the child at once, so "KILLED" is never written.
test.skipIf(process.platform === "win32")("F-08: stalled child in pollJevOverview is killed by timeout and jevPolling is reset", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const mockScript = resolve(import.meta.dir, `../.test-stalled-${Date.now()}.mjs`);
  const killLog = resolve(import.meta.dir, `../.test-kill-log-${Date.now()}.tmp`);

  writeFileSync(
    mockScript,
    `#!/usr/bin/env node\nimport fs from "fs";\nconst killLog = process.env.KILL_LOG;\nfs.writeFileSync(killLog, "STARTED\\n");\nprocess.on("SIGTERM", () => {\n  fs.writeFileSync(killLog, "KILLED\\n");\n  process.exit(0);\n});\nsetInterval(() => {}, 1000);\n`,
  );
  chmodSync(mockScript, 0o755);

  try {
    const res = spawnSync("node", [officeScript], {
      env: {
        ...process.env,
        HERDR_OFFICE_TEST_POLL: "1",
        HERDR_JEV_TIMEOUT_MS: "300",
        HERDR_JEV_BIN: mockScript,
        KILL_LOG: killLog,
      },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    expect(res.stdout).toContain('"polled":true');
    const logged = readFileSync(killLog, "utf8").trim();
    expect(logged).toBe("KILLED");
  } finally {
    try { unlinkSync(mockScript); } catch {}
    try { unlinkSync(killLog); } catch {}
  }
});

test.skipIf(process.platform === "win32")("F-10: a valid overview is kept when agents times out", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "herdr-jev-agents-timeout-"));
  const mockBin = join(tempDir, "mock-jev.sh");
  writeFileSync(
    mockBin,
    `#!/bin/sh\nif [ "$1" = "overview" ]; then\n  printf '%s' '[{"pane":"w1:p1","model":"claude","state":"working"}]'\n  exit 0\nfi\nexec sleep 60\n`,
  );
  chmodSync(mockBin, 0o755);

  const probePath = join(tempDir, "probe.mjs");
  writeFileSync(probePath, `const office = await import(process.env.OFFICE_URL);\nconst cache = await office._testHooks.pollJevOverview(true);\nprocess.stdout.write(JSON.stringify({ model: cache.get("w1:p1")?.model ?? null, polling: office._testHooks.jevPolling }));\nprocess.exit(0);\n`);
  const officePath = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");

  try {
    const result = spawnSync("node", [probePath], { encoding: "utf8", timeout: 20000, env: { ...process.env, HERDR_JEV_BIN: mockBin, HERDR_JEV_TIMEOUT_MS: "2000", HERDR_OFFICE_TEST_UNIT: "1", OFFICE_URL: pathToFileURL(officePath).href } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().startsWith("{"), result.stderr).toBe(true);
    const parsed = JSON.parse(result.stdout) as { model: string | null; polling: boolean };
    expect(parsed.model, result.stderr).toBe("claude");
    expect(parsed.polling, result.stderr).toBe(false);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("F-09: JEV poll timer survives a failing overview and retries", async () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const rosterFixture = resolve(import.meta.dir, "fixtures/office/empty.json");
  const tempDir = mkdtempSync(join(tmpdir(), "herdr-jev-jev-poll-"));
  const mockBin = join(tempDir, `failing-jev-${Date.now()}.mjs`);
  const attemptLog = join(tempDir, `attempts-${Date.now()}.tmp`);

  writeFileSync(
    mockBin,
    `#!/usr/bin/env node\nimport fs from "fs";\nfs.appendFileSync(process.env.ATTEMPT_LOG, "attempt\\n");\nprocess.exit(1);\n`,
  );
  chmodSync(mockBin, 0o755);

  const proc = spawn("node", [officeScript, "--roster", rosterFixture], {
    env: {
      ...process.env,
      HERDR_JEV_BIN: mockBin,
      HERDR_JEV_TIMEOUT_MS: "500",
      HERDR_JEV_POLL_MS: "250",
      ATTEMPT_LOG: attemptLog,
      COLUMNS: "120",
      LINES: "40",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let exited = false;
  proc.on("exit", () => { exited = true; });
  const attempts = () => (existsSync(attemptLog) ? (readFileSync(attemptLog, "utf8").match(/attempt/g) || []).length : 0);

  try {
    const deadline = Date.now() + 15000;
    while (!exited && attempts() < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(exited).toBe(false);
    expect(attempts()).toBeGreaterThanOrEqual(2);
  } finally {
    proc.kill("SIGKILL");
    rmSync(tempDir, { recursive: true, force: true });
  }
}, 20000);

function runOfficeProbe(source: string, mock: string | null, env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const tempDir = mkdtempSync(join(tmpdir(), "herdr-jev-office-probe-"));
  try {
    const probePath = join(tempDir, "probe.mjs");
    writeFileSync(probePath, source);
    const officeUrl = pathToFileURL(resolve(import.meta.dir, "../herdr-plugin/office/office.mjs")).href;
    const mockEnv: Record<string, string> = {};
    if (mock !== null) {
      const mockBin = join(tempDir, "mock-jev.sh");
      writeFileSync(mockBin, mock);
      chmodSync(mockBin, 0o755);
      mockEnv.HERDR_JEV_BIN = mockBin;
      mockEnv.ATTEMPT_LOG = join(tempDir, "attempts.log");
    }
    const { HERDR_JEV_POLL_MS: _poll, HERDR_JEV_TIMEOUT_MS: _timeout, ...inherited } = process.env;
    const result = spawnSync("node", [probePath], { encoding: "utf8", timeout: 20000, env: { ...inherited, HERDR_OFFICE_TEST_UNIT: "1", OFFICE_URL: officeUrl, ...mockEnv, ...env } });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === "win32")("F-09: a poll tick that lands just before the throttle still polls", () => {
  const probe = `import fs from "node:fs";
const hooks = (await import(process.env.OFFICE_URL))._testHooks;
process.stdout.write = () => true;
const realNow = Date.now;
let fake = 1700000000000;
Date.now = () => fake;
await hooks.jevTick();
fake += hooks.jevPollMs - 1;
await hooks.jevTick();
Date.now = realNow;
const attempts = fs.readFileSync(process.env.ATTEMPT_LOG, "utf8").split("\\n").filter(Boolean).length;
fs.writeSync(1, JSON.stringify({ attempts }));
process.exit(0);
`;
  const mock = `#!/bin/sh\necho attempt >> "$ATTEMPT_LOG"\nexit 1\n`;
  const result = runOfficeProbe(probe, mock, { HERDR_JEV_TIMEOUT_MS: "5000" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).attempts, result.stderr).toBe(2);
});

test.skipIf(process.platform === "win32")("poll interval and timeout env values are bounded", () => {
  const probe = `import fs from "node:fs";
const hooks = (await import(process.env.OFFICE_URL))._testHooks;
const cases = [undefined, "", "abc", "NaN", "0", "-5", "Infinity", "-Infinity", "1", "249", "250", "1500", "1500.9", "2147483647", "99999999999"];
fs.writeSync(1, JSON.stringify({ parsed: cases.map((raw) => hooks.intervalMs(raw, 3000)), pollMs: hooks.jevPollMs }));
process.exit(0);
`;
  const run = (value: string | undefined) => {
    const result = runOfficeProbe(probe, null, value === undefined ? {} : { HERDR_JEV_POLL_MS: value });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as { parsed: number[]; pollMs: number };
  };
  expect(run(undefined).parsed).toEqual([3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 250, 250, 250, 1500, 1500, 2147483647, 2147483647]);
  expect(run(undefined).pollMs).toBe(3000);
  for (const [raw, expected] of [["-5", 3000], ["0", 3000], ["Infinity", 3000], ["abc", 3000], ["1", 250], ["1500", 1500], ["99999999999", 2147483647]] as const) {
    expect(run(raw).pollMs, raw).toBe(expected);
  }
});

test.skipIf(process.platform === "win32")("a negative HERDR_JEV_TIMEOUT_MS does not time the overview out immediately", () => {
  const probe = `import fs from "node:fs";
const hooks = (await import(process.env.OFFICE_URL))._testHooks;
const outcome = await hooks.pollJevOverview(true).then((cache) => ({ model: cache.get("w1:p1")?.model ?? null }), (error) => ({ error: error.message }));
fs.writeSync(1, JSON.stringify(outcome));
process.exit(0);
`;
  const mock = `#!/bin/sh\nif [ "$1" = "overview" ]; then\n  sleep 1\n  printf '%s' '[{"pane":"w1:p1","model":"claude","state":"working"}]'\n  exit 0\nfi\nprintf '[]'\nexit 0\n`;
  const result = runOfficeProbe(probe, mock, { HERDR_JEV_TIMEOUT_MS: "-1" });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ model: "claude" });
});

test("narrow-width shows hint and wide does not", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const narrow = spawnSync("node", [officeScript, "--once", "--demo"], {
    encoding: "utf8",
    env: { ...process.env, COLUMNS: "66", LINES: "24" },
  });
  expect(narrow.status).toBe(0);
  expect(narrow.stdout).toContain("widen the pane or press z");

  const wide = spawnSync("node", [officeScript, "--once", "--demo"], {
    encoding: "utf8",
    env: { ...process.env, COLUMNS: "136", LINES: "52" },
  });
  expect(wide.status).toBe(0);
  expect(wide.stdout).not.toContain("widen the pane or press z");
});

test("workspace scope fallback when tab has fewer than 2 primary agents", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const single = spawnSync("node", [officeScript, "--once", "--demo"], {
    encoding: "utf8",
    env: {
      ...process.env,
      COLUMNS: "136",
      LINES: "52",
      HERDR_TAB_ID: "w2:t4",
      HERDR_WORKSPACE_ID: "",
      HERDR_PANE_ID: "",
      HERDR_PLUGIN_CONTEXT_JSON: "",
      HERDR_JEV_SOURCE_PANE_ID: "",
    },
  });
  expect(single.status).toBe(0);
  expect(single.stdout).toContain(" workspace ");

  const multi = spawnSync("node", [officeScript, "--once", "--demo"], {
    encoding: "utf8",
    env: {
      ...process.env,
      COLUMNS: "136",
      LINES: "52",
      HERDR_TAB_ID: "w1:t1",
      HERDR_WORKSPACE_ID: "",
      HERDR_PANE_ID: "",
      HERDR_PLUGIN_CONTEXT_JSON: "",
      HERDR_JEV_SOURCE_PANE_ID: "",
    },
  });
  expect(multi.status).toBe(0);
  expect(multi.stdout).toContain(" tab ");
});

test("model trimming removes leading zero-width spaces and whitespace in roster", async () => {
  const { cleanModel, Roster } = await import("../herdr-plugin/office/src/roster.mjs");
  expect(cleanModel("  \u200Bgpt-6.1-sol")).toBe("gpt-6.1-sol");
  expect(cleanModel("\u200B\uFEFF  claude-3-7-sonnet  ")).toBe("claude-3-7-sonnet");
  expect(cleanModel("   ")).toBeNull();

  const roster = new Roster();
  roster.setHead("p1", { used: 42, model: "  \u200Bgpt-6.1-sol" });
  expect(roster.head("p1")?.model).toBe("gpt-6.1-sol");
});

test("a reused pane id starts without the closed pane's ask, command or event", async () => {
  const { EVENT_MS, Roster } = await import("../herdr-plugin/office/src/roster.mjs");
  let now = 1000;
  const roster = new Roster(() => now);
  roster.update([
    { pane_id: "w1:p1", agent_status: "blocked" },
    { pane_id: "w1:p2", agent_status: "working" },
  ]);
  roster.setAsk("w1:p1", "delete the branch?", ["y", "n"]);
  roster.setCommand("w1:p1", "npm test");
  roster.setEvent("w1:p1", "tests passed", "good");
  roster.setCommand("w1:p2", "npm test");
  roster.setEvent("w1:p2", "tests passed", "good");
  roster.update([]);
  now += EVENT_MS - 1;
  roster.update([
    { pane_id: "w1:p1", agent_status: "blocked" },
    { pane_id: "w1:p2", agent_status: "working" },
  ]);
  const p1 = roster.find("w1:p1");
  const p2 = roster.find("w1:p2");
  expect(p1.ask).toBe("");
  expect(p1.choice).toBeNull();
  expect(p1.event).toBeNull();
  expect(p2.command).toBeNull();
  expect(p2.event).toBeNull();
});

test("no sparkle on initial roster at launch", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const result = spawnSync("node", [officeScript, "--once", "--demo"], {
    encoding: "utf8",
    env: {
      ...process.env,
      COLUMNS: "136",
      LINES: "52",
      HERDR_TAB_ID: "",
      HERDR_WORKSPACE_ID: "",
      HERDR_PANE_ID: "",
    },
  });
  expect(result.status).toBe(0);
  expect(result.stdout).not.toMatch(/[✦✧]/);
});


test("width guarantee holds at 100, 120, and 140 columns with panel open", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  for (const cols of ["100", "120", "140"]) {
    const result = spawnSync("node", [officeScript, "--once", "--demo", "--panel", "w1:p1"], {
      encoding: "utf8",
      env: {
        ...process.env,
        COLUMNS: cols,
        LINES: "45",
      },
    });
    expect(result.status).toBe(0);
    const lines = result.stdout.split("\n").filter(line => line.length > 0);
    for (const line of lines) {
      const stripped = line.replace(/\x1b\[[0-9;]*m/g, "");
      const len = Array.from(stripped).length;
      if (len !== 0) {
         expect(len).toBe(parseInt(cols, 10));
      }
    }
  }
});

test("desk card alignment check: name plate, state line, and task line share identical anchors", () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  for (const cols of ["120", "140"]) {
    const result = spawnSync("node", [officeScript, "--once", "--demo"], {
      encoding: "utf8",
      env: { ...process.env, COLUMNS: cols, LINES: "45" },
    });
    expect(result.status).toBe(0);
    const plain = result.stdout.replace(/\x1b\[[0-9;]*m/g, "");
    const lines = plain.split("\n").filter(l => l.length > 0);
    
    const cards = [];
    for (let r = 0; r < lines.length; r++) {
      const line = lines[r];
      let offset = 0;
      while (true) {
        const idx = line.indexOf("╭───────────────────────────────╮", offset);
        if (idx === -1) break;
        const cardLines = [];
        for (let i = 0; i < 13; i++) {
          if (r + i < lines.length) {
            cardLines.push(Array.from(lines[r + i]).slice(idx, idx + 33).join(""));
          }
        }
        if (cardLines.length === 13) {
          cards.push(cardLines);
        }
        offset = idx + 1;
      }
    }
    
    expect(cards.length).toBeGreaterThan(0);
    
    for (const card of cards) {
      const namePlate = card[1];
      const stateLine = card[10];
      const taskLine = card[11];
      
      expect(namePlate).toMatch(/^│  ▌ /);
      expect(stateLine).toMatch(/^│  ▌ /);
      expect(taskLine).toMatch(/^│  ▌ /);
    }
  }
});

test("disconnected action keys are refused with footer note", async () => {
  const officeScript = resolve(import.meta.dir, "../herdr-plugin/office/office.mjs");
  const proc = spawn("node", [officeScript, "--demo", "--state", "disconnected"], {
    env: { ...process.env, COLUMNS: "120", LINES: "40" },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let output = "";
  proc.stdout?.on("data", (d) => { output += d.toString("utf8"); });

  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 30_000;
    while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  };
  await until(() => output.length > 0);
  proc.stdin?.write("y");
  await until(() => output.includes("cannot do that while disconnected"));
  proc.kill("SIGTERM");

  expect(output).toContain("cannot do that while disconnected");
});
