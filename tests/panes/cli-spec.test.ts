import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestStateDir } from "../helpers";
import * as cliSpec from "../../src/panes/cli-spec";
import { readEvents, runDir, summarize } from "../../src/panes/events";
import { processCmd } from "../../src/panes/host";
import * as manager from "../../src/panes/manager";
import { main } from "../../src/panes/cli";
import * as workerRun from "../../src/panes/worker-run";
import { makeFakes, mkTmp, waitFor } from "./fakes";

const fakes = makeFakes();
const base = createTestStateDir();
const state = { stateDir: base.stateDir };
const work = mkTmp("spec");
const bin = mkTmp("spec-bin");
const script = join(bin, "meu-cli.sh");
writeFileSync(script, `#!/bin/sh
printf 'meu-cli %s\\n' "$*" >> "$FAKE_LOG"
if [ ! -t 0 ]; then in=$(cat); printf 'STDIN:%s\\n' "$in" >> "$FAKE_LOG"; fi
printf 'ENV:%s|%s\\n' "$MEU_VAR" "$HERDR_JEV_DEPTH" >> "$FAKE_LOG"
echo "answer from meu-cli"
exit "\${FAKE_EXIT:-0}"
`);
chmodSync(script, 0o755);
const promptFile = join(work, "prompt.txt");
writeFileSync(promptFile, "spec task");
const env = (extra: Record<string, string> = {}) => fakes.env({ HERDR_JEV_STATE_DIR: state.stateDir, HERDR_JEV_BIN: "/opt/fake/herdr-jev", ...extra });
const log = () => readFileSync(fakes.log, "utf8").split("\n").filter(Boolean);
const ctxFor = (e: NodeJS.ProcessEnv): manager.Ctx => ({ env: e, cmd: (argv, o) => processCmd(argv, o) });
let counter = 0;
const id = () => `jevtest-spec${++counter}`;
const baseSpec = (extra: Record<string, unknown> = {}) => ({ id: "meu-cli", command: script, args: ["--model", "{model}", "--yes"], prompt: { mode: "stdin" }, ...extra });

beforeEach(() => {
  writeFileSync(fakes.log, "");
  state.stateDir = mkTmp("spec-state");
  process.env.HERDR_JEV_STATE_DIR = state.stateDir;
  process.env.PATH = fakes.env().PATH!;
  process.env.FAKE_LOG = fakes.log;
  process.env.FAKE_DIR = fakes.dir;
});
afterAll(() => base.cleanup());

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const original = process.stdout.write.bind(process.stdout);
  let stdout = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await run(), stdout };
  } finally {
    process.stdout.write = original;
  }
}

