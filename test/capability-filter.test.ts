import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filterCapabilitiesWithJev, parseSkillFrontmatter } from "../src/routing/capability-filter.js";
import { JevError, type ResilientJevClient } from "../src/triage/jev-client.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cap-filter-"));
  dirs.push(root);
  const skillsDir = join(root, "skills");
  mkdirSync(join(skillsDir, "ship"), { recursive: true });
  mkdirSync(join(skillsDir, "eval-repo"), { recursive: true });
  mkdirSync(join(skillsDir, "diagram-gen"), { recursive: true });
  mkdirSync(join(skillsDir, "broken-skill"), { recursive: true });

  writeFileSync(join(skillsDir, "ship", "SKILL.md"), `---\nname: ship\ndescription: Commit limpo, push, abrir PR, checar CI e safe-merge com recibo.\n---\n# Ship\n`);
  writeFileSync(join(skillsDir, "eval-repo", "SKILL.md"), `---\nname: eval-repo\ndescription: Avalia repositorio GitHub ou GitLab para decidir se adota ou descarta no ai-harness.\n---\n# Eval\n`);
  writeFileSync(join(skillsDir, "diagram-gen", "SKILL.md"), `---\nname: diagram-gen\ndescription: Gera explicacoes visuais simplificadas e fluxogramas em PDF ou PNG.\n---\n# DiagramGen\n`);
  writeFileSync(join(skillsDir, "broken-skill", "SKILL.md"), `no frontmatter at all\n`);

  const mcpJson = join(root, "mcp.json");
  writeFileSync(mcpJson, JSON.stringify({
    servers: {
      "ruflo-memory": { type: "stdio", command: "ruflo-memory-mcp" },
      "whatsapp": { type: "stdio", command: "chat-mcp" },
      "crawlio-browser": { type: "stdio", command: "crawlio-browser" },
      "vm-control": { type: "stdio", command: "vm-control-mcp" },
    },
  }));
  const profilesYml = join(root, "mcp-profiles.yml");
  writeFileSync(profilesYml, `schema_version: 1\ncore:\n  - ruflo-memory\n  - vm-control\ntags:\n  messaging:\n    - whatsapp\n  browser:\n    - crawlio-browser\n`);

  return { root, skillsDir, mcpJson, profilesYml };
}

test("parseSkillFrontmatter parses inline and multiline descriptions cleanly", () => {
  expect(parseSkillFrontmatter("---\nname: demo\ndescription: Inline text\n---\nbody")).toEqual({
    name: "demo",
    description: "Inline text",
  });
  expect(parseSkillFrontmatter("---\nname: multi\ndescription: |\n  Line one\n  Line two\n---\n")).toEqual({
    name: "multi",
    description: "Line one Line two",
  });
  expect(parseSkillFrontmatter("plain markdown")).toBeNull();
});

test("filterCapabilitiesWithJev ranks skills and MCPs using Jev System One scores", async () => {
  const f = fixture();
  const fakeJev = {
    ask: async (_state: unknown, questions: Record<string, unknown>) => {
      const answers: Record<string, unknown> = {
        "skill::best": { type: "choice", choice: "eval-repo", confidence: 0.94 },
      };
      for (const key of Object.keys(questions)) {
        if (key === "skill::eval-repo") answers[key] = { type: "noul", noul: 0.92 };
        else if (key === "skill::ship") answers[key] = { type: "noul", noul: 0.12 };
        else if (key === "skill::diagram-gen") answers[key] = { type: "noul", noul: 0.10 };
        else if (key === "mcp::crawlio-browser") answers[key] = { type: "noul", noul: 0.85 };
        else if (key.startsWith("mcp::")) answers[key] = { type: "noul", noul: 0.15 };
      }
      return { answers, jevMs: 42, model: "jev-1.13.0", fromCache: false };
    },
  } as unknown as ResilientJevClient;

  const res = await filterCapabilitiesWithJev({
    query: "avalia esse repositorio github no browser",
    cwd: f.root,
    skillsDirs: [f.skillsDir],
    mcpConfigPath: f.mcpJson,
    mcpProfilesPath: f.profilesYml,
    jevClient: fakeJev,
    limit: 3,
  });

  expect(res.source).toBe("jev");
  expect(res.totalScanned).toEqual({ skills: 3, mcps: 4 });
  expect(res.skills[0]?.id).toBe("eval-repo");
  expect(res.skills[0]?.bestPick).toBe(true);
  expect(res.mcps[0]?.id).toBe("crawlio-browser");
});

test("filterCapabilitiesWithJev fails open to lexical fallback when Jev is unavailable", async () => {
  const f = fixture();
  const failingJev = {
    ask: async () => {
      throw new JevError("deadline", "timeout");
    },
  } as unknown as ResilientJevClient;

  const res = await filterCapabilitiesWithJev({
    query: "commitar dar push e abrir PR com safe-merge",
    cwd: f.root,
    skillsDirs: [f.skillsDir],
    mcpConfigPath: f.mcpJson,
    mcpProfilesPath: f.profilesYml,
    jevClient: failingJev,
  });

  expect(res.source).toBe("lexical-fallback");
  expect(res.fallbackReason).toBe("deadline");
  expect(res.skills[0]?.id).toBe("ship");
});
