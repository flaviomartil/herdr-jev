import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTempHome, tempHomeEnv } from "./helpers.js";

describe("Herdr-Jev MCP Server", () => {
  const cliPath = join(import.meta.dir, "../src/cli.ts");

  it("responds to initialize and lists tools via stdio json-rpc", () => {
    const inputPayload = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ].join("\n") + "\n";

    const res = spawnSync("bun", [cliPath, "mcp"], {
      input: inputPayload,
      encoding: "utf8",
      env: { ...process.env, ...tempHomeEnv() },
    });

    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.length).toBe(2);

    // Check initialize response
    expect(lines[0].id).toBe(1);
    expect(lines[0].result.serverInfo.name).toBe("herdr-jev-mcp");

    // Check tools list response
    expect(lines[1].id).toBe(2);
    const tools = lines[1].result.tools;
    expect(Array.isArray(tools)).toBe(true);
    const toolNames = tools.map((t: any) => t.name);
    expect(toolNames).toContain("herdr_clink");
    expect(toolNames).toContain("herdr_spawn_subagent");
    expect(toolNames).toContain("herdr_consensus");
    expect(toolNames).toContain("herdr_triage");
    expect(toolNames).toContain("herdr_decide");
    expect(toolNames).toContain("herdr_gate");
    expect(toolNames).toContain("herdr_execution_guard");
    expect(toolNames).toContain("herdr_verify_contract");
    expect(toolNames).toContain("herdr_fit_check");
    expect(toolNames).toContain("herdr_plan");
    expect(toolNames).toContain("herdr_peer_message");
    expect(toolNames).toContain("herdr_peer_read");
    expect(toolNames).toContain("herdr_filter_capabilities");
    expect(toolNames.length).toBe(13);
    expect(tools.find((tool: any) => tool.name === "herdr_plan").inputSchema.required).toEqual(["task"]);
  });

  it("herdr_spawn_subagent runs an explicit model on the CLI that can run it, not on the delegated peer", () => {
    const root = mkdtempSync(join(tmpdir(), "jev-mcp-spawn-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      for (const name of ["claude", "codex"]) {
        writeFileSync(join(bin, name), `#!/bin/sh\necho "FAKE-${name} $*"\n`);
        chmodSync(join(bin, name), 0o755);
      }
      const env: Record<string, string> = {
        PATH: bin,
        ...tempHomeEnv(),
        HERDR_JEV_CONFIG_DIR: join(root, "config"),
        HERDR_JEV_STATE_DIR: join(root, "state"),
        HERDR_JEV_HEALTH_DIR: join(root, "state"),
        HERDR_JEV_NO_TELEMETRY: "1",
      };
      mkdirSync(env.HERDR_JEV_CONFIG_DIR!);
      mkdirSync(env.HERDR_JEV_STATE_DIR!);
      const spawnFor = (args: Record<string, unknown>): string => {
        const input = [
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "herdr_spawn_subagent", arguments: { prompt: "Review the change", client: "claude", role: "reviewer", layout: "captured", cwd: root, ...args } } }),
        ].join("\n") + "\n";
        const res = spawnSync(process.execPath, [cliPath, "mcp"], { input, encoding: "utf8", env });
        const reply = res.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((message) => message.id === 2);
        return reply.result.content[0].text;
      };
      expect(spawnFor({})).toContain("FAKE-codex");
      const placed = spawnFor({ model: "claude-opus-5-6" });
      expect(placed).toContain("FAKE-claude");
      expect(placed).toContain("claude-opus-5-6");
      expect(spawnFor({ model: "gpt-6.2-sol", role: "advisor" })).toContain("FAKE-codex");
      expect(spawnFor({ model: "claude-opus-5-6", target: "codex" })).toContain("Model claude-opus-5-6 belongs to claude or antigravity, not codex");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
