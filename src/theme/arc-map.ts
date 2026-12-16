import { ARC_PALETTES, type ArcPalette, type ArcPaletteMode } from "../../claude-plugin/hooks/arc-palette.js";

export const THEME_TARGETS = ["pi", "opencode", "kimi", "codex"] as const;
export type ThemeTarget = (typeof THEME_TARGETS)[number];
export type ArcToken = keyof ArcPalette;
export type { ArcPaletteMode };

export interface ThemeFile {
  name: string;
  fileName: string;
  content: string;
}

type RoleMap = Record<ThemeTarget, readonly string[]>;

export const ARC_ROLE_MAP: Readonly<Record<ArcToken, RoleMap>> = {
  surface0: {
    pi: ["export.pageBg"],
    opencode: ["background"],
    kimi: [],
    codex: ["@background"],
  },
  surface1: {
    pi: ["toolPendingBg", "customMessageBg", "export.cardBg"],
    opencode: ["backgroundPanel", "diffContextBg"],
    kimi: [],
    codex: [],
  },
  surface2: {
    pi: ["userMessageBg", "export.infoBg"],
    opencode: ["backgroundElement"],
    kimi: [],
    codex: ["@lineHighlight"],
  },
  surface3: {
    pi: ["selectedBg"],
    opencode: [],
    kimi: [],
    codex: ["@selection"],
  },
  border: {
    pi: ["borderMuted"],
    opencode: ["border"],
    kimi: [],
    codex: [],
  },
  borderSubtle: {
    pi: [],
    opencode: ["borderSubtle"],
    kimi: [],
    codex: [],
  },
  textPrimary: {
    pi: ["text", "userMessageText", "toolTitle", "syntaxFunction"],
    opencode: ["text", "markdownText", "markdownStrong", "syntaxFunction"],
    kimi: ["text", "textStrong"],
    codex: ["@foreground", "entity.name.function, support.function"],
  },
  textSecondary: {
    pi: ["muted", "customMessageText", "toolOutput", "mdCodeBlock", "syntaxVariable", "syntaxOperator", "thinkingLow"],
    opencode: ["secondary", "markdownEmph", "markdownImageText", "markdownCodeBlock", "syntaxVariable", "syntaxOperator"],
    kimi: ["textDim"],
    codex: ["variable, variable.parameter", "keyword.operator"],
  },
  textMuted: {
    pi: ["dim", "thinkingText", "mdLinkUrl", "mdQuote", "toolDiffContext", "syntaxComment", "syntaxPunctuation", "thinkingMinimal"],
    opencode: ["textMuted", "diffContext", "diffHunkHeader", "diffLineNumber", "markdownBlockQuote", "syntaxComment", "syntaxPunctuation"],
    kimi: ["textMuted", "diffGutter", "diffMeta"],
    codex: ["comment", "punctuation"],
  },
  textFaint: {
    pi: ["border", "mdCodeBlockBorder", "mdQuoteBorder", "mdHr", "thinkingOff"],
    opencode: ["markdownHorizontalRule"],
    kimi: ["border"],
    codex: [],
  },
  accent: {
    pi: ["accent", "borderAccent", "customMessageLabel", "mdHeading", "mdLink", "mdListBullet", "syntaxKeyword", "thinkingMedium"],
    opencode: [
      "primary",
      "accent",
      "info",
      "borderActive",
      "markdownHeading",
      "markdownLink",
      "markdownLinkText",
      "markdownListItem",
      "markdownListEnumeration",
      "markdownImage",
      "syntaxKeyword",
    ],
    kimi: ["primary", "accent", "shellMode"],
    codex: ["@caret", "keyword, storage", "markup.heading", "markup.underline.link"],
  },
  success: {
    pi: ["success", "bashMode"],
    opencode: ["success"],
    kimi: ["success"],
    codex: [],
  },
  warning: {
    pi: ["warning", "mdCode", "syntaxNumber", "syntaxType", "thinkingHigh"],
    opencode: ["warning", "markdownCode", "syntaxNumber", "syntaxType"],
    kimi: ["warning", "borderFocus", "roleUser"],
    codex: ["constant.numeric", "constant.language, constant.character, constant.other", "entity.name.type, entity.name.class, support.type, support.class", "markup.inline.raw"],
  },
  danger: {
    pi: ["error", "thinkingXhigh"],
    opencode: ["error"],
    kimi: ["error"],
    codex: ["invalid"],
  },
  diffAddText: {
    pi: ["toolDiffAdded", "syntaxString"],
    opencode: ["diffAdded", "diffHighlightAdded", "syntaxString"],
    kimi: ["diffAdded", "diffAddedStrong"],
    codex: ["string", "markup.inserted"],
  },
  diffDelText: {
    pi: ["toolDiffRemoved"],
    opencode: ["diffRemoved", "diffHighlightRemoved"],
    kimi: ["diffRemoved", "diffRemovedStrong"],
    codex: ["markup.deleted"],
  },
  diffAddBg: {
    pi: ["toolSuccessBg"],
    opencode: ["diffAddedBg", "diffAddedLineNumberBg"],
    kimi: [],
    codex: [],
  },
  diffDelBg: {
    pi: ["toolErrorBg"],
    opencode: ["diffRemovedBg", "diffRemovedLineNumberBg"],
    kimi: [],
    codex: [],
  },
};

