import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ARC_PALETTES } from "../claude-plugin/hooks/arc-palette.js";
import { ARC_PALETTES as PLUGIN_PALETTES } from "../claude-plugin/hooks/arc-theme.js";
import { ARC_ROLE_MAP, renderThemeFiles, rolesFor, THEME_TARGETS, type ArcToken, type ThemeTarget } from "../src/theme/arc-map.js";
import { assertOnlyChanged, getConfigValue, removeInserted, setConfigValue } from "../src/theme/config-edit.js";
import { installThemes, themeStatus, type ThemeOptions, UNSUPPORTED_THEME_CLIENTS, uninstallThemes } from "../src/theme/install.js";

const REPO_DIR = resolve(import.meta.dir, "..");
const SECRET = ["sk", "test", "DO-NOT-LEAK", "0123456789"].join("-");

const PI_REQUIRED = [
  "accent", "border", "borderAccent", "borderMuted", "success", "error", "warning", "muted", "dim", "text", "thinkingText",
  "selectedBg", "userMessageBg", "userMessageText", "customMessageBg", "customMessageText", "customMessageLabel",
  "toolPendingBg", "toolSuccessBg", "toolErrorBg", "toolTitle", "toolOutput", "mdHeading", "mdLink", "mdLinkUrl", "mdCode",
  "mdCodeBlock", "mdCodeBlockBorder", "mdQuote", "mdQuoteBorder", "mdHr", "mdListBullet", "toolDiffAdded", "toolDiffRemoved",
  "toolDiffContext", "syntaxComment", "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber",
  "syntaxType", "syntaxOperator", "syntaxPunctuation", "thinkingOff", "thinkingMinimal", "thinkingLow", "thinkingMedium",
  "thinkingHigh", "thinkingXhigh", "bashMode",
];
const PI_EXPORT = ["pageBg", "cardBg", "infoBg"];
const OPENCODE_THEME_KEYS = [
  "primary", "secondary", "accent", "text", "textMuted", "background", "error", "warning", "success", "info", "backgroundPanel",
  "backgroundElement", "border", "borderActive", "borderSubtle", "diffAdded", "diffRemoved", "diffContext", "diffHunkHeader",
  "diffHighlightAdded", "diffHighlightRemoved", "diffAddedBg", "diffRemovedBg", "diffContextBg", "diffLineNumber",
  "diffAddedLineNumberBg", "diffRemovedLineNumberBg", "markdownText", "markdownHeading", "markdownLink", "markdownLinkText",
  "markdownCode", "markdownBlockQuote", "markdownEmph", "markdownStrong", "markdownHorizontalRule", "markdownListItem",
  "markdownListEnumeration", "markdownImage", "markdownImageText", "markdownCodeBlock", "syntaxComment", "syntaxKeyword",
  "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation",
];
const KIMI_TOKENS = [
  "primary", "accent", "text", "textStrong", "textDim", "textMuted", "border", "borderFocus", "success", "warning", "error",
  "diffAdded", "diffRemoved", "diffAddedStrong", "diffRemovedStrong", "diffGutter", "diffMeta", "roleUser", "shellMode",
];
const CODEX_GLOBALS = ["background", "foreground", "caret", "selection", "lineHighlight"];
const DECOR_ROLES: Record<ThemeTarget, string[]> = {
  pi: ["border", "borderMuted", "mdCodeBlockBorder", "mdQuoteBorder", "mdHr", "thinkingOff"],
  opencode: ["border", "borderSubtle", "markdownHorizontalRule"],
  kimi: ["border"],
  codex: [],
};
const DECOR_TOKENS: ArcToken[] = ["border", "borderSubtle", "textFaint"];

function sha(path: string): string {
  return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
}

function luminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const lin = (c: number) => ((c / 255) <= 0.04045 ? c / 255 / 12.92 : (((c / 255) + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.name === ".bun") continue;
      if (entry.isDirectory()) {
        out.push(`${full}/`);
        walk(full);
      } else out.push(`${full}:${sha(full)}`);
    }
  };
  walk(root);
  return out.sort();
}

interface Fixture {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  registryPath: string;
  configs: Record<ThemeTarget, string>;
}

const ORIGINALS: Record<ThemeTarget, string> = {
  pi: `{\n  "theme": "omarchy-system",\n  "defaultProvider": "x",\n  "apiToken": "${SECRET}"\n}\n`,
  opencode: `{\n  "$schema": "https://opencode.ai/v2/cli.json",\n  "theme": {\n    "name": "dracula"\n  },\n  "animations": true,\n  "token": "${SECRET}"\n}\n`,
  kimi: `# ~/.kimi-code/tui.toml\n\ntheme = "auto" # "auto" | "dark" | "light" | custom theme name\ndisable_paste_burst = false\n\n[editor]\ncommand = ""\n# token = "${SECRET}"\n`,
  codex: `model = "gpt-5"\napi_key = "${SECRET}"\n\n[mcp_servers.x]\ncommand = "echo"\n`,
};

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "theme-install-"));
  const home = join(root, "home");
  const configs: Record<ThemeTarget, string> = {
    pi: join(home, ".pi", "agent", "settings.json"),
    opencode: join(home, ".config", "opencode", "cli.json"),
    kimi: join(home, ".kimi-code", "tui.toml"),
    codex: join(home, ".codex", "config.toml"),
  };
  for (const target of THEME_TARGETS) {
    mkdirSync(dirname(configs[target]), { recursive: true });
    writeFileSync(configs[target], ORIGINALS[target]);
    chmodSync(configs[target], target === "pi" ? 0o640 : 0o600);
  }
  return { root, home, env: { HOME: home }, registryPath: join(root, "state", "themes.json"), configs };
}