const rejection = (value: unknown): string => {
  try {
    cliSpec.parseCliSpec(value);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
};

test("a valid spec is accepted and normalised to the documented shape", () => {
  const parsed = cliSpec.parseCliSpec({ ...baseSpec({ extra: "dropped", env: { MEU_VAR: "x" }, resume: { args: ["--continue"] } }) });
  expect(parsed).toEqual({ id: "meu-cli", command: script, args: ["--model", "{model}", "--yes"], prompt: { mode: "stdin" }, resume: { args: ["--continue"] }, env: { MEU_VAR: "x" } });
  expect(cliSpec.parseCliSpec(baseSpec({ args: [], prompt: { mode: "flag", flag: "--ask" } })).prompt).toEqual({ mode: "flag", flag: "--ask" });
});

test("every invalid field is named in the error", () => {
  expect(rejection("text")).toContain("spec");
  expect(rejection(baseSpec({ id: "Meu_Cli" }))).toContain("id:");
  expect(rejection(baseSpec({ id: "a".repeat(33) }))).toContain("id:");
  for (const native of ["codex", "agy", "claude", "kimi", "opencode"]) expect(rejection(baseSpec({ id: native }))).toContain("native CLI");
  expect(rejection(baseSpec({ command: "" }))).toContain("command:");
  expect(rejection(baseSpec({ command: 3 }))).toContain("command:");
  expect(rejection(baseSpec({ args: "--x" }))).toContain("args:");
  expect(rejection(baseSpec({ args: ["ok", 1] }))).toContain("args:");
  expect(rejection(baseSpec({ args: undefined }))).toContain("args:");
  expect(rejection(baseSpec({ prompt: undefined }))).toContain("prompt:");
  expect(rejection(baseSpec({ prompt: { mode: "pipe" } }))).toContain("prompt.mode:");
  expect(rejection(baseSpec({ prompt: { mode: "flag" } }))).toContain("prompt.flag:");
  expect(rejection(baseSpec({ resume: { args: "x" } }))).toContain("resume.args:");
  expect(rejection(baseSpec({ resume: { args: ["--resume", "{session}"] } }))).toContain("resume.sessionPattern:");
  expect(rejection(baseSpec({ resume: { args: [], sessionPattern: "(" } }))).toContain("resume.sessionPattern:");
  expect(rejection(baseSpec({ resume: { args: [], sessionPattern: "id (\\w+) (\\w+)" } }))).toContain("exactly one capture group, found 2");
  expect(rejection(baseSpec({ resume: { args: [], sessionPattern: "no group" } }))).toContain("found 0");
  expect(rejection(baseSpec({ resume: { args: [], sessionPattern: `(${"a".repeat(200)})` } }))).toContain("1 to 200 characters");
  expect(rejection(baseSpec({ env: "x" }))).toContain("env:");
  expect(rejection(baseSpec({ env: { "BAD-KEY": "x" } }))).toContain("env.BAD-KEY:");
  expect(rejection(baseSpec({ env: { GOOD: 1 } }))).toContain("env.GOOD:");
  expect(rejection(baseSpec({ resume: { args: ["--resume", "{session}"], sessionPattern: "id: (\\S+)" } }))).toBe("");
});

test("--cli-spec takes inline JSON or @file and reports unreadable or malformed input", () => {
  const file = join(work, "spec.json");
  writeFileSync(file, JSON.stringify(baseSpec()));
  expect(cliSpec.loadCliSpec(`@${file}`).id).toBe("meu-cli");
  expect(cliSpec.loadCliSpec(JSON.stringify(baseSpec())).id).toBe("meu-cli");
  expect(() => cliSpec.loadCliSpec("{not json")).toThrow("not valid JSON");
  expect(() => cliSpec.loadCliSpec(`@${join(work, "missing.json")}`)).toThrow("cannot read");
});

test("the argv is the command, the args with {model} replaced, then the prompt in the declared mode", () => {
  const spec = cliSpec.parseCliSpec(baseSpec({ args: ["--model", "{model}", "--tag={model}-x"] }));
  expect(cliSpec.buildDeclaredInvocation(spec, { model: "m1", prompt: "hello" })).toEqual({ argv: [script, "--model", "m1", "--tag=m1-x"], stdin: "hello" });
  const asArg = cliSpec.buildDeclaredInvocation(cliSpec.parseCliSpec(baseSpec({ args: ["run"], prompt: { mode: "arg" } })), { prompt: "hello" });
  expect(asArg.argv).toEqual([script, "run", "hello"]);
  expect(asArg.stdin).toBeUndefined();
  const asFlag = cliSpec.buildDeclaredInvocation(cliSpec.parseCliSpec(baseSpec({ args: ["run"], prompt: { mode: "flag", flag: "--ask" } })), { prompt: "hello" });
  expect(asFlag.argv).toEqual([script, "run", "--ask", "hello"]);
  expect(cliSpec.buildDeclaredInvocation(cliSpec.parseCliSpec(baseSpec({ env: { MEU_VAR: "v" }, args: [] })), { prompt: "p" }).env).toEqual({ MEU_VAR: "v" });
});

test("an argument with {model} and no --model is spec_invalid", () => {
  const spec = cliSpec.parseCliSpec(baseSpec());
  expect(() => cliSpec.buildDeclaredInvocation(spec, { prompt: "p" })).toThrow("args[1]: uses {model} but no --model was given");
  expect(() => cliSpec.checkSpecModel(spec, undefined)).toThrow("args[1]");
  expect(() => cliSpec.checkSpecModel(spec, "m")).not.toThrow();
});

test("start with an invalid spec fails with spec_invalid and the field, and creates nothing", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const runId = id();
  const bad = await manager.start(ctx, { runId, cli: "meu-cli", cliSpecArg: JSON.stringify(baseSpec({ prompt: { mode: "pipe" } })), model: "m", prompt: "t", cwd: work, host: "hc" });
  expect(bad).toMatchObject({ runId, status: "failed", reason: "spec_invalid", paneId: null });
  expect(bad.message).toContain("prompt.mode");
  const mismatch = await manager.start(ctx, { runId: id(), cli: "other", cliSpecArg: JSON.stringify(baseSpec()), model: "m", prompt: "t", cwd: work, host: "hc" });
  expect(mismatch).toMatchObject({ status: "failed", reason: "spec_invalid" });
  expect(mismatch.message).toContain("--cli must equal the spec id");
  const noModel = await manager.start(ctx, { runId: id(), cli: "meu-cli", cliSpecArg: JSON.stringify(baseSpec()), model: "", prompt: "t", cwd: work, host: "hc" });
  expect(noModel).toMatchObject({ status: "failed", reason: "spec_invalid" });
  expect(noModel.message).toContain("args[1]");
  expect(existsSync(runDir(runId, e))).toBe(false);
  expect(manager.list(ctx)).toEqual([]);
  expect(log().filter((l) => l.startsWith("hc run"))).toEqual([]);
});

