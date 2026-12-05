# Herdr-Jev

**Your everyday decision ally across AI coding harnesses:** ~250ms semantic triage, automatic 4-tier and cross-harness delegation, live quota failover, daily model auto-sync, silent safety guardrails, and an always-visible calm side pane.

<p align="center">
  <img src="docs/screenshots/claude-jev-pane.png" alt="Claude Code /jev docked side pane with sticky TabBar, live badges, compact 2-line agent rows, pinned route indicator, and clickable TurnCard" width="760" />
</p>

---

## Why Herdr-Jev?

Working across Claude Code, Codex, Antigravity (`agy`), Kimi, and OpenCode shouldn't mean babysitting models, hitting silent quota walls, or losing track of parallel subagents. Herdr-Jev stays quiet until it matters, organized around three pillars:

1. **Automatic 4-tier & cross-harness delegation** — TypeSafe Jev System One triages each task in ~250ms (with a 0ms local heuristic fallback when offline), picks the right tier (`Advisor`, `Reviewer`, `Implementer`, `Bulk`) and reasoning effort, delegates across harnesses when configured, and cascades automatically if a model hits quota limits. Non-reviewer workers default to YOLO / never-ask mode (`HERDR_JEV_BYPASS=1`) across all 5 harnesses (`claude`, `codex`, `antigravity`, `kimi`, `opencode --auto`; set `HERDR_JEV_BYPASS=0` to require interactive approval), while read-only reviewers are strictly prevented from receiving write-bypass flags.
2. **Always-visible calm side pane** — The docked `/jev` pane in Claude Code and the Herdr Radar/HUD companion views keep active workers, real progress bars, quota health, and verification receipts visible in one glance without cluttering your chat. Swarms over 6 workers automatically switch into a compact multi-column Braille Swarm Grid (toggle anytime with `g`).
3. **Silent safety guardrails** — Deterministic rules block committed secrets and attribution leaks, warn when a response claims passing tests without fresh evidence, and gate pull requests behind independent read-only reviews.

---

## 3-Step Quick Start

```bash
# 1. Install dependencies, build the global CLI, link the Herdr plugin, and register skills
./scripts/install.sh

# 2. Create your local environment config (add TYPESAFE_API_KEY, or leave empty for 0ms local fallback)
cp .env.example .env

# 3. Detect installed harnesses, install the Arc-calm statusline, sync local models, and schedule daily sync
herdr-jev setup --schedule
```

> **Works standalone too:** No Herdr or AI-Harness installation is required to use `status`, `pin`, `models`, `statusline`, `hud`, or inline `subagent` runs.

---

## 4-Tier Model Matrix & Cross-Harness Pinning

Herdr-Jev normalizes every harness around four operational tiers (defined in [`config/models.json`](config/models.json)):

| Harness | Advisor (plan / architecture) | Reviewer (read-only audit) | Implementer (code / fixes) | Bulk (search / sweeps) |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | `claude-fable-5-2` (`max`) | `claude-opus-5-5` (`high`) | `claude-sonnet-5-5` (`xhigh`) | `claude-haiku-5-5` (`xhigh`) |
| **Codex CLI** | `gpt-6.2-astra` (`max`) | `gpt-6.2-sol` (`high`) | `gpt-6.1-terra` (`xhigh`) | `gpt-6-luna` (`xhigh`) |
| **Antigravity (`agy`)** | `gemini-pro-orchestrator` (`standard`) | `gemini-4-carbon` (`high`) | `gemini-4-neon` (`xhigh`) | `gemini-4-hydrogen` (`xhigh`) |
| **Kimi** | `kimi-code/k3.1-pro` (`standard`) | `kimi-code/k3.1-pro` (`standard`) | `kimi-code/kimi-for-coding` (`standard`) | `kimi-code/kimi-for-coding-highspeed` (`standard`) |
| **OpenCode** | `opencode-go/gpt-6-luna` (`high`) | `opencode-go/gpt-6-luna` (`high`) | `opencode-go/gpt-6-luna` (`standard`) | `opencode-go/glm-5.3-flash` (`standard`) |

### Persistent Cross-Harness Pinning

Override any tier cleanly from the CLI or inside Claude Code without editing tracked files. Pins live in user-scoped `~/.config/herdr-jev/routing.json` (`0600`) and survive updates:

```bash
# Pin Claude's implementer tier to Codex Luna at xhigh effort
herdr-jev pin set claude.implementer codex/luna --effort xhigh

# Inspect or remove active pins
herdr-jev pin list
herdr-jev pin unset claude.implementer
```

Inside Claude Code, manage pins directly from chat:

```text
/jev pin implementer codex/luna xhigh
/jev pins
/jev unpin implementer
```

### Daily Model Auto-Sync

New provider releases never require git edits or manual catalog patches:

```bash
# One-time or scheduled daily refresh via systemd (Linux), launchd (macOS), or crontab
herdr-jev setup --schedule
herdr-jev models sync
herdr-jev models sync-schedule status
```

`models sync` probes installed CLIs and writes `~/.config/herdr-jev/models.local.json` (`0600`), leaving your git working tree clean and never overwriting your pins in `routing.json`. Stale pins are surfaced gently in `herdr-jev status`.

---

## Everyday Commands

`herdr-jev --help` exposes 8 focused daily commands. Run `herdr-jev commands` to inspect all internal and plumbing subcommands.

