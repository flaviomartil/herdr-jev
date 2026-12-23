import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { accountEnv, listAccounts, parseAccounts } from "../src/config/accounts.js";
import { loadRoutingConfig, saveRoutingConfig, setPin, unsetPin } from "../src/config/pins.js";

let configDir: string;
let stderrChunks: string[];
let realWrite: typeof process.stderr.write;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "herdr-jev-accounts-"));
  stderrChunks = [];
  realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stderr.write = realWrite;
  rmSync(configDir, { recursive: true, force: true });
});

function writeRouting(body: unknown): void {
  writeFileSync(join(configDir, "routing.json"), JSON.stringify(body));
}

describe("parseAccounts", () => {
  it("parses a valid block and expands ~ in values", () => {
    const parsed = parseAccounts({
      claude: { work: { env: { CLAUDE_CONFIG_DIR: "~/.claude-work" } } },
      codex: { second: { env: { CODEX_HOME: "/srv/codex-two" } } },
    });
    expect(parsed).toEqual({
      accounts: {
        claude: { work: { env: { CLAUDE_CONFIG_DIR: join(homedir(), ".claude-work") } } },
        codex: { second: { env: { CODEX_HOME: "/srv/codex-two" } } },
      },
    });
  });

  it("accepts an absent or empty block as no accounts", () => {
    expect(parseAccounts(undefined)).toEqual({ accounts: {} });
    expect(parseAccounts({})).toEqual({ accounts: {} });
  });

  const invalid: Array<[string, unknown, string]> = [
    ["a non-object block", ["claude"], "accounts must be an object"],
    ["an unknown cli", { nope: { a: { env: { X: "1" } } } }, 'accounts.nope: unknown CLI "nope"'],
    ["a cli without allowed env keys", { kimi: { a: { env: { KIMI_HOME: "/x" } } } }, "accounts.kimi: accounts are not supported yet for this CLI"],
    ["a non-object cli entry", { claude: "work" }, "accounts.claude must be an object"],
    ["an upper-case name", { claude: { Work: { env: { CLAUDE_CONFIG_DIR: "/x" } } } }, "accounts.claude.Work: invalid account name"],
    ["a name that starts with a dash", { claude: { "-w": { env: { CLAUDE_CONFIG_DIR: "/x" } } } }, "accounts.claude.-w: invalid account name"],
    ["a name that is too long", { claude: { ["a".repeat(33)]: { env: { CLAUDE_CONFIG_DIR: "/x" } } } }, "invalid account name"],
    ["the reserved name default", { claude: { default: { env: { CLAUDE_CONFIG_DIR: "/x" } } } }, 'accounts.claude.default: "default" is reserved'],
    ["a missing env object", { claude: { work: {} } }, "accounts.claude.work.env must be an object"],
    ["a disallowed env key", { claude: { work: { env: { PATH: "/x" } } } }, "accounts.claude.work.env.PATH: variable not allowed for claude (allowed: CLAUDE_CONFIG_DIR)"],
    ["a codex key under claude", { claude: { work: { env: { CODEX_HOME: "/x" } } } }, "accounts.claude.work.env.CODEX_HOME: variable not allowed"],
    ["a non-string value", { claude: { work: { env: { CLAUDE_CONFIG_DIR: 3 } } } }, "accounts.claude.work.env.CLAUDE_CONFIG_DIR: value must be a non-empty string"],
    ["an empty value", { claude: { work: { env: { CLAUDE_CONFIG_DIR: "  " } } } }, "value must be a non-empty string"],
    ["an empty env", { claude: { work: { env: {} } } }, "accounts.claude.work.env must declare at least one variable"],
  ];
  for (const [label, raw, message] of invalid) {
    it(`rejects ${label}`, () => {
      const parsed = parseAccounts(raw);
      expect("error" in parsed).toBe(true);
      expect((parsed as { error: string }).error).toContain(message);
    });
  }
});

