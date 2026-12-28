# Herdr-Jev

**Your everyday decision ally across AI coding harnesses:** ~300ms fast-path triage (`route-turn`), automatic 4-tier and cross-harness delegation, live quota failover, Full Arc Skin + rich Arc Messages, Hero Arc `/jev` Cards & decluttered Swarm Grid, TrueColor Powerline + HUD StatusLine, and silent safety guardrails.

<p align="center">
  <img src="docs/screenshots/claude-jev-pane.png" alt="Real Claude Code session running herdr-jev 0.8.4: Full Arc Skin with Arc GFM Table card (PASS pills, inline micro-bars, Copy), Chart card, 3 live Hero Arc Agent Cards in the docked /jev side pane, and TrueColor Powerline StatusLine" width="900" />
</p>

---

## Why Herdr-Jev?

Working across Claude Code, Codex, Antigravity (`agy`), Kimi, and OpenCode shouldn't mean babysitting models, hitting silent quota walls, or losing track of parallel subagents. Herdr-Jev stays quiet until it matters, organized around four pillars:

1. **Fast-path 4-tier & cross-harness delegation** — `herdr-jev route-turn` triages each turn in ~300ms via TypeSafe Jev System One (with a 0ms local heuristic fallback when offline), selects the right tier (`Advisor`, `Reviewer`, `Implementer`, `Bulk`) and reasoning effort, delegates across harnesses when configured, and cascades automatically on tight or exhausted quotas. Non-reviewer workers default to YOLO / never-ask mode (`HERDR_JEV_BYPASS=1`) across all 5 harnesses (`claude`, `codex`, `antigravity`, `kimi`, `opencode --auto`; set `HERDR_JEV_BYPASS=0` to require interactive approval), while read-only reviewers never receive write-bypass flags.
2. **Full Arc Skin & Arc Messages (`arcSkin: "full"`)** — Upgrades the Claude Code transcript with neutral Arc dark/light styling, GFM status tables featuring semantic `PASS`/`WARN` pills, inline Unicode micro-bars, and one-click `Copy`, Unicode/`<Svg>` charts and sparklines, GFM alerts, foldable code & tabbed diff cards, and compact tool-step disclosures.
3. **Hero Arc `/jev` Cards & Decluttered Swarm Grid** — The docked `/jev` side pane keeps `1–3` active workers open as rich Hero Arc Cards (live timers, model badges, step timelines) and automatically switches to the `0.8.4` decluttered **Agent Swarm Grid** above 6 workers — active workers sorted first with 5-slot Braille gauges, completed rows collapsed into quiet 1-line dimmed entries (`Completed · N`), and an aggregate progress bar.
4. **Powerline + HUD StatusLine & Silent Safety Guardrails** — TrueColor `<40ms` StatusLine (`powerline`, `arc`, `minimal`; 6 themes: `arc`, `tokyo-night`, `catppuccin`, `rose-pine`, `nord`, `dark`; live worker HUD line 2) backed by deterministic guardrails: secret & attribution blocking, **verifier taint** (`edited-tests`, `edited-verifier-config`, `narrowed-verifier`), **`session.compact` carry-blocks**, a **centralized toast policy** (`toastMode`: `all` / `important` / `off`), **Doctor project-settings hygiene audits**, and **rising-rung session spend budget alerts** (`50% / 75% / 90% / 100%` via `sessionBudgetUsd` / `HERDR_JEV_SESSION_BUDGET_USD`).

---

## 3-Step Quick Start

```bash
# 1. Install dependencies, build the global CLI, link the Herdr plugin, and register skills
./scripts/install.sh

# 2. Create your local environment config (add TYPESAFE_API_KEY, or leave empty for 0ms local fallback)
cp .env.example .env

# 3. Detect installed harnesses, install the Powerline + HUD statusline, sync local models, and schedule daily sync
herdr-jev setup --schedule
```

> **Works standalone too:** No Herdr or AI-Harness installation is required to use `status`, `pin`, `models`, `statusline`, `hud`, or inline `subagent` runs.

