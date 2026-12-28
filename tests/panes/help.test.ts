import { afterAll, beforeEach, expect, test } from "bun:test";
import { createTestStateDir } from "../helpers";
import { main } from "../../src/panes/cli";
import { main as healthMain } from "../../src/failover/cli";
import { mkTmp } from "./fakes";

const base = createTestStateDir();
afterAll(() => base.cleanup());
beforeEach(() => {
  process.env.HERDR_JEV_STATE_DIR = mkTmp("help-state");
});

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

test("panes --help prints usage and exits 0", async () => {
  const result = await capture(() => main(["panes", "--help"]));
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("usage: herdr-jev");
});

test("panes send keeps --help as message text and reaches the send path", async () => {
  const result = await capture(() => main(["panes", "send", "no-such-run", "--help"]));
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("no pane for no-such-run");
  expect(result.stdout).not.toContain("usage:");
});

test("worker-run keeps --help after the separator as task text", async () => {
  const help = await capture(() => main(["worker-run", "--help"]));
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("usage: herdr-jev worker-run");
  const text = await capture(() => main(["worker-run", "--cli", "bogus", "--", "fix", "--help"]));
  expect(text.code).toBe(2);
  expect(text.stdout).not.toContain("usage:");
});

test("health observe keeps --help inside the failure text", async () => {
  const lines: string[] = [];
  const env = { HERDR_JEV_HEALTH_DIR: mkTmp("help-health") };
  expect(healthMain(["observe", "--cli", "claude", "--model", "opus", "--text", "--help"], env, (l) => lines.push(l))).toBe(0);
  expect(lines.join("\n")).not.toContain("usage:");
  lines.length = 0;
  expect(healthMain(["--help"], env, (l) => lines.push(l))).toBe(0);
  expect(lines.join("\n")).toContain("usage: herdr-jev health");
});

test("panes --help lists resume, the hc host, --cli-spec and both ceilings", async () => {
  const result = await capture(() => main(["panes", "--help"]));
  expect(result.stdout).toContain("resume");
  for (const text of ["--host hc", "--cli-spec", "panes resume <runId>", "--max-children", "--max-depth", "--parent-depth"]) expect(result.stdout).toContain(text);
  const worker = await capture(() => main(["worker-run", "--help"]));
  expect(worker.stdout).not.toContain("--max-children");
});