test("start stores the validated spec in runs/<id>/cli.json and the worker line points at it", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const runId = id();
  const started = await manager.start(ctx, { runId, cli: "meu-cli", cliSpecArg: JSON.stringify({ ...baseSpec(), extra: "dropped" }), model: "m1", prompt: "t", cwd: work, host: "hc" });
  expect(started.status).toBe("started");
  const file = join(runDir(runId, e), "cli.json");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(baseSpec());
  const entry = manager.resolveEntry(ctx, runId)!;
  expect(entry.cliSpecFile).toBe(file);
  const line = manager.buildLine(ctx, entry, false);
  expect(line).toContain("--cli 'meu-cli'");
  expect(line).toContain(`--cli-spec '@${file}'`);
  expect(line).toContain("--model 'm1'");
  const free = id();
  await manager.start(ctx, { runId: free, cli: "meu-cli", cliSpecArg: JSON.stringify(baseSpec({ args: [] })), model: "", prompt: "t", cwd: work, host: "hc" });
  expect(manager.buildLine(ctx, manager.resolveEntry(ctx, free)!, false)).not.toContain("--model");
  expect(() => manager.buildLine(ctx, { ...entry, cliSpecFile: undefined }, false)).toThrow("invalid cli: meu-cli");
  expect(() => manager.buildLine(ctx, { ...entry, cli: "codex" }, false)).toThrow("invalid cli: codex");
});

test("restart keeps the declared CLI", async () => {
  const e = env();
  const ctx = ctxFor(e);
  const runId = id();
  await manager.start(ctx, { runId, name: "decl", cli: "meu-cli", cliSpecArg: JSON.stringify(baseSpec()), model: "m1", prompt: "t", cwd: work, host: "hc" });
  const restarted = await manager.restart(ctx, "decl", true);
  expect(restarted.ok).toBe(true);
  const entry = manager.resolveEntry(ctx, restarted.runId!)!;
  expect(entry.cli).toBe("meu-cli");
  expect(JSON.parse(readFileSync(entry.cliSpecFile!, "utf8")).id).toBe("meu-cli");
});

test("worker-run runs the declared command: stdin prompt, {model}, env, and the guard variables win over the spec env", async () => {
  const e = env({ HERDR_JEV_DEPTH: "2" });
  const lines: string[] = [];
  const spec = cliSpec.parseCliSpec(baseSpec({ env: { MEU_VAR: "from-spec", HERDR_JEV_DEPTH: "9" } }));
  const code = await workerRun.runWorker({ runId: "spec-run", cli: "meu-cli", cliSpec: spec, model: "m1", promptFile, cwd: work, env: e, echo: (l) => lines.push(l) });
  expect(code).toBe(0);
  expect(log()).toEqual([`meu-cli --model m1 --yes`, "STDIN:spec task", "ENV:from-spec|2"]);
  expect(lines).toContain("answer from meu-cli");
  const events = readEvents("spec-run", e);
  const start = events.find((x) => x.type === "start")!;
  expect(start).toMatchObject({ cli: "meu-cli", model: "m1" });
  expect(summarize("spec-run", events)).toMatchObject({ state: "done", cli: "meu-cli", exitCode: 0 });
});

test("an arg-mode prompt is masked in the start event and a missing {model} fails the run before spawning", async () => {
  const e = env();
  const spec = cliSpec.parseCliSpec(baseSpec({ args: ["run"], prompt: { mode: "arg" } }));
  await workerRun.runWorker({ runId: "spec-arg", cli: "meu-cli", cliSpec: spec, model: "", promptFile, cwd: work, env: e, echo: () => undefined });
  expect(log()[0]).toBe("meu-cli run spec task");
  expect(readEvents("spec-arg", e).find((x) => x.type === "start")!.argv).toEqual([script, "run", "<prompt>"]);
  writeFileSync(fakes.log, "");
  const needsModel = cliSpec.parseCliSpec(baseSpec());
  const code = await workerRun.runWorker({ runId: "spec-nomodel", cli: "meu-cli", cliSpec: needsModel, model: "", promptFile, cwd: work, env: e, echo: () => undefined });
  expect(code).toBe(2);
  expect(log()).toEqual([]);
  expect(summarize("spec-nomodel", readEvents("spec-nomodel", e)).tail).toContain("args[1]");
});