| Command | What it does |
| :--- | :--- |
| `herdr-jev setup` | Detect harnesses, install Claude & `agy` statuslines, sync local models, and optionally schedule daily sync (`--schedule`). |
| `herdr-jev radar` | Open the interactive docked Jev Radar side pane (or print a clean snapshot when piped). |
| `herdr-jev status` | Unified daily overview: active crew runs, quota health, pinned routes, local sync timestamp, and schedule state. |
| `herdr-jev pin` | Set, list, or remove persistent per-tier target routes (`set`, `list`, `unset`). |
| `herdr-jev route <task>` | Triage a task and launch the routed agent or Triad pipeline in Herdr panes. |
| `herdr-jev daily` | Deterministic end-of-day summary per agent with zero model calls (`--md`, `--write`, `--json`). |
| `herdr-jev review` | Run repository verification checks followed by independent read-only review judges per scope (`--council` optional). |
| `herdr-jev models` | Inspect cascades, sync `~/.config/herdr-jev/models.local.json`, classify new models, or manage the daily sync schedule. |

<p align="center">
  <img src="docs/screenshots/cli-and-statusline.png" alt="Real output of herdr-jev --help, herdr-jev status, and the Arc-calm statusline for Claude Code and Antigravity agy" width="900" />
</p>

---

## Multi-Harness Support

Herdr-Jev feeds every harness into the same shared state directory (`~/.local/state/herdr-jev/runs/`), so runs, verification receipts, and failover health appear side by side across all companion views.

| Harness / Companion | Native Integration | Install / Setup |
| :--- | :--- | :--- |
| **Claude Code** | Docked `/jev` 4-tab pane (`Agents`, `Evidence`, `Tasks`, `Doctor`), adaptive Braille Swarm Grid (`> 6` workers), clickable inline `TurnCard`, Arc-calm 2-line StatusLine, PR & claim guardrails. | `claude plugin marketplace add . --scope user && claude plugin install harness@herdr-jev --scope user` · [`claude-plugin/README.md`](claude-plugin/README.md) |
| **Herdr Radar, HUD & Sidebar** | Docked multi-harness Radar (`herdr-jev radar`), 3-tab terminal HUD (`herdr-jev hud`), verification badges (`✓`/`✗`) in Sidebar, and Jev Office floorplan. | Linked automatically by `./scripts/install.sh` (or `herdr plugin link .`) |
| **Antigravity (`agy`)** | Arc-calm 1–2 line StatusLine showing model, effort, active subagents, branch/dirty state, and context gauge. | `herdr-jev statusline install --target agy` (or `--target all`) |
| **OpenCode v2** | Server plugin emitting redacted runs, verification receipts (`test`/`lint`/`build`), and debounced native TUI toasts (`client.tui.showToast`) for errors, failover retries, and clean completions. | `herdr-jev adapter install opencode` · [`adapters/opencode/README.md`](adapters/opencode/README.md) |
| **Codex CLI** | Zero-dependency headless hook emitter writing ANSI-stripped, secret-redacted `0600` JSONL events so Codex runs light up automatically in Radar, HUD, Sidebar, and Office while chat stays inline. | Add to `~/.codex/hooks.json` · [`adapters/codex/README.md`](adapters/codex/README.md) |

<p align="center">
  <img src="docs/screenshots/herdr-jev-radar.png" alt="Real Herdr companion views: docked Jev Radar side pane alongside the 5-harness Herdr-Jev HUD" width="900" />
</p>

### Adaptive Swarm Grid

Small runs (`<= 6` workers) render as calm 2-line clickable cards with progress bars and live snippets. Once a batch scales past 6 parallel workers (up to 20–32 concurrent workers via `swarmConcurrency`), `/jev`, Herdr Radar, and HUD automatically switch into a compact multi-column **Braille Swarm Grid** (`001..020`, Unicode braille gauges, semantic state glyphs, clickable detail drawers, and an aggregate completion bar). Press `g` in `/jev` (or run `/jev grid` / `/jev cards`) to toggle anytime.

<p align="center">
  <img src="docs/screenshots/agent-swarm-grid.png" alt="Real 20-agent Adaptive Braille Swarm Grid with cyan 3-digit indices, emerald and amber braille progress bars, and bottom aggregate progress bar" width="900" />
</p>

---

## Documentation

- **[Technical Reference (`docs/reference.md`)](docs/reference.md)** — Full environment variable matrix, bypass & trust policy, internal/plumbing commands, `route-turn`, `mcp-profile`, `review`, `prove`, Review Council, Jev Office hotkeys, proxy supervision, testing, and privacy scanning.
- **[Interactive Architecture Diagram (`docs/architecture.html`)](docs/architecture.html)** — Explorable browser diagram of the triage plane, orchestration flow, and quota circuit breaker.
- **[Companion Features (`docs/companions.md`)](docs/companions.md)** — Studio layout, session picker, origin-linked pending work, live Codex effort, and remote replies.
- **[Environment Template (`.env.example`)](.env.example)** — Copy to `.env` to configure `TYPESAFE_API_KEY`, `HERDR_JEV_BYPASS`, `HERDR_JEV_CROSS_HARNESS`, and split layouts.
- **Harness Guides:** [Claude Code Mod (`claude-plugin/README.md`)](claude-plugin/README.md) · [OpenCode v2 Adapter (`adapters/opencode/README.md`)](adapters/opencode/README.md) · [Codex CLI Hook Emitter (`adapters/codex/README.md`)](adapters/codex/README.md)

---

## License

MIT — see [LICENSE](LICENSE).
