# Arc themes for other agent CLIs

`herdr-jev theme` writes the Arc skin palette (the 18 dark/light tokens in `claude-plugin/hooks/arc-palette.ts`, the single source) as a native theme for the other agent CLIs. The generator holds no color of its own: every theme file is rendered from that palette.

```bash
herdr-jev theme install [--target pi,opencode,kimi,codex] [--mode dark|light] [--activate] [--dry-run]
herdr-jev theme status [--json]
herdr-jev theme uninstall [--target <list>] [--dry-run]
```

Without `--target`, install covers every client whose config directory exists.

## Clients

| Client | Theme files | Active-theme key (set only with `--activate`) | Confirmed against |
|---|---|---|---|
| Pi 1.7.0 | `<agent-dir>/themes/arc.json`, `arc-light.json` (strict schema: `vars`, 51 `colors`, `export`) | `theme` in `<agent-dir>/settings.json` (`<agent-dir>` is `PI_CODING_AGENT_DIR`, default `~/.pi/agent`) | `docs/themes.md` and `theme-schema.js` of the installed package |
| OpenCode 2.2.5 | `$XDG_CONFIG_HOME/opencode/themes/arc.json` (default `~/.config/opencode`) (V1 `defs` + `theme`, dark and light variants in one file) | `theme.name` and `theme.mode` in `cli.json` of the same directory | built-in V1 theme extracted from the binary, OpenCode CLI theme docs |
| Kimi Code 2.10.1 | `<KIMI_CODE_HOME>/themes/arc.json`, `arc-light.json` (`name`, `displayName`, `base`, 19 `colors`) | `theme` in `<KIMI_CODE_HOME>/tui.toml` (`KIMI_CODE_HOME`, default `~/.kimi-code`) | built-in palette and `custom-theme` skill embedded in the binary |
| Codex 0.178.0 | `<CODEX_HOME>/themes/arc.tmTheme`, `arc-light.tmTheme` (syntax highlighting only) | `[tui] theme` in `<CODEX_HOME>/config.toml` (`CODEX_HOME`, default `~/.codex`) | Codex TUI source (`highlight.rs`) and binary strings |
| Kiro, Antigravity | none | none | `theme status` lists them as having no custom theme support |

`--mode` selects the variant that `--activate` selects. OpenCode keeps both variants in one `arc` theme, so `--mode` sets `theme.mode`.

## Safety

- Without `--activate` it only adds theme files, never overwrites a file it did not create, and never touches a client config.
- With `--activate` it changes only the active-theme key (and skips a client whose config file does not exist yet, or whose active theme file already existed and was not created by herdr-jev, saying so in the output), keeps the previous value, and edits the single line or member in place so every other byte (keys, comments, credentials, indentation, file mode) is unchanged.
- Created files, previous values and a `<config>.jev-theme.bak` copy are recorded in `<stateDir>/themes.json`. `uninstall` restores the key when it still holds the value install set or the other Arc variant, and removes only files whose content still matches what install wrote. A `[tui]` table that install had to add to a TOML config loses only its `theme` line, and the header too when nothing else is left in it. If the user switched to a different theme, that key is left alone (each key is handled on its own: for OpenCode, `theme.mode` is still restored when only `theme.name` was changed), the files are removed and the `.jev-theme.bak` copy is kept (the result names it). If a config cannot be restored (missing, unsupported layout, or an inserted key that now names the other Arc variant) it keeps the record and that client's theme files so the command can be run again.
- Before writing a config (install or uninstall) the result is parsed (TOML with the runtime parser, JSON/JSONC) and compared with the parsed original: it must be valid and differ only in the theme key. Otherwise nothing is written for that client, the output says `failed` with the reason (`activation failed` or `restore failed`, never the config content), the other clients continue, and the command exits with status 1.
- Install is idempotent, `--dry-run` writes nothing (not even the registry), writes are atomic, and symlinked themes directories or configs (for example shared account directories) resolve to one real target that is written once.

## Mapping