> **No API key needed to try it:** without `TYPESAFE_API_KEY`, triage and routing use a local heuristic. See [Trying herdr-jev without an API key](CONTRIBUTING.md#trying-herdr-jev-without-an-api-key).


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

## Delegation Presets

Herdr-Jev decides on its own who implements and who reviews a substantive task, so a plain install can mix Claude Code, Codex, Antigravity and Kimi. Simple tasks stay direct.

| Preset | Implementer | Reviewer |
| :--- | :--- | :--- |
| `solo` | The session client | The session client |
| `mixed` | First available client in an order set by task class (Codex then Claude for routine work, Claude then Codex for architectural work, Antigravity and Kimi always last) | A different vendor than the implementer when one can review, otherwise the same client |

Only installed, healthy clients enter a plan. Antigravity and Kimi never review because they have no read-only mode. Models and effort per role come from `config/models.json`, including your pins and synced overrides. `HERDR_JEV_CROSS_HARNESS=0` keeps every role on the session client.

Every delegation decision is resolved in this order:

1. A preset you chose explicitly: `herdr-jev delegation use <preset>` or `HERDR_JEV_DELEGATION_PRESET`.
2. The `ai-harness` binary, when it is installed and its delegation is active (unchanged).
3. The built-in default: `mixed` with two or more available clients, `solo` with one.

`herdr-jev setup` records the default from the detected CLIs, never overwrites a preset you chose, and honors `--dry-run` and `--json`. Decisions made by a preset carry `profile.id` `preset:<name>`, and a direct answer explains why in `reason`.

Stages are launched and tracked by an execution backend. The built-in local backend keeps runs, stage tokens, handoffs and review state in SQLite files in the state directory, written in immediate transactions, so a plain install delegates end to end: plan, create the run, launch implementer and reviewer, verify, judge and close. What the local backend enforces:

- A stage token prevents a double launch, and concurrent writers are serialized by the database, with no lock file that a dead process could leave behind.
- A handoff is limited to 16 KB, checked by sha256 and refused when it carries a secret.
- A dispatched run is bound to the recorded decision: the request digest, the delegation policy and the available clients are rechecked at claim, prompt-claim and when a pending prompt is observed again, and a run created without a dispatch gets the same refusals (`simple_work`, `no_reviewer`, `models_unavailable`).
- The review of a local run is refused with `review_base_rewritten` when the history was rewritten (reset, amend or a rebase that drops it) so that the head no longer descends from the commit the run started at.
- `mod-status` shows the `targets` (client, model and effort per stage) that will actually run, which already include your routing pins.
- The reviewer receives the exact review context (base, head, merge base and changed files digest) on stdin and in `AI_HARNESS_REVIEW_CONTEXT`. An approval needs a `REVIEW_GATE_REPORT` line bound to that context, immediately before the final `REVIEW_GATE_VERDICT` line, with impact evidence that is found in the source. A bare verdict line, output that was cut at the capture limit, or a repository that moved while the reviewer ran never approves, and a verdict for an old snapshot never approves a new head.
- A passing verification keeps no output, a failing one keeps masked output, and credentials inside URLs are masked.

The backend is chosen once per run, in this order:

1. A preset you chose explicitly selects the local backend, so execution honors the preset even when `ai-harness` is installed. A mistyped `HERDR_JEV_DELEGATION_PRESET` is not a choice: it prints a warning, `delegation show` lists it as ignored and the selection falls through to the next rule.
2. Otherwise `ai-harness`, when it is installed and its delegation is active.
3. Otherwise the local backend.

A run keeps the backend that created it, and so do its review and its dispatch decision: `run-status`, `run-resume`, `mod-collect`, settlement and review always go back to it, whatever is installed or chosen later. If `ai-harness` answers `delegation_inactive`, planning and new runs use the local backend for the next 60 seconds and then ask `ai-harness` again; this means that switching delegation off in `ai-harness` now gives you local delegation from the default preset, where it used to give a direct answer. A run that was created in `ai-harness` before that ends `blocked` with reason `delegation_inactive` instead of failing.

Each stage of a run appears as an agent: the implementer pane is linked to the run, and both stages write lifecycle events under `runs/<run-id>-<role>/` with role, client, model, effort and state (working, blocked, idle, then exit as done or failed when the stage closes). They use the same `runs/<id>/events.jsonl` stream and the same `start` fields (`cli`, `model`, `effort`, `cwd`, `parent`) as workers launched with `herdr-jev panes start`, so the Claude plugin pane discovers a stage the way it discovers any other delegated worker, under the same session and pane scope. The pane row shows client, model, effort and state; the role is carried in the events and shown in the agents view. The reviewer runs as a read-only process whose output is captured for the gate, so it has no pane: `herdr-jev agents` lists it under the implementer of the same run, with its role, client, model, effort and state, while it runs and after it ends. The row hangs from the implementer's tracking record, so it stays listed only while the implementer's pane is open. Its events carry the advisor pane of the run so the plugin discovery lists it too. A stage is grouped under the repository of its run. While the pipeline waits on a stage, and on every `mod-collect` poll of a run, an active stage gets a `working` status at most once a minute, so a long stage stays listed. Local runs and workers appear in `herdr-jev runs list` and in the agents view next to the ones from `ai-harness`, without duplicates. `delegation show` and `delegation plan` print which backend would really execute (`execution` is `local` or `ai-harness` in the JSON).

Without `--verify-command-json` the pipeline stops after the implementer reports and the reviewer stays `queued`, because no default check is invented. The run records that it stopped for that reason, and `route`, `run-resume` and `run-status` then print the resume command on stderr and add `awaitingVerification` (`reason`, `stage` and `resume`) to the JSON: `herdr-jev run-resume <id> --verify-command-json <path>`. The record is cleared when a resume starts with a verification command, so a failed verification or a run in verification is not reported as missing one. The exit code is unchanged.

```bash
herdr-jev delegation show                                   # active preset, where it came from, available clients
herdr-jev delegation use solo                               # choose a preset
herdr-jev delegation plan "add retry to the sync worker"    # print the resolved plan (--complexity, --offline, --json)
```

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
  <img src="docs/screenshots/cli-and-statusline.png" alt="Real herdr-jev --help (8 everyday commands), fast-path route-turn JSON (~250ms with live quota failover), and Powerline + HUD StatusLine across arc, tokyo-night round with budget cue, arc single-line, and minimal styles" width="900" />
</p>

---

## MCP Server

Herdr-Jev ships a stdio [MCP](https://modelcontextprotocol.io) server, registered for the official MCP Registry as `io.github.flaviomartil/herdr-jev`. It exposes `herdr_triage`, `herdr_plan`, `herdr_spawn_subagent`, `herdr_peer_message`, `herdr_peer_read`, `herdr_clink`, `herdr_consensus`, `herdr_decide`, `herdr_gate`, `herdr_execution_guard`, `herdr_verify_contract` and `herdr_fit_check` to any MCP client. [Bun](https://bun.sh) must be installed (the `herdr-jev` binary runs on Bun).

```bash
# Claude Code
claude mcp add herdr-jev -- npx -y herdr-jev mcp

# Any MCP client (JSON config)
{ "mcpServers": { "herdr-jev": { "command": "npx", "args": ["-y", "herdr-jev", "mcp"] } } }

# From a git checkout
bun bin/herdr-jev.js mcp
```

---

## Slim Claude worker profile

Claude workers inherit the whole account by default (CLAUDE.md, rules, hooks, memory, every tool). The opt-in `slim` profile starts a short system prompt with only Bash, Read and Edit (read-only roles get Read, Glob and Grep with a matching read-only prompt), no MCP servers and no skills. In our internal benchmark (same model, easy suite, 25 runs per side) it sent a median of about 27k input tokens instead of about 273k, with the same pass rate (25/25 vs 25/25).

The slim worker has no memory, skills or CLAUDE.md, so the orchestrator must write the brief: project rules, server context and decisions taken from memory. Pass it with `--brief-file` (a readable regular file, max 64 KiB). The brief and the slim prompt are written to a private 0600 file and passed with `--system-prompt-file`, so they never appear in argv, process listings or the command text returned to the orchestrator.

```bash
herdr-jev subagent "fix the failing parser test" --target claude --role implementer \
  --worker-profile slim --brief-file /var/tmp/brief.md
```

Guards. The slim worker loads no settings sources, so the guards are copied into an explicit `--settings` file:
- Preserved: the `PreToolUse` hooks from the account `settings.json` and `settings.local.json` (account dir is `CLAUDE_CONFIG_DIR` or `~/.claude`), plus their `permissions.deny` and `permissions.ask` rules. Reading `settings.local.json` from the account dir only adds guards; Claude does not read it from there by default, so this is not a mirror of what Claude loads.
- Only `PreToolUse`, `deny` and `ask` are carried, not `permissions.allow` or `defaultMode`. With `HERDR_JEV_BYPASS=0` a slim `-p` worker therefore has Bash and Edit denied where the default worker would follow the account allow rules.
- Not preserved: plugin hooks, project settings (`.claude/settings*.json` in the repository), user-level CLAUDE.md, MCP servers, skills and any other hook event.
- Fail closed: if the account settings cannot be read or parsed, or no `PreToolUse` entry with at least one non-empty `command` hook is found (empty `hooks` arrays and malformed entries do not count), the slim worker refuses to start. Set `HERDR_JEV_SLIM_ALLOW_NO_GUARDS=1` to run without guards; a loud warning is printed.

The profile can also be chosen with `HERDR_JEV_WORKER_PROFILE=slim`, the MCP `herdr_spawn_subagent` inputs `profile` and `briefFile`, `herdr-jev worker-run --worker-profile slim --brief-file <path>` or `herdr-jev panes start --worker-profile slim --brief-file <path>`. It keeps the logged-in subscription (it never uses `--bare`) and only applies to Claude workers; for other CLIs the profile and brief are ignored with a warning. The system prompt and the guard `settings.json` live together in one private 0700 directory (files 0600), and only their paths go into argv, so the guards are not visible in process listings. Inline, captured and `worker-run` runs delete that directory when the run ends. For a Herdr tab or split it is deleted as soon as the prompt is delivered, or when the launch fails; when the pane is left waiting on trust, a selection menu or an unconfirmed prompt, the worker record keeps the path and closing the pane deletes it. Each slim launch also removes `herdr-jev-slim-*` temp directories older than 24 hours. `panes start` copies the brief into the run directory, so `panes restart` keeps working if the original file changes or disappears. Through MCP, `briefFile` must be a regular file (not a symlink) inside the working directory, the state directory or the temp directory, and not denied by a `Read(...)` rule in the account or project `permissions.deny`.

## Worker terminals in hc

`herdr-jev panes start --host hc --cli <id> [--model M] --prompt-file F --cwd D [--run <id>] [--parent <t>]` runs a worker as its own `hc` terminal and prints one JSON line (`runId`, `status`, `paneId`, `eventsFile`, `depth`). The host is picked automatically inside an `hc` terminal (even with tmux inside), whose id is the default `--parent`; a child ends with its parent's program and `hc` notes the parent when it finishes. `--model` defaults to the catalog model of the CLI. At most 3 children per `--parent` run at once (`--max-children`, `HERDR_JEV_MAX_CHILDREN`); the rest stay `queued`. On every host, hooks inside workers included, a run is refused past depth 2 (`--max-depth`, `HERDR_JEV_MAX_DEPTH`; raise it to go deeper; the depth comes from `--parent-depth` or `HERDR_JEV_DEPTH`). `--cli-spec` declares a CLI beyond the five built in, and `herdr-jev panes resume <runId> --prompt T` continues a finished run in its CLI session. Details: [docs/reference.md](docs/reference.md#worker-panes-worker-run-panes).

## Child Supervision

Peers opened with `herdr-jev subagent --tab|--split` are watched for you. When a child stops on a question, an approval prompt or an error, stalls for 20 minutes, or finishes, its parent agent receives a short notice with the state, the literal prompt text and the options. `--decide yolo` makes the parent answer from the child's original objective and never hand the decision to you; `--decide permission` tells the parent to ask you and also fires the notification path. Without the flag the mode follows the parent's own bypass or YOLO setting. The supervisor starts with the first supervised spawn (`herdr-jev supervise` runs it by hand). Details in [Technical Reference](docs/reference.md#child-supervision---decide-supervise).

---

## Multi-Harness Support

Herdr-Jev feeds every harness into the same shared state directory (`~/.local/state/herdr-jev/runs/`), so runs, verification receipts, and failover health appear side by side across all companion views.

| Harness / Companion | Native Integration | Install / Setup |
| :--- | :--- | :--- |
| **Claude Code** | Full Arc Skin (`arcSkin: "full"`), Arc Messages (tables with micro-bars + `Copy`, charts/sparklines, foldable code/diff cards), docked `/jev` 4-tab pane (`Agents`, `Evidence`, `Tasks`, `Doctor`) with Hero Arc Cards & decluttered Swarm Grid, TrueColor Powerline + HUD StatusLine, verifier taint, `session.compact` carry, centralized toasts, Doctor hygiene audit, and spend budget alerts. | `claude plugin marketplace add flaviomartil/herdr-jev --scope user && claude plugin install herdr-jev@herdr-jev --scope user` · [`claude-plugin/README.md`](claude-plugin/README.md) |
| **Herdr Radar, HUD & Sidebar** | Docked multi-harness Radar (`herdr-jev radar`), 3-tab terminal HUD (`herdr-jev hud`), verification badges (`✓`/`✗`) in Sidebar, and Jev Office floorplan. | Linked automatically by `./scripts/install.sh` (or `herdr plugin link .`) |
| **Antigravity (`agy`)** | Powerline, Arc, or minimal StatusLine (`<40ms`) with 6 themes, branch/dirty state, context gauge, active subagents, and optional `$` budget cue. | `herdr-jev statusline install --target agy` (or `--target all`) |
| **OpenCode v2** | Server plugin emitting redacted runs, verification receipts (`test`/`lint`/`build`), and debounced native TUI toasts (`client.tui.showToast`) for errors, failover retries, and clean completions. | `herdr-jev adapter install opencode` · [`adapters/opencode/README.md`](adapters/opencode/README.md) |
| **Codex CLI** | Zero-dependency headless hook emitter writing ANSI-stripped, secret-redacted `0600` JSONL events so Codex runs light up automatically in Radar, HUD, Sidebar, and Office while chat stays inline. | Add to `~/.codex/hooks.json` · [`adapters/codex/README.md`](adapters/codex/README.md) |

<p align="center">
  <img src="docs/screenshots/herdr-jev-radar.png" alt="Real Herdr companion views: docked Jev Radar side pane alongside the 5-harness Herdr-Jev HUD" width="900" />
</p>

### Hero Arc Cards & Decluttered Swarm Grid (`0.8.4`)

Small batches (`1–3` active workers) render as expanded **Hero Arc Cards** with live elapsed timers, model badges, token counters, and inline step timelines. Once a batch scales past 6 parallel workers (up to 20–32 concurrent workers via `swarmConcurrency`), `/jev` automatically switches into the decluttered **Agent Swarm Grid**: active workers stay pinned at the top with 5-slot Braille gauges (`001..00N`), finished agents collapse cleanly underneath into quiet 1-line dimmed rows (`Completed · N` with `Show all`), and a bottom aggregate progress bar tracks overall completion. Press `g` in `/jev` (or run `/jev grid` / `/jev cards`) to toggle anytime.

<p align="center">
  <img src="docs/screenshots/agent-swarm-grid.png" alt="Real Claude Code session showing the herdr-jev 0.8.4 decluttered Agent Swarm Grid with active agents on top using 5-slot Braille bars, quiet 1-line collapsed Completed rows underneath, bottom aggregate progress bar, and TrueColor Powerline StatusLine" width="900" />
</p>

---

## Documentation

- **[Technical Reference (`docs/reference.md`)](docs/reference.md)** — Full environment variable matrix, bypass & trust policy, internal/plumbing commands, `route-turn`, `mcp-profile`, `review`, `prove`, Review Council, Jev Office hotkeys, proxy supervision, testing, and privacy scanning.
- **[Interactive Architecture Diagram (`docs/architecture.html`)](docs/architecture.html)** — Explorable browser diagram of the triage plane, orchestration flow, and quota circuit breaker.
- **[Companion Features (`docs/companions.md`)](docs/companions.md)** — Studio layout, session picker, origin-linked pending work, live Codex effort, and remote replies.
- **[Environment Template (`.env.example`)](.env.example)** — Copy to `.env` to configure `TYPESAFE_API_KEY`, `HERDR_JEV_BYPASS`, `HERDR_JEV_CROSS_HARNESS`, and split layouts.
- **Harness Guides:** [Claude Code Mod (`claude-plugin/README.md`)](claude-plugin/README.md) · [OpenCode v2 Adapter (`adapters/opencode/README.md`)](adapters/opencode/README.md) · [Codex CLI Hook Emitter (`adapters/codex/README.md`)](adapters/codex/README.md)

---

## For contributors

Herdr-Jev is a small TypeScript CLI with real users, and first-time contributors are welcome.

- **A stack worth learning.** TypeScript on Bun, terminal UIs, and integrations with Claude Code, Codex, Antigravity, Kimi and OpenCode.
- **Fun problems.** Model triage, quota failover, Powerline statuslines and live agent dashboards, not only CRUD.
- **People who review.** Every PR gets a review within 3 days. Look for [`good first issue`](https://github.com/flaviomartil/herdr-jev/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22+no%3Aassignee) and [`help wanted`](https://github.com/flaviomartil/herdr-jev/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22+no%3Aassignee).

### Your first PR

[Fork the repository](https://github.com/flaviomartil/herdr-jev/fork) first. No `.env` or API keys needed: without `TYPESAFE_API_KEY`, triage runs on the local fallback.

```bash
git clone https://github.com/<your-username>/herdr-jev.git
cd herdr-jev
bun install --frozen-lockfile
bun run start -- --help
```

Then pick something small:

| Area | Where | Example |
|---|---|---|
| Statusline themes | `src/statusline/render.ts` | Add a theme name to `STATUSLINE_THEMES`, its palette to `THEMES`, and recognize it in `normalizeStatusLineTheme` |
| Local triage | `src/triage/client.ts` | Improve `createDeterministicFallback` for a task type it gets wrong |
| Adapters | `adapters/` | Fix or extend the OpenCode or Codex adapter |
| Docs | `docs/reference.md` | Answer a question people keep asking |
| Tests | `tests/` | Cover an untested helper |

### How to contribute

1. Find an [open issue](https://github.com/flaviomartil/herdr-jev/issues?q=is%3Aissue+is%3Aopen+no%3Aassignee), comment `/assign` and a bot assigns you if it's free.
2. Branch from `main` in your fork and make your change.
3. Run `bun run typecheck && bun run test` and open a PR that says `Closes #<issue>`.

**[CONTRIBUTING.md](./CONTRIBUTING.md)** has setup, style and what reviewers look for.

## Contributors

Thanks to everyone who has shipped to Herdr-Jev.

<a href="https://github.com/flaviomartil/herdr-jev/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=flaviomartil/herdr-jev" alt="Herdr-Jev contributors" />
</a>

<table>
  <tr>
    <td align="center" valign="top" width="180"><a href="https://github.com/flaviomartil"><img src="https://wsrv.nl/?url=github.com/flaviomartil.png&w=200&h=200&fit=cover&mask=circle" width="80" alt="flaviomartil"/><br/><sub><b>@flaviomartil</b></sub></a><br/><sub>Creator and maintainer</sub></td>
    <td align="center" valign="top" width="180"><a href="https://github.com/Git-of-abhay"><img src="https://wsrv.nl/?url=github.com/Git-of-abhay.png&w=200&h=200&fit=cover&mask=circle" width="80" alt="Git-of-abhay"/><br/><sub><b>@Git-of-abhay</b></sub></a><br/><sub><code>--version</code> from package.json (<a href="https://github.com/flaviomartil/herdr-jev/pull/30">#30</a>), office rooms tests (<a href="https://github.com/flaviomartil/herdr-jev/pull/32">#32</a>)</sub></td>
    <td align="center" valign="top" width="180"><a href="https://github.com/GiovanneMartil"><img src="https://wsrv.nl/?url=github.com/GiovanneMartil.png&w=200&h=200&fit=cover&mask=circle" width="80" alt="GiovanneMartil"/><br/><sub><b>@GiovanneMartil</b></sub></a><br/><sub>Fail-closed <code>HERDR_JEV_BYPASS</code> parsing (<a href="https://github.com/flaviomartil/herdr-jev/pull/38">#38</a>)</sub></td>
  </tr>
  <tr>
    <td align="center" valign="top" width="180"><a href="https://github.com/ktwu1997"><img src="https://wsrv.nl/?url=github.com/ktwu1997.png&w=200&h=200&fit=cover&mask=circle" width="80" alt="ktwu1997"/><br/><sub><b>@ktwu1997</b></sub></a><br/><sub>Office hire branch input and menu tests (<a href="https://github.com/flaviomartil/herdr-jev/pull/56">#56</a>)</sub></td>
    <td align="center" valign="top" width="180"><a href="https://github.com/arturbordignon"><img src="https://wsrv.nl/?url=github.com/arturbordignon.png&w=200&h=200&fit=cover&mask=circle" width="80" alt="arturbordignon"/><br/><sub><b>@arturbordignon</b></sub></a><br/><sub>One-line error for invalid <code>hud</code> flags (<a href="https://github.com/flaviomartil/herdr-jev/pull/68">#68</a>)</sub></td>
    <td align="center" valign="top" width="180"><a href="https://github.com/nabeelbaghoor"><img src="https://wsrv.nl/?url=github.com/nabeelbaghoor.png&w=200&h=200&fit=cover&mask=circle" width="80" alt="nabeelbaghoor"/><br/><sub><b>@nabeelbaghoor</b></sub></a><br/><sub>Office compose prompt and broadcast tests (<a href="https://github.com/flaviomartil/herdr-jev/pull/71">#71</a>)</sub></td>
  </tr>
  <tr>
    <td align="center" valign="top" width="180"><a href="https://github.com/antoleod"><img src="https://wsrv.nl/?url=github.com/antoleod.png&w=200&h=200&fit=cover&mask=circle" width="80" alt="antoleod"/><br/><sub><b>@antoleod</b></sub></a><br/><sub>Office display-width text helper tests (<a href="https://github.com/flaviomartil/herdr-jev/pull/73">#73</a>)</sub></td>
  </tr>
</table>

Shipped a PR? Open another one adding yourself to this table.

---

## License

MIT — see [LICENSE](LICENSE).

## Local orchestration tools

These commands are available from the CLI even when omitted from the main help.

- **Capability presets** — `herdr-jev presets` lists presets and `herdr-jev presets <name>` runs preflight checks. Set `HERDR_JEV_CAPABILITY_PRESET` to select a preset for supported Claude launches. The role and client must match, permission must be `ask`, and preset env, extra flags, MCP and skill selection are unsupported. Presets are not supported by `worker-run`.
- **Trace** — `herdr-jev trace [run]` shows recorded worker spans. Use `--failed`, `--slow`, `--model <model>` or `--json` to filter or format them. Worker spans are recorded automatically, without prompts or tool output.
- **Turn diff** — Set `HERDR_JEV_TURN_DIFF=1` to opt in to worker diff capture, then use `herdr-jev turn-diff <run> <span>` to inspect a recorded diff. Capture requires a clean tracked worktree with `HEAD`, excludes untracked files, and applies redaction before saving.
- **Dependency radar** — `herdr-jev radar-deps [run] --json` shows the dependency graph and validation problems for a recorded run. Omit `--json` for text output. Missing dependencies or cycles produce a nonzero exit status.
- **Session search** — `herdr-jev sessions search <query>` searches message text in the local Harness history for the current project. Use `--project <path>` or `--all`, `--limit <count>` from 1 to 200, and `--json` as needed. Without a history database the search returns no hits.
- **Checkpoints** — `herdr-jev checkpoint create <message>` snapshots tracked worktree content. Add `--include-untracked` to include untracked files. `herdr-jev checkpoint list` lists snapshots. `herdr-jev checkpoint rollback <id>` previews changes and returns a token. Pass it with `--confirm <preview-token>` to apply the rollback in the same worktree. A changed worktree requires a new preview.
- **Approvals** — `herdr-jev approvals request <id>` requires `--session-id`, `--operation-id`, `--tool` and `--summary`. Use `herdr-jev approvals list --json` and `herdr-jev approvals decide <id> <decision> --session-id <id> --operation-id <id>` to inspect and decide. Decisions are `approve`, `reject`, `skip` or `edit`. Recovery requires the exact original request through `approvals recover`.
- **Mobile API** — Set `HERDR_JEV_MOBILE_TOKEN` to a token of at least 32 characters and run `herdr-jev mobile --port <port>`. The default port `0` selects an available port. The API binds only to `127.0.0.1`, requires bearer authentication and rejects requests with an Origin header. It exposes health, approvals, checkpoints and radar reads, plus bound approval decisions. It does not expose checkpoint rollback.
