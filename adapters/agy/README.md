# Antigravity (`agy`) Hook Adapter for Herdr-Jev

This zero-dependency Node/Bun hook script feeds Antigravity CLI (`agy` 1.5.30+) lifecycle events, tool execution summaries, verification receipts, and real transcript token usage into the shared Herdr-Jev state directory.

## Install

```bash
herdr-jev adapter install agy --dry-run
herdr-jev adapter install agy
```

The installer merges a named `"herdr-jev"` entry into `~/.gemini/config/hooks.json` (or `$GEMINI_CONFIG_DIR/hooks.json`), preserving existing sibling hooks (such as `herdr`, `hooks`, and `orca-status`) and creating a `.bak` backup before modifying the file.

Only the 6 valid `agy` 1.5.30 lifecycle events are registered:

- `SessionStart` (flat handler list)
- `PreToolUse` (grouped with `matcher: "*"`)
- `PostToolUse` (grouped with `matcher: "*"`)
- `PreInvocation` (flat handler list)
- `PostInvocation` (flat handler list)
- `Stop` (flat handler list)

## State Directory Resolution

Events are written atomically to `<stateDir>/runs/agy-<conversationId>/events.jsonl` using the first available source:

1. `HERDR_JEV_STATE_DIR`
2. `HERDR_PLUGIN_STATE_DIR` (when `HERDR_PLUGIN_ID` is unset or `"herdr-jev"`)
3. `<configHome>/herdr-jev/tool-env.json` (reads `HERDR_JEV_STATE_DIR` or `tools["herdr-jev"].stateDir`)
4. `$AI_HARNESS_GENERATED_DIR/tool-env.json` (when explicitly set)
5. `$XDG_STATE_HOME/herdr-jev` (unless inside an isolated account directory)
6. `<home>/.local/share/ai-harness/generated/tool-env.json` (when `XDG_STATE_HOME` is unset)
7. Real OS user home fallback (`os.userInfo().homedir`) when `HOME` or `XDG_STATE_HOME` points inside `.../ai-harness/accounts/...`
8. `<home>/.local/state/herdr-jev`

## Behavior & Security

- **Fail-open protojson contract**: Always prints `{}` to `stdout` and exits `0`, even on malformed stdin, symlink refusal, or write errors.
- **Cross-process locking & rotation**: Uses `acquireFileLock` with ownership renewal before atomic rename and rotates logs from 2MB down to the latest 1MB on newline boundaries.
- **Strict permissions**: Creates run directories with `0700` and writes `events.jsonl` with `0600`, refusing symlinks.
- **Secret redaction & summaries**: Strips ANSI sequences, redacts credentials/tokens, never stores raw user prompts or file bodies, and caps tool summaries at 160 characters.
- **Real usage telemetry**: On `PostInvocation` and `Stop`, safely tails up to 64KB of `transcriptPath` (refusing symlinks) and records `usage` events deduplicated by `stepIndex` (or token tuple) when positive numeric counts are present.