const TOKENS = Object.keys(ARC_ROLE_MAP) as ArcToken[];

export function themeName(mode: ArcPaletteMode): string {
  return mode === "light" ? "arc-light" : "arc";
}

export function activeThemeName(target: ThemeTarget, mode: ArcPaletteMode): string {
  return target === "opencode" ? "arc" : themeName(mode);
}

export function rolesFor(target: ThemeTarget): Array<{ role: string; token: ArcToken }> {
  return TOKENS.flatMap((token) => ARC_ROLE_MAP[token][target].map((role) => ({ role, token })));
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function piTheme(mode: ArcPaletteMode): ThemeFile {
  const palette = ARC_PALETTES[mode];
  const colors: Record<string, string> = {};
  const exported: Record<string, string> = {};
  const used = new Set<ArcToken>();
  for (const { role, token } of rolesFor("pi")) {
    used.add(token);
    if (role.startsWith("export.")) exported[role.slice("export.".length)] = token;
    else colors[role] = token;
  }
  const name = themeName(mode);
  const vars = Object.fromEntries([...used].map((token) => [token, palette[token]]));
  return {
    name,
    fileName: `${name}.json`,
    content: json({ $schema: "https://pi.dev/schemas/theme.schema.json", name, appearance: mode, vars, colors, export: exported }),
  };
}

function capitalize(token: string): string {
  return token[0].toUpperCase() + token.slice(1);
}

function opencodeTheme(): ThemeFile {
  const roles = rolesFor("opencode");
  const defs: Record<string, string> = {};
  const theme: Record<string, { dark: string; light: string }> = {};
  for (const { role, token } of roles) {
    for (const mode of ["dark", "light"] as const) defs[`${mode}${capitalize(token)}`] = ARC_PALETTES[mode][token];
    theme[role] = { dark: `dark${capitalize(token)}`, light: `light${capitalize(token)}` };
  }
  return {
    name: "arc",
    fileName: "arc.json",
    content: json({ $schema: "https://opencode.ai/theme.json", defs, theme }),
  };
}

function kimiTheme(mode: ArcPaletteMode): ThemeFile {
  const name = themeName(mode);
  const colors = Object.fromEntries(rolesFor("kimi").map(({ role, token }) => [role, ARC_PALETTES[mode][token]]));
  return {
    name,
    fileName: `${name}.json`,
    content: json({ name, displayName: mode === "light" ? "Arc Light" : "Arc", base: mode, colors }),
  };
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function codexTheme(mode: ArcPaletteMode): ThemeFile {
  const palette = ARC_PALETTES[mode];
  const name = themeName(mode);
  const roles = rolesFor("codex");
  const dict = (entries: Array<[string, string]>, pad: string) =>
    entries.map(([key, value]) => `${pad}<key>${key}</key>\n${pad}<string>${xml(value)}</string>`).join("\n");
  const globals = roles.filter(({ role }) => role.startsWith("@")).map(({ role, token }): [string, string] => [role.slice(1), palette[token]]);
  const rules = roles
    .filter(({ role }) => !role.startsWith("@"))
    .map(
      ({ role, token }) =>
        `    <dict>\n${dict([["name", role]], "      ")}\n      <key>scope</key>\n      <string>${xml(role)}</string>\n      <key>settings</key>\n      <dict>\n${dict([["foreground", palette[token]]], "        ")}\n      </dict>\n    </dict>`,
    );
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>name</key>\n  <string>${mode === "light" ? "Arc Light" : "Arc"}</string>`,
    "  <key>settings</key>",
    "  <array>",
    `    <dict>\n      <key>settings</key>\n      <dict>\n${dict(globals, "        ")}\n      </dict>\n    </dict>`,
    ...rules,
    "  </array>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
  return { name, fileName: `${name}.tmTheme`, content };
}

export function renderThemeFiles(target: ThemeTarget): ThemeFile[] {
  if (target === "opencode") return [opencodeTheme()];
  if (target === "pi") return [piTheme("dark"), piTheme("light")];
  if (target === "kimi") return [kimiTheme("dark"), kimiTheme("light")];
  return [codexTheme("dark"), codexTheme("light")];
}