function withFixture(run: (fx: Fixture) => void): void {
  const fx = makeFixture();
  try {
    run(fx);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
}

function opts(fx: Fixture, extra: Partial<ThemeOptions> = {}): ThemeOptions {
  return { env: fx.env, registryPath: fx.registryPath, ...extra };
}

function themeFiles(fx: Fixture): string[] {
  return [
    join(fx.home, ".pi/agent/themes/arc.json"),
    join(fx.home, ".pi/agent/themes/arc-light.json"),
    join(fx.home, ".config/opencode/themes/arc.json"),
    join(fx.home, ".kimi-code/themes/arc.json"),
    join(fx.home, ".kimi-code/themes/arc-light.json"),
    join(fx.home, ".codex/themes/arc.tmTheme"),
    join(fx.home, ".codex/themes/arc-light.tmTheme"),
  ];
}

async function loadPiValidator(): Promise<((label: string, json: unknown) => unknown) | null> {
  try {
    const bin = Bun.which("pi");
    if (!bin) return null;
    let dir = dirname(realpathSync(bin));
    for (let i = 0; i < 5; i += 1) {
      const pkg = join(dir, "package.json");
      if (existsSync(pkg) && JSON.parse(readFileSync(pkg, "utf8")).name === "@earendil-works/pi-coding-agent") {
        const file = join(dir, "dist/modes/interactive/theme/theme-schema.js");
        return existsSync(file) ? ((await import(file)).validateThemeJson as (label: string, json: unknown) => unknown) : null;
      }
      dir = dirname(dir);
    }
  } catch {
    return null;
  }
  return null;
}

const piValidator = await loadPiValidator();

describe("arc theme mapping", () => {
  test("the generator reads the plugin palette and no other source", () => {
    expect(PLUGIN_PALETTES).toBe(ARC_PALETTES);
    const hexes = new Set(Object.values(ARC_PALETTES).flatMap((palette) => Object.values(palette).map((hex) => hex.toLowerCase())));
    for (const target of THEME_TARGETS) {
      for (const file of renderThemeFiles(target)) {
        const found = file.content.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
        expect(found.length).toBeGreaterThan(0);
        for (const hex of found) expect(hexes.has(hex.toLowerCase())).toBe(true);
      }
    }
  });

  test("every Arc token has an entry for every target and no role is mapped twice", () => {
    expect(Object.keys(ARC_ROLE_MAP).sort()).toEqual(Object.keys(ARC_PALETTES.dark).sort());
    for (const target of THEME_TARGETS) {
      const roles = rolesFor(target).map((entry) => entry.role);
      expect(new Set(roles).size).toBe(roles.length);
    }
  });

  test("pi: every required role gets a color, nothing outside the strict schema, variables resolve", () => {
    for (const file of renderThemeFiles("pi")) {
      const theme = JSON.parse(file.content);
      expect(Object.keys(theme.colors).sort()).toEqual([...PI_REQUIRED].sort());
      expect(Object.keys(theme.export).sort()).toEqual([...PI_EXPORT].sort());
      expect(Object.keys(theme).sort()).toEqual(["$schema", "appearance", "colors", "export", "name", "vars"]);
      expect(theme.name).not.toContain("/");
      const palette = ARC_PALETTES[theme.appearance as "dark" | "light"];
      for (const [name, hex] of Object.entries(theme.vars)) expect(palette[name as ArcToken]).toBe(hex as string);
      for (const ref of [...Object.values(theme.colors), ...Object.values(theme.export)]) expect(theme.vars[ref as string]).toBeDefined();
    }
    expect(renderThemeFiles("pi").map((file) => file.fileName)).toEqual(["arc.json", "arc-light.json"]);
  });

  test.skipIf(!piValidator)("pi: the installed Pi validator accepts both themes and rejects unknown or missing roles", () => {
    for (const file of renderThemeFiles("pi")) {
      expect(() => piValidator?.(file.fileName, JSON.parse(file.content))).not.toThrow();
    }
    const broken = JSON.parse(renderThemeFiles("pi")[0].content);
    broken.colors.bogusRole = "accent";
    delete broken.colors.syntaxType;
    expect(() => piValidator?.("broken", broken)).toThrow(/syntaxType/);
  });

  test("opencode: V1 token set with dark and light variants resolving to defs", () => {
    const [file] = renderThemeFiles("opencode");
    const theme = JSON.parse(file.content);
    expect(file.fileName).toBe("arc.json");
    expect(Object.keys(theme.theme).sort()).toEqual([...OPENCODE_THEME_KEYS].sort());
    for (const [name, hex] of Object.entries(theme.defs)) {
      expect(name).toMatch(/^[a-zA-Z][a-zA-Z0-9_]*$/);
      expect(hex).toMatch(/^#[0-9a-f]{6}$/);
    }
    for (const value of Object.values(theme.theme) as Array<{ dark: string; light: string }>) {
      expect(theme.defs[value.dark]).toBeDefined();
      expect(theme.defs[value.light]).toBeDefined();
      expect(value.dark.startsWith("dark")).toBe(true);
      expect(value.light.startsWith("light")).toBe(true);
    }
    expect(theme.theme.background).toEqual({ dark: "darkSurface0", light: "lightSurface0" });
    expect(theme.defs.darkSurface0).toBe(ARC_PALETTES.dark.surface0);
    expect(theme.defs.lightAccent).toBe(ARC_PALETTES.light.accent);
  });

  test("kimi: all 19 tokens with six-digit hex, base follows the mode", () => {
    for (const file of renderThemeFiles("kimi")) {
      const theme = JSON.parse(file.content);
      expect(Object.keys(theme.colors).sort()).toEqual([...KIMI_TOKENS].sort());
      for (const hex of Object.values(theme.colors)) expect(hex).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(theme.name).toBe(file.fileName.replace(/\.json$/, ""));
      expect(theme.base).toBe(file.name === "arc-light" ? "light" : "dark");
      expect(["dark", "light", "auto"]).not.toContain(theme.name);
    }
  });

  test("codex: tmTheme is a plist with global settings and scoped rules for the shared syntax roles", () => {
    const files = renderThemeFiles("codex");
    expect(files.map((file) => file.fileName)).toEqual(["arc.tmTheme", "arc-light.tmTheme"]);
    for (const file of files) {
      expect(file.content.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
      expect(file.content).toContain('<plist version="1.0">');
      for (const key of CODEX_GLOBALS) expect(file.content).toContain(`<key>${key}</key>`);
      for (const scope of ["comment", "string", "constant.numeric", "keyword, storage", "markup.inserted", "markup.deleted"]) {
        expect(file.content).toContain(`<string>${scope}</string>`);
      }
      expect((file.content.match(/<dict>/g) ?? []).length).toBe((file.content.match(/<\/dict>/g) ?? []).length);
    }
  });

  test("text roles stay legible and only decoration roles use border or faint tokens", () => {
    for (const mode of ["dark", "light"] as const) {
      const palette = ARC_PALETTES[mode];
      for (const token of ["textPrimary", "textSecondary", "textMuted"] as const) {
        for (const surface of ["surface0", "surface1", "surface2"] as const) {
          expect(contrast(palette[token], palette[surface])).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const token of ["accent", "success", "warning", "danger", "diffAddText", "diffDelText"] as const) {
        for (const surface of ["surface0", "surface1", "surface2"] as const) {
          expect(contrast(palette[token], palette[surface])).toBeGreaterThanOrEqual(2.85);
        }
      }
    }
    for (const target of THEME_TARGETS) {
      const faint = rolesFor(target).filter(({ token }) => DECOR_TOKENS.includes(token)).map(({ role }) => role);
      for (const role of faint) expect(DECOR_ROLES[target]).toContain(role);
    }
  });
});

describe("config editor", () => {
  test("json insert and removal are exact for multi-line, single-line and empty objects", () => {
    for (const original of ['{\n  "a": 1,\n  "b": {\n    "c": 2\n  }\n}\n', '{"a":1}', "{}", '{\n  "a": 1\n}']) {
      const edit = setConfigValue("json", original, ["theme"], "arc");
      expect(edit.inserted).toBeDefined();
      expect(getConfigValue("json", edit.text, ["theme"])).toBe("arc");
      expect(JSON.parse(edit.text).theme).toBe("arc");
      expect(removeInserted(edit.text, edit.inserted as string)).toBe(original);
    }
    expect(setConfigValue("json", '{\n  "a": 1\n}\n', ["theme"], "arc").text).toBe('{\n  "a": 1,\n  "theme": "arc"\n}\n');
  });

  test("json replace keeps comments, indentation and sibling bytes", () => {
    const original = '{\n  // keep me\n  "theme": "dracula", /* inline */\n  "other": { "x": [1, 2, {"y": "}"}] },\n}\n';
    const edit = setConfigValue("json", original, ["theme"], "arc");
    expect(edit.text).toBe(original.replace('"dracula"', '"arc"'));
    expect(getConfigValue("json", edit.text, ["other", "x"])).toEqual([1, 2, { y: "}" }]);
  });

  test("json creates a missing nested object and restores exactly", () => {
    const original = '{\n  "a": 1\n}\n';
    const first = setConfigValue("json", original, ["theme", "name"], "arc");
    const second = setConfigValue("json", first.text, ["theme", "mode"], "dark");
    expect(JSON.parse(second.text)).toEqual({ a: 1, theme: { name: "arc", mode: "dark" } });
    const undoneSecond = removeInserted(second.text, second.inserted as string) as string;
    expect(removeInserted(undoneSecond, first.inserted as string)).toBe(original);
  });

  test("toml replace keeps the trailing comment and CRLF endings", () => {
    const original = '# head\r\ntheme = "auto" # "auto" | "dark"\r\nother = 1\r\n';
    const edit = setConfigValue("toml", original, ["theme"], "arc");
    expect(edit.text).toBe('# head\r\ntheme = "arc" # "auto" | "dark"\r\nother = 1\r\n');
    expect(getConfigValue("toml", edit.text, ["theme"])).toBe("arc");
  });

  test("toml inserts a missing root key before the first table and removes it exactly", () => {
    const original = "# head\nmodel = 1\n\n[editor]\ncommand = \"\"\n";
    const edit = setConfigValue("toml", original, ["theme"], "arc");
    expect(edit.text).toBe('# head\nmodel = 1\n\ntheme = "arc"\n[editor]\ncommand = ""\n');
    expect(removeInserted(edit.text, edit.inserted as string)).toBe(original);
    const bare = setConfigValue("toml", "model = 1", ["theme"], "arc");
    expect(bare.text).toBe('model = 1\ntheme = "arc"\n');
    expect(removeInserted(bare.text, bare.inserted as string)).toBe("model = 1");
  });

  test("toml adds a missing table at the end or the key inside an existing table", () => {
    const noTable = 'model = "x"\n\n[mcp]\na = 1';
    const created = setConfigValue("toml", noTable, ["tui", "theme"], "arc");
    expect(created.text).toBe('model = "x"\n\n[mcp]\na = 1\n\n[tui]\ntheme = "arc"\n');
    expect(removeInserted(created.text, created.inserted as string)).toBe(noTable);
    const existing = '[tui]\nnotifications = true\n\n[other]\ntheme = "keep"\n';
    const edit = setConfigValue("toml", existing, ["tui", "theme"], "arc");
    expect(edit.text).toBe('[tui]\ntheme = "arc"\nnotifications = true\n\n[other]\ntheme = "keep"\n');
    expect(getConfigValue("toml", edit.text, ["tui", "theme"])).toBe("arc");
    expect(getConfigValue("toml", edit.text, ["other", "theme"])).toBe("keep");
  });

  test("removing an inserted line is anchored to where it was inserted", () => {
    const original = '[editor]\nsyntax_theme = "arc"\n';
    const edit = setConfigValue("toml", original, ["theme"], "arc");
    expect(edit.text).toBe('theme = "arc"\n[editor]\nsyntax_theme = "arc"\n');
    expect(removeInserted(edit.text, edit.inserted as string, edit.at)).toBe(original);
    expect(removeInserted(edit.text, edit.inserted as string)).toBeUndefined();
    expect(removeInserted(original, edit.inserted as string)).toBeUndefined();
  });

  test("an inserted table is removed with its header only when nothing else is left in it", () => {
    const original = 'model = "x"\n\n[mcp]\na = 1\n';
    const edit = setConfigValue("toml", original, ["tui", "theme"], "arc");
    const projects = '\n[projects."/x"]\ntrust_level = "trusted"\n';
    expect(removeInserted(`${edit.text}${projects}`, edit.inserted as string, edit.at)).toBe(`${original}${projects}`);
    const keyed = edit.text.replace('theme = "arc"\n', 'theme = "arc"\nnotifications = true\n');
    expect(removeInserted(keyed, edit.inserted as string, edit.at)).toBe(`${original}\n[tui]\nnotifications = true\n`);
    expect(removeInserted(edit.text, edit.inserted as string, edit.at)).toBe(original);
  });

  test.each([
    ["[tui]"],
    ["[ tui ]"],
    ['["tui"]'],
    ["['tui']"],
    ['["tui" ]'],
    ['[ "tui" ]'],
    ["  [tui]   # the tui table"],
    ['\t["tui" ]\t# quoted'],
  ])("toml recognises the table header %p, edits inside it and undoes exactly", (header) => {
    const original = `model = "x"\n\n${header}\nnotifications = true\n\n[other]\ntheme = "keep"\n`;
    const edit = setConfigValue("toml", original, ["tui", "theme"], "arc");
    expect(edit.text).toBe(`model = "x"\n\n${header}\ntheme = "arc"\nnotifications = true\n\n[other]\ntheme = "keep"\n`);
    const parsed = Bun.TOML.parse(edit.text) as { tui: { theme: string }; other: { theme: string } };
    expect(parsed.tui.theme).toBe("arc");
    expect(parsed.other.theme).toBe("keep");
    expect(removeInserted(edit.text, edit.inserted as string, edit.at)).toBe(original);
    const present = original.replace("notifications = true", `theme   =\t'dark'  # mine\nnotifications = true`);
    expect(getConfigValue("toml", present, ["tui", "theme"])).toBe("dark");
    expect(setConfigValue("toml", present, ["tui", "theme"], "arc").text).toBe(present.replace("'dark'", '"arc"'));
    expect(() => assertOnlyChanged("toml", original, edit.text, [["tui", "theme"]])).not.toThrow();
  });

  test.each([
    ['theme = "auto"\n'],
    ['"theme" = "auto"\n'],
    ["'theme' = 'auto'  # x\n"],
    ['theme="auto"# x\n'],
    ['  theme\t=\t"auto"\n'],
  ])("toml top-level key written as %p is replaced in place", (line) => {
    const original = `# head\n${line}other = 1\n\n["editor" ]\ncommand = ""\n`;
    expect(getConfigValue("toml", original, ["theme"])).toBe("auto");
    const edit = setConfigValue("toml", original, ["theme"], "arc");
    expect((Bun.TOML.parse(edit.text) as { theme: string }).theme).toBe("arc");
    expect(edit.text.replace(/theme\W*=\W*"arc"/, "").length).toBe(original.replace(/theme\W*=\W*(["'])auto\1/, "").length);
    expect(assertOnlyChanged("toml", original, edit.text, [["theme"]])).toBeUndefined();
  });

  test("toml inserts a missing top-level key before a quoted-key first table", () => {
    const original = 'other = 1\n\n["editor" ]\ncommand = ""\n';
    const edit = setConfigValue("toml", original, ["theme"], "arc");
    expect(edit.text).toBe('other = 1\n\ntheme = "arc"\n["editor" ]\ncommand = ""\n');
    expect(removeInserted(edit.text, edit.inserted as string, edit.at)).toBe(original);
  });

  test("the change check accepts JSONC and a theme-only difference and rejects anything else", () => {
    const original = '{\n  // keep\n  "a": [1, 2,],\n  "s": "x, }",\n}\n';
    const edited = setConfigValue("json", original, ["theme"], "arc").text;
    expect(() => assertOnlyChanged("json", original, edited, [["theme"]])).not.toThrow();
    expect(() => assertOnlyChanged("json", original, edited.replace('"x, }"', '"y"'), [["theme"]])).toThrow(/more than the theme key/);
    expect(() => assertOnlyChanged("json", original, '{"a": 1,, "theme": "arc"}', [["theme"]])).toThrow(/not be valid JSON/);
    expect(() => assertOnlyChanged("json", "{not json", edited, [["theme"]])).toThrow(/current config is not valid JSON/);
    expect(() => assertOnlyChanged("toml", 'a = 1\n', 'a = 1\n[tui]\n[tui]\n', [["tui", "theme"]])).toThrow(/not be valid TOML/);
    expect(() => assertOnlyChanged("toml", 'a = 1\n', 'a = 2\n[tui]\ntheme = "arc"\n', [["tui", "theme"]])).toThrow(/more than the theme key/);
    expect(() => assertOnlyChanged("toml", 'a = 1\n', 'a = 1\n[tui]\ntheme = "arc"\n', [["tui", "theme"]])).not.toThrow();
  });

  test("toml refuses layouts it cannot edit safely", () => {
    expect(() => setConfigValue("toml", 'tui.theme = "x"\n', ["tui", "theme"], "arc")).toThrow();
    expect(() => setConfigValue("toml", "tui = { theme = \"x\" }\n", ["tui", "theme"], "arc")).toThrow();
    expect(() => setConfigValue("toml", "theme = 3\n", ["theme"], "arc")).toThrow();
  });
});

describe("theme installer", () => {
  test("dry run writes nothing, not even the registry", () => {
    withFixture((fx) => {
      const before = tree(fx.root);
      const actions = installThemes(opts(fx, { dryRun: true, activate: true }));
      expect(actions.filter((action) => action.status === "created")).toHaveLength(7);
      expect(actions.filter((action) => action.status === "would-activate")).toHaveLength(4);
      expect(tree(fx.root)).toEqual(before);
      expect(existsSync(fx.registryPath)).toBe(false);
      expect(JSON.stringify(actions)).not.toContain(SECRET);
    });
  });

  test("install without activate adds only the theme files, leaves every config byte-identical and is idempotent", () => {
    withFixture((fx) => {
      const configHashes = Object.values(fx.configs).map(sha);
      const first = installThemes(opts(fx));
      expect(first.every((action) => action.status === "created")).toBe(true);
      expect(first).toHaveLength(7);
      for (const file of themeFiles(fx)) expect(existsSync(file)).toBe(true);
      expect(Object.values(fx.configs).map(sha)).toEqual(configHashes);
      expect(readdirSync(dirname(fx.configs.pi))).not.toContain("settings.json.jev-theme.bak");
      const afterFirst = tree(fx.root);
      const second = installThemes(opts(fx));
      expect(second.every((action) => action.status === "unchanged")).toBe(true);
      expect(tree(fx.root)).toEqual(afterFirst);
      const registry = JSON.parse(readFileSync(fx.registryPath, "utf8"));
      expect(Object.keys(registry.files)).toHaveLength(7);
      expect(statSync(fx.registryPath).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(first)).not.toContain(SECRET);
    });
  });

  test("never overwrites a theme file it did not create or one the user edited afterwards", () => {
    withFixture((fx) => {
      const foreign = join(fx.home, ".pi/agent/themes/arc.json");
      mkdirSync(dirname(foreign), { recursive: true });
      writeFileSync(foreign, '{"name":"mine"}\n');
      const first = installThemes(opts(fx, { targets: ["pi"] }));
      expect(first.find((action) => action.subject.endsWith("arc.json"))?.status).toBe("skipped");
      expect(readFileSync(foreign, "utf8")).toBe('{"name":"mine"}\n');
      expect(first.find((action) => action.subject.endsWith("arc-light.json"))?.status).toBe("created");
      const edited = join(fx.home, ".pi/agent/themes/arc-light.json");
      writeFileSync(edited, '{"name":"edited"}\n');
      const second = installThemes(opts(fx, { targets: ["pi"] }));
      expect(second.find((action) => action.subject.endsWith("arc-light.json"))?.note).toBe("modified since install");
      uninstallThemes(opts(fx));
      expect(readFileSync(foreign, "utf8")).toBe('{"name":"mine"}\n');
      expect(readFileSync(edited, "utf8")).toBe('{"name":"edited"}\n');
    });
  });

  test("activate changes only the active-theme key per client and uninstall restores every byte", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true }));
      const read = (target: ThemeTarget) => readFileSync(fx.configs[target], "utf8");
      expect(read("pi")).toBe(ORIGINALS.pi.replace('"omarchy-system"', '"arc"'));
      expect(read("opencode")).toBe(ORIGINALS.opencode.replace('"name": "dracula"', '"name": "arc",\n    "mode": "dark"'));
      expect(read("kimi")).toBe(ORIGINALS.kimi.replace('theme = "auto"', 'theme = "arc"'));
      expect(read("codex")).toBe(`${ORIGINALS.codex}\n[tui]\ntheme = "arc"\n`);
      for (const target of THEME_TARGETS) expect(read(target)).toContain(SECRET);
      expect(statSync(fx.configs.pi).mode & 0o777).toBe(0o640);
      expect(statSync(fx.configs.kimi).mode & 0o777).toBe(0o600);

      const again = installThemes(opts(fx, { activate: true }));
      expect(again.every((action) => action.status === "unchanged")).toBe(true);
      expect(read("pi")).toBe(ORIGINALS.pi.replace('"omarchy-system"', '"arc"'));

      const removed = uninstallThemes(opts(fx));
      expect(removed.filter((action) => action.status === "restored")).toHaveLength(4);
      expect(removed.filter((action) => action.status === "removed")).toHaveLength(7);
      for (const target of THEME_TARGETS) expect(read(target)).toBe(ORIGINALS[target]);
      for (const file of themeFiles(fx)) expect(existsSync(file)).toBe(false);
      expect(existsSync(fx.registryPath)).toBe(false);
      expect(readdirSync(dirname(fx.configs.pi))).not.toContain("settings.json.jev-theme.bak");
      expect(JSON.stringify(removed)).not.toContain(SECRET);
    });
  });

  test("--mode light activates the light variants", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, mode: "light" }));
      expect(JSON.parse(readFileSync(fx.configs.pi, "utf8")).theme).toBe("arc-light");
      const opencode = JSON.parse(readFileSync(fx.configs.opencode, "utf8"));
      expect(opencode.theme).toEqual({ name: "arc", mode: "light" });
      expect(readFileSync(fx.configs.kimi, "utf8")).toContain('theme = "arc-light"');
      expect(readFileSync(fx.configs.codex, "utf8")).toContain('theme = "arc-light"');
      uninstallThemes(opts(fx));
      for (const target of THEME_TARGETS) expect(readFileSync(fx.configs[target], "utf8")).toBe(ORIGINALS[target]);
    });
  });

  test("activating again with another mode keeps the original value for uninstall", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true }));
      installThemes(opts(fx, { activate: true, mode: "light" }));
      expect(JSON.parse(readFileSync(fx.configs.pi, "utf8")).theme).toBe("arc-light");
      expect(JSON.parse(readFileSync(fx.configs.opencode, "utf8")).theme).toEqual({ name: "arc", mode: "light" });
      const removed = uninstallThemes(opts(fx));
      expect(removed.filter((action) => action.status === "restored")).toHaveLength(4);
      for (const target of THEME_TARGETS) expect(readFileSync(fx.configs[target], "utf8")).toBe(ORIGINALS[target]);
      for (const file of themeFiles(fx)) expect(existsSync(file)).toBe(false);
    });
  });

  test("uninstall keeps the record and the theme files while the active theme cannot be restored", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["pi", "kimi"] }));
      const active = readFileSync(fx.configs.pi, "utf8");
      rmSync(fx.configs.pi);
      const first = uninstallThemes(opts(fx));
      expect(first.find((action) => action.subject.endsWith("settings.json"))?.status).toBe("skipped");
      expect(first.filter((action) => action.target === "pi" && action.status === "kept")).toHaveLength(2);
      expect(existsSync(join(fx.home, ".pi/agent/themes/arc.json"))).toBe(true);
      expect(existsSync(join(fx.home, ".kimi-code/themes/arc.json"))).toBe(false);
      expect(readFileSync(fx.configs.kimi, "utf8")).toBe(ORIGINALS.kimi);
      expect(Object.keys(JSON.parse(readFileSync(fx.registryPath, "utf8")).activations)).toHaveLength(1);
      writeFileSync(fx.configs.pi, active);
      const second = uninstallThemes(opts(fx));
      expect(second.filter((action) => action.status === "restored")).toHaveLength(1);
      expect(readFileSync(fx.configs.pi, "utf8")).toBe(ORIGINALS.pi);
      expect(existsSync(join(fx.home, ".pi/agent/themes/arc.json"))).toBe(false);
      expect(existsSync(fx.registryPath)).toBe(false);
    });
  });

  test.skipIf(process.getuid?.() === 0)("a failure in a later client keeps the earlier changes registered so uninstall can undo them", () => {
    withFixture((fx) => {
      const codexDir = dirname(fx.configs.codex);
      chmodSync(codexDir, 0o500);
      try {
        expect(() => installThemes(opts(fx, { activate: true }))).toThrow();
      } finally {
        chmodSync(codexDir, 0o700);
      }
      const registry = JSON.parse(readFileSync(fx.registryPath, "utf8"));
      expect(Object.keys(registry.files)).toHaveLength(5);
      expect(Object.keys(registry.activations)).toHaveLength(3);
      const removed = uninstallThemes(opts(fx));
      expect(removed.filter((action) => action.status === "restored")).toHaveLength(3);
      for (const target of THEME_TARGETS) expect(readFileSync(fx.configs[target], "utf8")).toBe(ORIGINALS[target]);
      expect(existsSync(fx.registryPath)).toBe(false);
    });
  });

  test("an EEXIST raised while installing is reported as is, not as a lock timeout", () => {
    withFixture((fx) => {
      rmSync(join(fx.home, ".pi/agent/themes"), { recursive: true, force: true });
      symlinkSync(join(fx.root, "missing-dir"), join(fx.home, ".pi/agent/themes"));
      let message = "";
      try {
        installThemes(opts(fx, { targets: ["pi"] }));
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("Timed out waiting for installer lock");
    });
  });

  test("uninstall restores the original when the user switched to the other Arc variant", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["pi", "kimi"] }));
      writeFileSync(fx.configs.pi, readFileSync(fx.configs.pi, "utf8").replace('"arc"', '"arc-light"'));
      writeFileSync(fx.configs.kimi, readFileSync(fx.configs.kimi, "utf8").replace('"arc"', '"arc-light"'));
      const removed = uninstallThemes(opts(fx));
      expect(removed.filter((action) => action.status === "restored")).toHaveLength(2);
      expect(readFileSync(fx.configs.pi, "utf8")).toBe(ORIGINALS.pi);
      expect(readFileSync(fx.configs.kimi, "utf8")).toBe(ORIGINALS.kimi);
      expect(existsSync(join(fx.home, ".pi/agent/themes/arc-light.json"))).toBe(false);
    });
  });

  test("uninstall keeps the record and theme files when an inserted theme key now names the other Arc variant", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["codex"] }));
      writeFileSync(fx.configs.codex, readFileSync(fx.configs.codex, "utf8").replace('theme = "arc"', 'theme = "arc-light"'));
      const before = readFileSync(fx.configs.codex, "utf8");
      const removed = uninstallThemes(opts(fx));
      expect(removed.find((action) => action.subject === realpathSync(fx.configs.codex))?.status).toBe("skipped");
      expect(removed.filter((action) => action.status === "kept")).toHaveLength(2);
      expect(readFileSync(fx.configs.codex, "utf8")).toBe(before);
      expect(existsSync(join(fx.home, ".codex/themes/arc-light.tmTheme"))).toBe(true);
      expect(existsSync(fx.registryPath)).toBe(true);
    });
  });

  test("undoing an inserted [tui] table keeps tables the client appended after it", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["codex"] }));
      const appended = '\n[projects."/x"]\ntrust_level = "trusted"\n';
      writeFileSync(fx.configs.codex, `${readFileSync(fx.configs.codex, "utf8")}${appended}`);
      installThemes(opts(fx, { activate: true, targets: ["codex"], mode: "light" }));
      expect(readFileSync(fx.configs.codex, "utf8")).toContain('theme = "arc-light"');
      const removed = uninstallThemes(opts(fx));
      expect(removed.find((action) => action.subject === realpathSync(fx.configs.codex))?.status).toBe("restored");
      expect(readFileSync(fx.configs.codex, "utf8")).toBe(`${ORIGINALS.codex}${appended}`);
      expect(existsSync(fx.registryPath)).toBe(false);
    });
  });

  test("undoing an inserted [tui] table removes only the theme line when the user added keys to it", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["codex"] }));
      writeFileSync(fx.configs.codex, `${readFileSync(fx.configs.codex, "utf8")}notifications = true\n`);
      const removed = uninstallThemes(opts(fx));
      expect(removed.find((action) => action.subject === realpathSync(fx.configs.codex))?.status).toBe("restored");
      expect(readFileSync(fx.configs.codex, "utf8")).toBe(`${ORIGINALS.codex}\n[tui]\nnotifications = true\n`);
      expect(existsSync(join(fx.home, ".codex/themes/arc.tmTheme"))).toBe(false);
    });
  });

  test("activation is skipped and the active theme left alone when the theme file belongs to someone else", () => {
    withFixture((fx) => {
      const foreign = join(fx.home, ".pi/agent/themes/arc.json");
      mkdirSync(dirname(foreign), { recursive: true });
      writeFileSync(foreign, '{"name":"mine"}\n');
      const before = sha(fx.configs.pi);
      const dry = installThemes(opts(fx, { activate: true, dryRun: true, targets: ["pi"] }));
      expect(dry.find((action) => action.subject === realpathSync(fx.configs.pi))?.status).toBe("skipped");
      const first = installThemes(opts(fx, { activate: true, targets: ["pi"] }));
      const config = first.find((action) => action.subject === realpathSync(fx.configs.pi));
      expect(config?.status).toBe("skipped");
      expect(config?.note).toContain("activation skipped, active theme left unchanged");
      expect(config?.note).toContain("arc.json");
      expect(sha(fx.configs.pi)).toBe(before);
      expect(existsSync(`${fx.configs.pi}.jev-theme.bak`)).toBe(false);
      expect(Object.keys(JSON.parse(readFileSync(fx.registryPath, "utf8")).activations)).toHaveLength(0);
      expect(readFileSync(foreign, "utf8")).toBe('{"name":"mine"}\n');
      const light = installThemes(opts(fx, { activate: true, targets: ["pi"], mode: "light" }));
      expect(light.find((action) => action.subject === realpathSync(fx.configs.pi))?.status).toBe("activated");
      expect(JSON.parse(readFileSync(fx.configs.pi, "utf8")).theme).toBe("arc-light");
    });
  });

  test("a Codex config with a quoted table header, other keys and a secret is activated and undone byte for byte", () => {
    withFixture((fx) => {
      const original = `model = "gpt-5"\napi_key = "${SECRET}"\n\n["tui" ]\nnotifications = true\n\n[mcp_servers.x]\ncommand = "echo"\n`;
      writeFileSync(fx.configs.codex, original);
      const first = installThemes(opts(fx, { activate: true, targets: ["codex"] }));
      expect(first.find((action) => action.subject === realpathSync(fx.configs.codex))?.status).toBe("activated");
      const text = readFileSync(fx.configs.codex, "utf8");
      expect(text).toBe(original.replace('["tui" ]\n', '["tui" ]\ntheme = "arc"\n'));
      const parsed = Bun.TOML.parse(text) as { api_key: string; tui: { theme: string; notifications: boolean } };
      expect(parsed.tui).toEqual({ theme: "arc", notifications: true });
      expect(parsed.api_key).toBe(SECRET);
      expect(JSON.stringify(first)).not.toContain(SECRET);
      const light = installThemes(opts(fx, { activate: true, targets: ["codex"], mode: "light" }));
      expect(light.find((action) => action.subject === realpathSync(fx.configs.codex))?.status).toBe("activated");
      expect(readFileSync(fx.configs.codex, "utf8")).toBe(original.replace('["tui" ]\n', '["tui" ]\ntheme = "arc-light"\n'));
      const removed = uninstallThemes(opts(fx));
      expect(removed.find((action) => action.subject === realpathSync(fx.configs.codex))?.status).toBe("restored");
      expect(readFileSync(fx.configs.codex, "utf8")).toBe(original);
    });
  });

  test("a Kimi tui.toml with a quoted theme key is activated and undone byte for byte", () => {
    withFixture((fx) => {
      const original = `# prefs\n"theme" = "auto" # pick\ntoken = "${SECRET}"\n\n["editor" ]\ncommand = ""\n`;
      writeFileSync(fx.configs.kimi, original);
      installThemes(opts(fx, { activate: true, targets: ["kimi"] }));
      expect(readFileSync(fx.configs.kimi, "utf8")).toBe(original.replace('"auto"', '"arc"'));
      uninstallThemes(opts(fx));
      expect(readFileSync(fx.configs.kimi, "utf8")).toBe(original);
    });
  });

  test("when the edited result would change more than the theme key nothing is written and the other clients continue", () => {
    withFixture((fx) => {
      const tricky = `description = """\n[tui]\nnote\n"""\napi_key = "${SECRET}"\n`;
      writeFileSync(fx.configs.codex, tricky);
      const before = sha(fx.configs.codex);
      const actions = installThemes(opts(fx, { activate: true }));
      const codex = actions.find((action) => action.subject === realpathSync(fx.configs.codex));
      expect(codex?.status).toBe("failed");
      expect(codex?.note).toContain("activation failed");
      expect(codex?.note).toContain("more than the theme key");
      expect(JSON.stringify(actions)).not.toContain(SECRET);
      expect(sha(fx.configs.codex)).toBe(before);
      expect(existsSync(`${fx.configs.codex}.jev-theme.bak`)).toBe(false);
      expect(actions.filter((action) => action.status === "activated")).toHaveLength(3);
      const registry = JSON.parse(readFileSync(fx.registryPath, "utf8"));
      expect(Object.keys(registry.activations)).toHaveLength(3);
      expect(installThemes(opts(fx, { activate: true, dryRun: true, targets: ["codex"] })).find((action) => action.status === "failed")).toBeDefined();
    });
  });

  test("uninstall writes nothing and keeps the record when the current config no longer parses", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["codex"] }));
      writeFileSync(fx.configs.codex, `${readFileSync(fx.configs.codex, "utf8")}= = =\n`);
      const before = sha(fx.configs.codex);
      const removed = uninstallThemes(opts(fx));
      const config = removed.find((action) => action.subject === realpathSync(fx.configs.codex));
      expect(config?.status).toBe("failed");
      expect(config?.note).toContain("restore failed");
      expect(sha(fx.configs.codex)).toBe(before);
      expect(existsSync(join(fx.home, ".codex/themes/arc.tmTheme"))).toBe(true);
      expect(Object.keys(JSON.parse(readFileSync(fx.registryPath, "utf8")).activations)).toHaveLength(1);
    });
  });

  test("a registered theme path that is no longer a regular file is kept, not reported as removed", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { targets: ["kimi"] }));
      const path = join(fx.home, ".kimi-code/themes/arc.json");
      rmSync(path);
      mkdirSync(path);
      const removed = uninstallThemes(opts(fx));
      const action = removed.find((entry) => entry.subject.endsWith("/arc.json"));
      expect(action?.status).toBe("kept");
      expect(action?.note).toBe("not a regular file");
      expect(statSync(path).isDirectory()).toBe(true);
    });
  });

  test("uninstall leaves a theme key alone when the user changed it after activation", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["pi", "kimi"] }));
      writeFileSync(fx.configs.pi, readFileSync(fx.configs.pi, "utf8").replace('"arc"', '"tokyo"'));
      const actions = uninstallThemes(opts(fx));
      const pi = actions.find((action) => action.subject === realpathSync(fx.configs.pi));
      expect(pi?.status).toBe("kept");
      expect(JSON.parse(readFileSync(fx.configs.pi, "utf8")).theme).toBe("tokyo");
      expect(readFileSync(fx.configs.kimi, "utf8")).toBe(ORIGINALS.kimi);
      expect(existsSync(`${fx.configs.pi}.jev-theme.bak`)).toBe(true);
    });
  });

  test("a client directory that does not exist is skipped by default and created when targeted explicitly", () => {
    const root = mkdtempSync(join(tmpdir(), "theme-install-empty-"));
    try {
      const env = { HOME: join(root, "home") };
      mkdirSync(env.HOME, { recursive: true });
      const registryPath = join(root, "state", "themes.json");
      const skipped = installThemes({ env, registryPath });
      expect(skipped.every((action) => action.status === "skipped")).toBe(true);
      expect(existsSync(join(env.HOME, ".pi"))).toBe(false);
      const explicit = installThemes({ env, registryPath, targets: ["pi"], activate: true });
      expect(explicit.map((action) => action.status)).toEqual(["created", "created", "skipped"]);
      expect(existsSync(join(env.HOME, ".pi/agent/settings.json"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("unsupported config layouts are skipped without touching the file", () => {
    withFixture((fx) => {
      writeFileSync(fx.configs.codex, 'tui.theme = "x"\napi_key = "secret"\n');
      const before = sha(fx.configs.codex);
      const actions = installThemes(opts(fx, { activate: true, targets: ["codex"] }));
      const config = actions.find((action) => action.subject === realpathSync(fx.configs.codex));
      expect(config?.status).toBe("skipped");
      expect(config?.note).toContain("unsupported config layout");
      expect(sha(fx.configs.codex)).toBe(before);
    });
  });

  test("symlinked account directories resolve to one target and are written once", () => {
    withFixture((fx) => {
      const shared = join(fx.root, "shared-themes");
      mkdirSync(shared, { recursive: true });
      const accountA = join(fx.root, "acct-a");
      const accountB = join(fx.root, "acct-b");
      for (const account of [accountA, accountB]) {
        mkdirSync(account, { recursive: true });
        symlinkSync(shared, join(account, "themes"));
        writeFileSync(join(account, "settings.json"), ORIGINALS.pi);
      }
      const realSettings = join(fx.root, "real-settings.json");
      writeFileSync(realSettings, ORIGINALS.pi);
      rmSync(join(accountB, "settings.json"));
      symlinkSync(realSettings, join(accountB, "settings.json"));

      const first = installThemes({ ...opts(fx), env: { HOME: fx.home, PI_CODING_AGENT_DIR: accountA }, targets: ["pi"], activate: true });
      expect(first.filter((action) => action.status === "created")).toHaveLength(2);
      const second = installThemes({ ...opts(fx), env: { HOME: fx.home, PI_CODING_AGENT_DIR: accountB }, targets: ["pi"], activate: true });
      expect(second.filter((action) => action.status === "unchanged").length).toBeGreaterThanOrEqual(2);
      expect(second.some((action) => action.status === "created")).toBe(false);
      expect(readdirSync(shared).sort()).toEqual(["arc-light.json", "arc.json"]);
      expect(Object.keys(JSON.parse(readFileSync(fx.registryPath, "utf8")).files).sort()).toEqual(
        [join(realpathSync(shared), "arc-light.json"), join(realpathSync(shared), "arc.json")].sort(),
      );
      expect(JSON.parse(readFileSync(realSettings, "utf8")).theme).toBe("arc");
      expect(readFileSync(realSettings, "utf8")).toBe(ORIGINALS.pi.replace('"omarchy-system"', '"arc"'));
      expect(lstatSync(join(accountB, "settings.json")).isSymbolicLink()).toBe(true);
      for (const dir of [fx.root, shared, accountA, accountB, dirname(fx.registryPath)]) {
        expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      }

      uninstallThemes(opts(fx, { env: { HOME: fx.home, PI_CODING_AGENT_DIR: accountB } }));
      expect(readdirSync(shared)).toEqual([]);
      expect(readFileSync(realSettings, "utf8")).toBe(ORIGINALS.pi);
      expect(readFileSync(join(accountA, "settings.json"), "utf8")).toBe(ORIGINALS.pi);
      expect(lstatSync(join(accountB, "settings.json")).isSymbolicLink()).toBe(true);
    });
  });

  test("status reports installed files, activation, and the clients without theme support", () => {
    withFixture((fx) => {
      installThemes(opts(fx, { activate: true, targets: ["pi", "opencode"] }));
      const statuses = themeStatus(opts(fx));
      const pi = statuses.find((status) => status.target === "pi");
      expect(pi?.activation).toBe("active");
      expect(pi?.current).toBe("arc");
      expect(pi?.files.map((file) => file.state)).toEqual(["installed", "installed"]);
      expect(statuses.find((status) => status.target === "kimi")?.activation).toBe("inactive");
      expect(statuses.find((status) => status.target === "kimi")?.files.map((file) => file.state)).toEqual(["missing", "missing"]);
      expect([...UNSUPPORTED_THEME_CLIENTS]).toEqual(["kiro", "antigravity"]);
      writeFileSync(join(fx.home, ".pi/agent/themes/arc.json"), "{}");
      expect(themeStatus(opts(fx)).find((status) => status.target === "pi")?.files[0].state).toBe("modified");
    });
  });
});

describe("herdr-jev theme CLI", () => {
  function runTheme(fx: Fixture, args: string[]) {
    const env = { ...process.env, HOME: fx.home, HERDR_JEV_STATE_DIR: join(fx.root, "state") } as Record<string, string | undefined>;
    for (const key of ["XDG_CONFIG_HOME", "PI_CODING_AGENT_DIR", "KIMI_CODE_HOME", "CODEX_HOME"]) delete env[key];
    return spawnSync("bun", [join(REPO_DIR, "bin/herdr-jev.js"), "theme", ...args], { env, encoding: "utf8" });
  }

  test("install, status and uninstall run end to end without printing config contents", () => {
    withFixture((fx) => {
      const dry = runTheme(fx, ["install", "--target", "pi,kimi", "--activate", "--dry-run"]);
      expect(dry.status).toBe(0);
      expect(dry.stdout).toContain("[pi] created");
      expect(dry.stdout).toContain("[kimi] would-activate");
      expect(existsSync(join(fx.home, ".pi/agent/themes"))).toBe(false);

      const installed = runTheme(fx, ["install", "--activate", "--mode", "light"]);
      expect(installed.status).toBe(0);
      expect(installed.stdout.match(/activated/g)).toHaveLength(4);
      expect(`${installed.stdout}${installed.stderr}`).not.toContain(SECRET);

      const status = runTheme(fx, ["status"]);
      expect(status.status).toBe(0);
      expect(status.stdout).toContain("[pi] client present, theme active (current: arc-light)");
      expect(status.stdout).toContain("[kiro] no custom theme support");
      expect(status.stdout).toContain("[antigravity] no custom theme support");
      expect(JSON.parse(runTheme(fx, ["status", "--json"]).stdout).unsupported).toEqual(["kiro", "antigravity"]);

      const removed = runTheme(fx, ["uninstall"]);
      expect(removed.status).toBe(0);
      expect(removed.stdout.match(/restored/g)).toHaveLength(4);
      for (const target of THEME_TARGETS) expect(readFileSync(fx.configs[target], "utf8")).toBe(ORIGINALS[target]);
    });
  });

  test("a failed activation exits with status 1 and names the reason without printing the config", () => {
    withFixture((fx) => {
      writeFileSync(fx.configs.codex, `description = """\n[tui]\nnote\n"""\napi_key = "${SECRET}"\n`);
      const before = sha(fx.configs.codex);
      const run = runTheme(fx, ["install", "--target", "codex", "--activate"]);
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("[codex] failed");
      expect(run.stdout).toContain("activation failed");
      expect(`${run.stdout}${run.stderr}`).not.toContain(SECRET);
      expect(sha(fx.configs.codex)).toBe(before);
    });
  });

  test("rejects unknown targets and modes, naming the clients without theme support", () => {
    withFixture((fx) => {
      const before = tree(fx.root);
      const target = runTheme(fx, ["install", "--target", "kiro"]);
      expect(target.status).toBe(1);
      expect(target.stderr).toContain("kiro and antigravity have no custom theme support");
      const mode = runTheme(fx, ["install", "--mode", "sepia"]);
      expect(mode.status).toBe(1);
      expect(mode.stderr).toContain("Unsupported theme mode");
      expect(tree(fx.root)).toEqual(before);
    });
  });
});
