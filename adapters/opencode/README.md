# OpenCode V2 Native Adapter for Herdr-Jev

This plugin integrates OpenCode v2.2.5+ with the shared Herdr-Jev telemetry and HUD state directory.

## Install

```bash
herdr-jev adapter install opencode --dry-run
herdr-jev adapter install opencode
```

The installer copies `adapters/opencode/herdr-jev.js` to `~/.config/opencode/plugins/herdr-jev.js` and backs up any pre-existing plugin file to `~/.config/opencode/plugins/herdr-jev.js.bak`.

## Behavior

- Implements the OpenCode v2.2.5 server plugin contract (`id`, `server`, `setup`, and hooks `chat.message`, `tool.execute.before`, `tool.execute.after`, `event`).
- Appends session lifecycle, tool activity, and redacted verification receipts (`test`, `lint`, `build`) to `$HERDR_JEV_STATE_DIR/runs/opencode-<session>/events.jsonl` (defaulting to `~/.local/state/herdr-jev/runs/opencode-<session>/events.jsonl`).
- Redacts secrets from recorded commands and output summaries before writing to disk.
- Emits concise, secret-redacted OpenCode TUI toasts via `client.tui.showToast` on high-signal events (verification failure as `error`, failover/retry as `warning`, and clean run completion as `success`) with per-session debouncing.
- Runs fail-open and non-blocking so adapter or TUI errors never interrupt OpenCode tool execution.