describe("account registry", () => {
  it("lists only default when nothing is declared", () => {
    expect(listAccounts("claude", { configDir })).toEqual(["default"]);
    expect(accountEnv("claude", "default", { configDir })).toEqual({});
  });

  it("lists default first and then the declared accounts, and returns their env", () => {
    writeRouting({ pins: {}, overrides: {}, accounts: { claude: { work: { env: { CLAUDE_CONFIG_DIR: "/srv/claude-work" } }, alt: { env: { CLAUDE_CONFIG_DIR: "/srv/claude-alt" } } } } });
    expect(listAccounts("claude", { configDir })).toEqual(["default", "alt", "work"]);
    expect(listAccounts("codex", { configDir })).toEqual(["default"]);
    expect(accountEnv("claude", "work", { configDir })).toEqual({ CLAUDE_CONFIG_DIR: "/srv/claude-work" });
    expect(accountEnv("claude", "missing", { configDir })).toEqual({});
  });

  it("an invalid accounts block is reported on stderr, ignored, and leaves the rest of the config intact", () => {
    writeRouting({
      pins: { "claude.implementer": { client: "codex", model: "gpt-6-luna" } },
      overrides: { "claude.advisor": "claude-opus-5-5" },
      accounts: { claude: { work: { env: { PATH: "/x" } } } },
    });
    const cfg = loadRoutingConfig(configDir);
    expect(cfg.accounts).toBeUndefined();
    expect(cfg.pins["claude.implementer"]?.model).toBe("gpt-6-luna");
    expect(cfg.overrides["claude.advisor"]).toBe("claude-opus-5-5");
    expect(listAccounts("claude", { configDir })).toEqual(["default"]);
    expect(stderrChunks.join("")).toContain("ignoring invalid accounts");
  });

  it("an invalid accounts block is reported once however many times the config is read", () => {
    writeRouting({ accounts: { claude: { work: { env: { PATH: "/x" } } } } });
    loadRoutingConfig(configDir);
    loadRoutingConfig(configDir);
    loadRoutingConfig(configDir);
    expect(stderrChunks.join("").split("ignoring invalid accounts").length - 1).toBe(1);
  });

  it("setPin and unsetPin keep the accounts block exactly as written", () => {
    const raw = { claude: { work: { env: { CLAUDE_CONFIG_DIR: "~/.claude-work" } } } };
    writeRouting({ pins: {}, overrides: {}, accounts: raw });
    setPin("claude.implementer", { client: "codex", model: "gpt-6-luna" }, configDir);
    const afterSet = JSON.parse(readFileSync(join(configDir, "routing.json"), "utf8"));
    expect(afterSet.accounts).toEqual(raw);
    expect(afterSet.pins["claude.implementer"].model).toBe("gpt-6-luna");
    unsetPin("claude.implementer", configDir);
    const afterUnset = JSON.parse(readFileSync(join(configDir, "routing.json"), "utf8"));
    expect(afterUnset.accounts).toEqual(raw);
    expect(afterUnset.pins["claude.implementer"]).toBeUndefined();
    expect(accountEnv("claude", "work", { configDir })).toEqual({ CLAUDE_CONFIG_DIR: join(homedir(), ".claude-work") });
  });

  it("setPin without any accounts writes no accounts key", () => {
    writeRouting({ pins: {}, overrides: {} });
    setPin("claude.implementer", { client: "codex", model: "gpt-6-luna" }, configDir);
    expect("accounts" in JSON.parse(readFileSync(join(configDir, "routing.json"), "utf8"))).toBe(false);
  });

  it("saveRoutingConfig keeps declared accounts", () => {
    writeRouting({ accounts: { claude: { work: { env: { CLAUDE_CONFIG_DIR: "/srv/claude-work" } } } } });
    const cfg = loadRoutingConfig(configDir);
    saveRoutingConfig({ ...cfg, pins: { "claude.reviewer": { client: "codex", model: "gpt-6-sol" } } }, configDir);
    expect(listAccounts("claude", { configDir })).toEqual(["default", "work"]);
  });
});
