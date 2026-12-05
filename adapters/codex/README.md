# Codex CLI Headless Hook Emitter for Herdr-Jev

This zero-dependency Node/Bun hook script feeds Codex CLI lifecycle and tool verification events into the shared Herdr-Jev state directory so Codex runs light up automatically in Herdr Sidebar, Jev Radar, HUD, StatusLine, and Office while Codex chat stays cleanly inline.

## Setup (`~/.codex/hooks.json`)

Add `adapters/codex/herdr-jev-hook.js` to `~/.codex/hooks.json` (replace `<herdr-jev-dir>` with your checkout path):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "node <herdr-jev-dir>/adapters/codex/herdr-jev-hook.js" }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "node <herdr-jev-dir>/adapters/codex/herdr-jev-hook.js" }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          { "type": "command", "command": "node <herdr-jev-dir>/adapters/codex/herdr-jev-hook.js" }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": ".*",
        "hooks": [
          { "type": "command", "command": "node <herdr-jev-dir>/adapters/codex/herdr-jev-hook.js" }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "matcher": ".*",
        "hooks": [
          { "type": "command", "command": "node <herdr-jev-dir>/adapters/codex/herdr-jev-hook.js" }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node <herdr-jev-dir>/adapters/codex/herdr-jev-hook.js" }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          { "type": "command", "command": "node <herdr-jev-dir>/adapters/codex/herdr-jev-hook.js" }
        ]
      }
    ]
  }
}
```

## Behavior & Security

- **Zero dependencies**: Runs with standard Node.js or Bun (`node` or `bun`).
- **Normalized state output**: Atomically writes JSONL events to `$HERDR_JEV_STATE_DIR/runs/codex-<session>/events.jsonl` (falling back to `$XDG_STATE_HOME/herdr-jev/runs/...`, then `~/.local/state/herdr-jev/runs/...`).
- **Strict permissions**: Creates run directories with `0700` and writes `events.jsonl` atomically with `0600`, refusing symlinks.
- **ANSI stripping & secret redaction**: Strips terminal escape codes and redacts API keys, tokens, JWTs, PEM blocks, Bearer/Basic credentials, and URL userinfo before writing.
- **Verification receipts**: Automatically classifies `test`, `lint`, and `build` shell commands from `PostToolUse` into normalized `receipt` entries consumed by `herdr-jev hud` and companion views.
- **Fail-open**: Invalid, empty, or oversized stdin and unwritable state paths exit `0` silently so Codex execution is never interrupted.