test("worker-run CLI accepts the declared id with --cli-spec @file and rejects a mismatch or native-only flags", async () => {
  const e = env();
  const file = join(work, "worker-spec.json");
  writeFileSync(file, JSON.stringify(baseSpec({ args: [] })));
  const code = await main(["worker-run", "--cli", "meu-cli", "--cli-spec", `@${file}`, "--prompt-file", promptFile, "--run-id", "spec-cli", "--cwd", work], e);
  expect(code).toBe(0);
  expect(log()[0]).toBe("meu-cli ");
  expect(await main(["worker-run", "--cli", "other", "--cli-spec", `@${file}`, "--prompt-file", promptFile, "--run-id", "spec-cli2"], e)).toBe(2);
  expect(await main(["worker-run", "--cli", "meu-cli", "--cli-spec", `@${file}`, "--prompt-file", promptFile, "--run-id", "spec-cli3", "--failover"], e)).toBe(2);
  expect(await main(["worker-run", "--cli", "meu-cli", "--prompt-file", promptFile, "--run-id", "spec-cli4", "--model", "m"], e)).toBe(2);
  expect(await main(["worker-run", "--cli", "meu-cli", "--cli-spec", "{bad", "--prompt-file", promptFile, "--run-id", "spec-cli5"], e)).toBe(2);
});

test("cli: panes start accepts a declared CLI without --model and reports spec_invalid with exit 1", async () => {
  const e = env();
  const flags = ["panes", "start", "--host", "hc", "--cli", "meu-cli", "--prompt", "x", "--cwd", work];
  const okRun = await capture(() => main([...flags, "--cli-spec", JSON.stringify(baseSpec({ args: [] }))], e));
  expect(okRun.code).toBe(0);
  const json = JSON.parse(okRun.stdout.trim());
  expect(json).toMatchObject({ status: "started", host: "hc" });
  expect(existsSync(join(runDir(json.runId, e), "cli.json"))).toBe(true);
  const bad = await capture(() => main([...flags, "--cli-spec", JSON.stringify(baseSpec({ command: "" }))], e));
  expect(bad.code).toBe(1);
  expect(JSON.parse(bad.stdout.trim())).toMatchObject({ status: "failed", reason: "spec_invalid", paneId: null });
  expect(JSON.parse(bad.stdout.trim()).message).toContain("command");
  const missingModel = await capture(() => main([...flags, "--cli-spec", JSON.stringify(baseSpec())], e));
  expect(missingModel.code).toBe(1);
  expect(JSON.parse(missingModel.stdout.trim()).reason).toBe("spec_invalid");
  expect((await capture(() => main(flags, e))).code).toBe(2);
  expect((await capture(() => main(["panes", "start", "--host", "hc", "--cli", "bogus", "--model", "m", "--prompt", "x"], e))).code).toBe(2);
  expect(JSON.parse((await capture(() => main(["panes", "start", "--host", "hc", "--cli", "codex", "--prompt", "x"], e))).stdout.trim()).error).toContain("--model");
  expect((await capture(() => main([...flags, "--cli-spec", JSON.stringify(baseSpec({ args: [] })), "--account", "work"], e))).code).toBe(2);
});

test.skipIf(process.platform === "win32")("a declared CLI runs end to end through the hc terminal line", async () => {
  const e = env({ HERDR_JEV_BIN: join(process.cwd(), "bin", "herdr-jev.js") });
  process.env.FAKE_HC_EXEC = "1";
  try {
    const runId = id();
    const result = await manager.start(ctxFor(e), { runId, cli: "meu-cli", cliSpecArg: JSON.stringify(baseSpec({ args: [] })), model: "", prompt: "end to end", cwd: work, host: "hc" });
    expect(result.status).toBe("started");
    expect(await waitFor(() => summarize(runId, readEvents(runId, e)).state === "done")).toBe(true);
    expect(log()).toContain("STDIN:end to end");
  } finally {
    delete process.env.FAKE_HC_EXEC;
  }
});