Arc tokens map to client roles as below. Roles that the client has but Arc has no token for (syntax and Markdown) reuse the nearest token by purpose: keywords and links take `accent`, strings and inserted text `diffAddText`, numbers, types and inline code `warning`, comments and punctuation `textMuted`, variables and operators `textSecondary`, functions `textPrimary`. Border and faint tokens are used only for decoration, never for text. Tokens with no role in a client are skipped there: Kimi has no background roles, and Codex themes color syntax plus the `@background`, `@foreground`, `@caret`, `@selection` and `@lineHighlight` globals only.

| Arc token | Pi | OpenCode | Kimi | Codex |
|---|---|---|---|---|
| `surface0` | `export.pageBg` | `background` | - | `@background` |
| `surface1` | `toolPendingBg`, `customMessageBg`, `export.cardBg` | `backgroundPanel`, `diffContextBg` | - | - |
| `surface2` | `userMessageBg`, `export.infoBg` | `backgroundElement` | - | `@lineHighlight` |
| `surface3` | `selectedBg` | - | - | `@selection` |
| `border` | `borderMuted` | `border` | - | - |
| `borderSubtle` | - | `borderSubtle` | - | - |
| `textPrimary` | `text`, `userMessageText`, `toolTitle`, `syntaxFunction` | `text`, `markdownText`, `markdownStrong`, `syntaxFunction` | `text`, `textStrong` | `@foreground`, `entity.name.function, support.function` |
| `textSecondary` | `muted`, `customMessageText`, `toolOutput`, `mdCodeBlock`, `syntaxVariable`, `syntaxOperator`, `thinkingLow` | `secondary`, `markdownEmph`, `markdownImageText`, `markdownCodeBlock`, `syntaxVariable`, `syntaxOperator` | `textDim` | `variable, variable.parameter`, `keyword.operator` |
| `textMuted` | `dim`, `thinkingText`, `mdLinkUrl`, `mdQuote`, `toolDiffContext`, `syntaxComment`, `syntaxPunctuation`, `thinkingMinimal` | `textMuted`, `diffContext`, `diffHunkHeader`, `diffLineNumber`, `markdownBlockQuote`, `syntaxComment`, `syntaxPunctuation` | `textMuted`, `diffGutter`, `diffMeta` | `comment`, `punctuation` |
| `textFaint` | `border`, `mdCodeBlockBorder`, `mdQuoteBorder`, `mdHr`, `thinkingOff` | `markdownHorizontalRule` | `border` | - |
| `accent` | `accent`, `borderAccent`, `customMessageLabel`, `mdHeading`, `mdLink`, `mdListBullet`, `syntaxKeyword`, `thinkingMedium` | `primary`, `accent`, `info`, `borderActive`, `markdownHeading`, `markdownLink`, `markdownLinkText`, `markdownListItem`, `markdownListEnumeration`, `markdownImage`, `syntaxKeyword` | `primary`, `accent`, `shellMode` | `@caret`, `keyword, storage`, `markup.heading`, `markup.underline.link` |
| `success` | `success`, `bashMode` | `success` | `success` | - |
| `warning` | `warning`, `mdCode`, `syntaxNumber`, `syntaxType`, `thinkingHigh` | `warning`, `markdownCode`, `syntaxNumber`, `syntaxType` | `warning`, `borderFocus`, `roleUser` | `constant.numeric`, `constant.language, constant.character, constant.other`, `entity.name.type, entity.name.class, support.type, support.class`, `markup.inline.raw` |
| `danger` | `error`, `thinkingXhigh` | `error` | `error` | `invalid` |
| `diffAddText` | `toolDiffAdded`, `syntaxString` | `diffAdded`, `diffHighlightAdded`, `syntaxString` | `diffAdded`, `diffAddedStrong` | `string`, `markup.inserted` |
| `diffDelText` | `toolDiffRemoved` | `diffRemoved`, `diffHighlightRemoved` | `diffRemoved`, `diffRemovedStrong` | `markup.deleted` |
| `diffAddBg` | `toolSuccessBg` | `diffAddedBg`, `diffAddedLineNumberBg` | - | - |
| `diffDelBg` | `toolErrorBg` | `diffRemovedBg`, `diffRemovedLineNumberBg` | - | - |
