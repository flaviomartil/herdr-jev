import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));

test("Claude plugin manifest and marketplace entry agree on name, version and owner email", () => {
  const plugin = read("claude-plugin/.claude-plugin/plugin.json");
  const market = read(".claude-plugin/marketplace.json");
  const entry = market.plugins.find((p: { source: string }) => p.source === "./claude-plugin");
  expect(plugin.name).toBe("herdr-jev");
  expect(entry.name).toBe(plugin.name);
  const types = readFileSync(join(root, "claude-plugin", plugin.types), "utf8");
  expect(types.match(/interface PluginState\s*\{\s*['"]([^'"]+)['"]\s*:/)?.[1]).toBe(plugin.name);
  expect(entry.version).toBe(plugin.version);
  expect(plugin.author.email).toBe("flaviomartil5@gmail.com");
  expect(market.owner.email).toBe("flaviomartil5@gmail.com");
});
