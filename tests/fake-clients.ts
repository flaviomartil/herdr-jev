import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prependPath, writeFakeBin } from "./helpers.js";

const BINARY: Record<string, string> = { claude: "claude", codex: "codex", antigravity: "agy", kimi: "kimi" };
const CLIENT_BINARIES = ["claude", "codex", "agy", "antigravity", "kimi", "kimi-cli", "agent", "cursor", "opencode", "kiro-cli"];

export interface FakeClients {
  dir: string;
  restore: () => void;
}

export function installFakeClients(names: string[], body = `console.log("fake 1.0");`): FakeClients {
  const dir = mkdtempSync(join(tmpdir(), "fake-clients-"));
  const paths: Record<string, string> = {};
  for (const name of names) paths[BINARY[name]!] = writeFakeBin(join(dir, BINARY[name]!), `#!${process.execPath}\n${body}\n`);
  const previous = process.env.PATH;
  const original = Bun.which;
  process.env.PATH = prependPath(dir, previous);
  Bun.which = ((bin: string, options?: unknown) => CLIENT_BINARIES.includes(bin) ? paths[bin] ?? null : (original as Function)(bin, options)) as typeof Bun.which;
  return {
    dir,
    restore: () => {
      Bun.which = original;
      if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
