# Herdr-Jev Technical Reference

Deep command, architecture, environment variable, and operational reference for Herdr-Jev. For the quick overview, visual tour, 4-tier model matrix, and everyday commands, see the [main README](../README.md).

Companion session search, origin-linked pending work, native Codex effort, and the Studio layout are documented in [companions.md](companions.md).

---

## Contents

- [Canonical Execution Through AI Harness](#canonical-execution-through-ai-harness)
- [Model Catalog, Bypass Mode, and Trust Policy](#model-catalog-bypass-mode-and-trust-policy)
- [Shared Rules, Lean ODD, Self-Improvement, and Shadow Routing](#shared-rules-lean-odd-self-improvement-and-shadow-routing)
- [Standalone Operation & Manual Installation](#standalone-operation--manual-installation)
- [Environment Configuration Matrix](#environment-configuration-matrix)
- [Harness & Quota Auto-Discovery](#harness--quota-auto-discovery)
- [Internal & Plumbing Command Reference](#internal--plumbing-command-reference)
- [MCP Capability Tags (`mcp-profile`)](#mcp-capability-tags-mcp-profile)
- [Pre-Flight Turn Routing & Resilient Engine (`route-turn`)](#pre-flight-turn-routing--resilient-engine-route-turn)
- [Subagent Execution, Cross-Harness Delegation & Custom Aliases](#subagent-execution-cross-harness-delegation--custom-aliases)
- [Persistent Agent-to-Agent Conversations](#persistent-agent-to-agent-conversations)
- [Dynamic Models, Local Sync & Quota Cascade](#dynamic-models-local-sync--quota-cascade)
- [Claude Code Mod Pane Internals](#claude-code-mod-pane-internals)
- [Worker Panes (`worker-run`, `panes`)](#worker-panes-worker-run-panes)
- [Jev Office](#jev-office)
- [Review Gate (`review`), `prove`, and Review Council](#review-gate-review-prove-and-review-council)
- [Proxy Supervision](#proxy-supervision)
- [Scheduling, Testing, Privacy Scanning & Contingency](#scheduling-testing-privacy-scanning--contingency)

---

## Canonical Execution Through AI Harness

Latency calibration clears cached answers before every sample while retaining the warmed connection. Peer routing reuses the installed usage collector through AI Harness: fresh Codex account exhaustion excludes Codex from automatic selection and explicit peer startup. Stale, unknown, and model-scoped observations do not prove provider availability; native account/model preflight remains necessary. Other providers retain their existing quota checks.

Kiro peers use native Herdr kind `kiro` and executable `kiro-cli chat --trust-all-tools`. Authenticate with `kiro-cli login`, discover native model IDs, then supply `subagent --target kiro --model <verified-id> --tab` under an allowed peer mapping. Kiro remains unconfigured for automatic model selection until a verified role catalog exists; it never inherits a Claude model or scalar effort flag. The shared AI Harness installs the `ai-harness` Kiro agent and its MCP/skill context.

Inside Herdr, `plan` and `route` read the source pane's exact model and fresh Codex worker availability. Delegation still requires a matching AI Harness profile. Explicit `--model` overrides advisor discovery; `--available-models` overrides worker availability and may omit the observed advisor. A route without an executable profile exits unsuccessfully instead of reporting an agent launch.

`herdr-jev route "task" --tab` creates a tab; the default tiles delegated workers as a balanced grid in the caller's central region without changing focus. Use `--direction right|down` for the existing explicit split behavior, or `HERDR_JEV_LAYOUT=role` to restore role-based auto layout. `--source-pane <id>` preserves the advisor pane when routing from an overlay, and `--cwd <repository>` selects the worker repository. Stage effort is passed to both interactive and captured Codex/Claude commands.

For implementation followed by independent review, use `--wait --verify-command-json <checks.json>`, where the file contains a JSON command array such as `["bun", "test"]`. `run-resume <id> --cwd <repository> --verify-command-json <checks.json>` reconciles the existing attempt without launching uncertain work again. Resume renews observation of the same bound agent; a task withheld by a trust dialog is submitted once after the dialog is resolved. A prompt with uncertain acknowledgement is never submitted again automatically.

`plan` and MCP `herdr_plan` expose both advisory `stages` and canonical `executionStages`. Only the latter can be launched automatically by `route`. Supply the actual advisor model and verified available model IDs; an unknown model, unavailable Harness, or missing exact profile means direct execution in the current session. `--triad` and local quota cascades do not override this decision.

Execution stages follow the profile's route for the triage complexity, so a stage can run on another client than the session. The peers offered to the Harness come from the cross-harness setting (none when it is disabled or not recognised), minus the session client, `HERDR_JEV_EXCLUDE_CLIENTS`, clients with exhausted quota, and peers whose routed model is exhausted. Each stage is launched with its own client, shown as `role:client/model` by `plan`. `route` stops with `peer_unavailable` and leaves a queued stage untouched when its client is no longer an allowed peer on resume.

```sh
herdr-jev plan "Implement the change" --client codex --model gpt-6.2-astra --available-models gpt-6-luna,gpt-6.2-sol --triad --json
herdr-jev route "Implement the change" --client codex --model gpt-6.2-astra --available-models gpt-6-luna,gpt-6.2-sol --triad --wait --verify-command-json /absolute/path/checks.json
herdr-jev run-status <run-id>
herdr-jev run-resume <run-id> --verify-command-json /absolute/path/checks.json
```

The check file contains a JSON argv array, for example `["bun","test"]`. Run from the target repository. The current advisor keeps coordination; only the implementer is launched in a new Herdr pane. The independent reviewer runs through Harness `review-judge`, using the exact profile and read-only Codex or Claude adapter. No real model is launched outside Herdr.

The Harness records an attempt before dispatch, with a stable agent name, a bounded deadline, and an immutable receipt. The implementer writes a handoff of at most 16 KiB. Pane `done` means reported, not verified. Deterministic checks must pass before review; review must cover the same Git snapshot before verified completion. Without `--wait`, return after launch; without a check command, stop at reported. Resume observes the existing agent and never repeats an uncertain launch. Expired or uncertain attempts stay unresolved; automatic retries are deliberately absent.

State belongs to the existing Harness task database. Private objective/handoff artifacts and the atomic, sanitized Dagr projection live under `~/.local/state/herdr-jev/<run-id>/`; `run-status` refreshes `run.json`. The projection contains roles, model IDs, attempt state, and live locators, excluding task text, transcripts, repository paths, and receipt tokens. Validate it with `dagr check <run.json> --strict`.

`quota status` consumes the installed Herdr Agent Usage Codex snapshot through the Harness normalizer. Scope, age, and reset are explicit; data older than two minutes is stale. Missing observations are unknown. These observations do not authorize model substitution. Usage telemetry goes through `ai-harness usage-record`; task text and learning prose are no longer appended to `auto-improvements.jsonl`. Existing historical files are not migrated or deleted.

---

## Model Catalog, Bypass Mode, and Trust Policy

Herdr-Jev consumes these `ai-harness` commands through `src/harness/bridge.ts`. When the installed Harness does not know a command (it answers `unknown_command` or `invalid_external_action`), is absent, or answers with something unusable, every feature below falls back to the built-in behavior and nothing fails.

| Harness command | Used for | Fallback |
| :--- | :--- | :--- |
| `model-resolve --client --model [--effort] [--role]` | CLI model id, effort arguments, bypass arguments, and read-only reviewer arguments. Answers are cached in memory per process; a failed answer is cached for 30 seconds only. | `resolveClaudeModel`, `resolveAntigravityModel`, the built-in effort flags, and the built-in argument tables. A model the Harness reports with `known: false` also uses the built-in mapping. |
| `model-catalog [--client]` | `herdr-jev models catalog [client]` prints the answer unchanged. | Prints `{available: false, reason, fallback}` with the built-in bypass and read-only arguments and exits with code 1. |
| `external-run --action worker-create`, `worker-settle`, `list` | Worker runs, `workers close`, `runs list`, and the Office swarm data. | No run is recorded; `runs list` shows local projections only. |
| `review-verify --scopes`, `review-judge --scope`, `review-findings` | `herdr-jev review`. | One `default` scope, with `review-status` for the status. |
| `policy-check --kind trust --path` | Automatic confirmation of the trust dialog. | The dialog is left for you. |
| `tool-env.json` in the generated directory | State and configuration directories. | The rules described in the variable tables. |

### Bypass Mode (`HERDR_JEV_BYPASS`)

By default (`HERDR_JEV_BYPASS=1`), every agent Herdr-Jev starts as an `advisor`, `implementer`, `bulk`, or `researcher` starts in the no-prompt (YOLO) mode of its CLI so workers do not stall waiting for interactive permission prompts. Arguments come from the Harness catalog (`bypassArgs`) with built-in defaults as fallback across both `launcher.ts` and `worker-run.ts`:

| Client | Bypass argument |
| :--- | :--- |
| Claude Code | `--dangerously-skip-permissions` |
| Codex | `--dangerously-bypass-approvals-and-sandbox` |
| Antigravity (`agy`) | `--dangerously-skip-permissions` |
| Kimi | `--yolo` |
| OpenCode | `--auto` |
| Kiro | `--trust-all-tools` (part of `kiro-cli chat`, never repeated) |

The bypass argument goes after the model and effort arguments and before the prompt text. A flag the stage already carries is never added twice. `model-resolve` is queried with the role as launched. Read-only roles (`reviewer` and `reader`) never receive write-bypass arguments on any launch path (`subagent`, `herdr_spawn_subagent`, `herdr_consensus`, inline/captured runs, `worker-run`, and the pipeline), and command builders strip any bypass, sandbox, or approval flags (`--auto` included) from `extraFlags`. Read-only arguments exist built in for Codex (`--sandbox read-only`) and Claude (`--tools Read,Glob,Grep`). For Antigravity and Kimi, a reviewer uses read-only flags when the Harness catalog provides `readonlyArgs`; without them it starts with no bypass arguments. A Kiro reviewer never receives `--trust-all-tools`. A prompt starting with `-` is passed with a leading space so it is never parsed as an option. Set `HERDR_JEV_BYPASS=0` to disable bypass flags and require interactive approvals.

### Trust Dialog Policy (`HERDR_JEV_AUTO_TRUST`)

When a new worker shows a repository trust dialog, the launcher asks `ai-harness policy-check --kind trust --path <worker cwd>`. The path sent is the absolute, symlink-resolved working directory of the worker; a directory that cannot be resolved is never sent (`trustPolicyReason: cwd_unresolved`). Automatic confirmation is refused (`trustPolicyReason: directory_flags_present`) when the command carries a directory option (`--cd`, `--cwd`, `--chdir`, `--add-dir`, `--workdir`, `--work-dir`, `--working-dir`, `--directory`, `--dir`, `--workspace`, or `-C` and `-w`), because the dialog could ask about a different folder than the one approved.

A directory printed in the dialog is compared with the checked directory (`~` expanded, symlinks resolved, truncated paths matched by visible portion); on mismatch nothing is sent (`trust_path_mismatch`). If `trusted: true`, the launcher moves the selection until the pane shows the cursor on `Yes, I trust` (verified after every key across two identical consecutive reads), presses Enter only then, waits for the agent prompt, and delivers the task (`trustConfirmed: true`). If `trusted: false`, the Harness cannot answer, the cursor cannot be verified, or `HERDR_JEV_AUTO_TRUST=0`, the result is `trustRequired: true` and no key is sent. Selection menus that are not trust dialogs, including command approval prompts, are never answered.

---

## Shared Rules, Lean ODD, Self-Improvement, and Shadow Routing

- **Shared Rules (`rules/jev-rules.yml`)**: Pure TypeScript evaluator (`src/rules/`, zero Claude API dependency) blocks commit attribution lines (co-author, "Generated with", including `-F` files and heredocs), secrets in written files, and extraneous docs in work repos (`README.md` excepted). It asks before `rm -rf`, `git push` to `main`/`master`, and force pushes, and warns on generic new file names. The Claude mod runs it on `tool.call` and `prompt.submit` behind the `rules` option (default on). Other CLIs call `herdr-jev rules check`, which reads hook JSON on stdin (3 s timeout) and exits `2` on deny. With `--client codex`, `ask` becomes exit `2` with a re-confirm message. On evaluator/config error, writes and `git commit` fail closed. Private overrides go in `~/.config/jev/rules.local.yml`. After editing `src/rules/core.ts` or the rules file, run `bun scripts/sync-rules.ts`.
- **Lean ODD (`src/odd/`, flag `odd`, default off)**: `/harness feature <name> <request>` opens a feature document at `~/.local/state/herdr-jev/features/<repo>/<feature>.md` (never inside the work repo) with fixed sections: `## Specs`, `## Tasks`, and `## Log`. Tools `harness_task_add(title, spec)` and `harness_task_done(task, evidence)` update it, and a task turns green only when the mod verifies concrete evidence (existing commit via `git cat-file`, test/command exit 0 in session, or cited changed files). Pure logic lives in `src/odd/index.ts` and syncs via `bun scripts/sync-rules.ts`.
- **Self-Improvement Proposals (`src/improve/`, flag `improve`, default off)**: Mines `~/.claude/failed-attempts.jsonl` and route/health events (`~/.local/state/herdr-jev/events.jsonl`) for failures seen 3 times across 2 sessions, writing proposals (`agent`, `runbook`, `skill`, or `rule`, with evidence and diff) to `~/.local/state/herdr-jev/proposals/`. Nothing changes until approved via the Jev pane or `herdr-jev improve mine|list|show|approve|reject`. Rejected proposals move to `proposals/quarantine/`.
- **Router Shadow (option `router`, `external` by default)**: Records what the harness judge would have routed for each Agent call in `~/.local/state/herdr-jev/route-shadow.jsonl`. `herdr-jev router compare` reports agreement against `EXTERNAL_ROUTE_LOG` (`~/.config/herdr-jev/external-route-log.jsonl`). Setting `router` to `harness` disables shadow mode.
- **Swarm Model (`src/swarm/`)**: Built-in pure swarm orchestration and SSE stream parsing module (`src/swarm/model.ts`, tested in `tests/swarm-model.test.ts`).

---

## Standalone Operation & Manual Installation

- **No AI-Harness Required**: Without `ai-harness-core`, Herdr-Jev runs cleanly in standalone mode. Structural usage metadata is sent via `ai-harness usage-record` only when the Harness is detected.
- **No Herdr Required**: Outside Herdr, `plan` prints execution plans, `statusline` and `hud` render in any terminal, and `subagent` runs inline in the current terminal. Multiplexer pane features (`route`, `subagent --tab`, `peer-message`, `workers`) require Herdr.
- **Zero-Cost Fallback**: If `TYPESAFE_API_KEY` is omitted, tasks triage via a deterministic local heuristic with 0ms network latency.

### Manual Herdr Plugin Link

```bash
herdr plugin link .
herdr plugin action list --plugin herdr-jev
```

### Default Installer Keybindings (`~/.config/herdr/config.toml`)

`./scripts/install.sh` appends keybindings only when `~/.config/herdr/config.toml` exists and does not yet mention `herdr-jev`:

- `prefix+j`: `herdr-jev.route` (Jev: Route Task)
- `prefix+J`: `herdr-jev.triad` (Jev: Full Triad Pipeline)
- `prefix+m`: `herdr-jev.models` (Jev: Models and Cascades)
- `prefix+s`: `herdr-jev.status` (Jev: Status)

Additional actions are declared in [`herdr-plugin.toml`](../herdr-plugin.toml).

### Packaged Agent Skill

[`skills/herdr-jev/SKILL.md`](../skills/herdr-jev/SKILL.md) is automatically symlinked by `./scripts/install.sh` to:

- `~/.agents/skills/herdr-jev` (Claude Code, Codex CLI, Cursor, OpenCode)
- `~/.gemini/config/skills/herdr-jev` (Antigravity)

---

## Environment Configuration Matrix

Copy [`.env.example`](../.env.example) to `.env` (gitignored, along with `.env.local`) for local overrides or run `herdr-jev detect --auto-config`.

At startup the CLI loads `~/.config/herdr/.env` and the repository `.env` without overwriting variables already set in the process environment. `herdr-jev review` strips `HERDR_JEV_*` variables loaded from those files before running verification and judges while preserving proxy and provider settings. While `HERDR_JEV_TEST_GUARD=1`, repository `.env` is ignored and tests require explicit temp `HERDR_JEV_CONFIG_DIR` and `HERDR_JEV_STATE_DIR` so tests never touch real home directories.

### `HERDR_JEV_*` Variables

Placeholders like `<CLIENT>` are upper-cased client names with non-alphanumeric characters replaced by `_`.

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `HERDR_JEV_DEADLINE_MS` | `1000` | Strict deadline in ms for Jev queries (falls back to `HARNESS_ROUTER_DEADLINE_MS`). `herdr-jev calibrate -w` writes a calibrated value. |
| `HERDR_JEV_BYPASS` | `1` (on) | Auto-approve permissions across `claude`, `codex`, `agy`, `kimi`, and `opencode` for non-reviewer roles. Set `0`, `false`, `off`, or `no` to ask interactively; any value other than `1`, `true`, `on` or `yes` is also treated as off. |
| `HERDR_JEV_AUTO_TRUST` | `1` (on) | Auto-confirm repository trust dialogs when approved by Harness `policy-check`. Set `0`, `false`, `off`, or `no` to disable. |
| `HERDR_JEV_ALLOW_ALIASES` | off | Security gate enabling custom client aliases and binary overrides (`1`, `true`, `yes`, `on`). |
| `HERDR_JEV_ENABLE_ALIASES` | off | Fallback alias gate read when `HERDR_JEV_ALLOW_ALIASES` is unset. |
| `HERDR_JEV_ALIASES` | unset | JSON object mapping alias to base client, e.g. `{"claude-wrapper":"claude"}`. |
| `HERDR_JEV_ALIAS_<NAME>` | unset | Maps one alias to a base client (`HERDR_JEV_ALIAS_CLAUDE_WRAPPER=claude`). |
| `HERDR_JEV_BIN_<CLIENT>` / `HERDR_JEV_<CLIENT>_BIN` | default binary | Executable used for that client or alias when aliases are enabled. It applies to the commands Jev builds and runs itself: the read-only reviewer of a pipeline, inline subagents, captured MCP runs, the readiness probe and the checks that a client is installed. `panes start` workers run the fixed names `codex`, `agy`, `kimi`, `claude` and `opencode`, and a pane launched with `herdr agent start` runs the canonical executable of its agent kind and only receives the arguments, so the override is not applied to either; the pane launch prints a warning. |
| `HERDR_JEV_<CLIENT>_<ROLE>` | `config/models.json` | Model override for a role (`ADVISOR`, `IMPLEMENTER`, `REVIEWER`, `RESEARCHER`, `BULK`). |
| `HERDR_JEV_<CLIENT>_EXHAUSTED` | unset | `1` marks a non-Codex client as quota-exhausted during `detect`. |
| `HERDR_JEV_CROSS_HARNESS` | unset | Delegation scope: `0`/`off`/`disabled` (self-only), `1`/`auto` (Jev decides), comma/JSON peer list, or directional mapping (`claude:codex,antigravity;codex:claude`). |
| `HERDR_JEV_RECOMMENDED_<ROLE>` | unset | Forces the client Jev recommends for a role in cross-harness delegation. |
| `HERDR_JEV_SPLIT_SUBAGENTS` | `1` in Herdr, `0` outside | `1` split pane, `0` inline native harness. `--split` / `--no-split` take precedence. |
| `HERDR_JEV_SPLIT_DIRECTION` | `auto` | `right` or `down` forces split direction unless `HERDR_JEV_LAYOUT=grid`. |
| `HERDR_JEV_LAYOUT` | `grid` | `grid` tiles workers as a balanced grid; `role` uses role-based directions (`down` for reviewers, `right` otherwise). |
| `HERDR_JEV_READY_TIMEOUT_MS` | `45000` | Wait deadline for a newly launched worker pane to show its native prompt. |
| `HERDR_JEV_PROMPT_START_GRACE_MS` | `20000` | How long a launch keeps watching a worker after `herdr agent prompt` reports `agent_prompt_stalled` (herdr's own 5 s start window) before it treats the prompt as unsent. Whole milliseconds, capped at 120000; any other value uses the default. A worker that reaches `working`, `blocked` or `done` inside the window counts as delivered and the prompt is never resent. `0` checks once. |
| `HERDR_JEV_SOURCE_PANE_ID` | unset | Source pane override set by the plugin pane launcher. |
| `HERDR_JEV_PROBE_RECHECK_MS` | `1000` | Pause, in milliseconds (0 to 30000), between the two probes that `agents` and `agents prune` need to see that nothing listens at the socket of a record before calling it dead. |
| `HERDR_JEV_STATE_DIR` | `~/.local/state/herdr-jev` | State root for runs, HUD events, grid workers, `review/`, `daily/`, `standup/`, and `notify/`. Resolution order: `HERDR_JEV_STATE_DIR` -> `HERDR_PLUGIN_STATE_DIR` -> Harness `tool-env.json` -> `~/.local/state/herdr-jev`. |
| `HERDR_JEV_CONFIG_DIR` | `~/.config/herdr-jev` | Directory for user-scoped `routing.json`, `models.local.json`, overrides, and quota state. |
| `HERDR_JEV_DECIDE` | unset | Default decide mode for supervised children (`yolo` or `permission`) when `--decide` is not given. |
| `HERDR_JEV_SUPERVISE` | enabled | `0`, `false`, `off`, or `no` stops `subagent` from starting the supervisor automatically. |
| `HERDR_JEV_STALL_MINUTES` | `20` | Minutes without pane output change while `working` before the parent is told the child stalled. |
| `HERDR_JEV_NOTIFY` | enabled | `0`, `false`, or `off` disables `notify`. |
| `HERDR_JEV_NOTIFY_COOLDOWN_S` | `600` | Per-pane cooldown in seconds between notifications. |
| `HERDR_JEV_NOTIFY_HOOK` | unset | Executable called with `title`, `body`, `pane`, `reason` after the native notification (5 s limit). |
| `HERDR_JEV_ESCALATE_BLOCKED` | off | `1` lets `notify` and Office report high-confidence blocked agents to Herdr. |
| `HERDR_JEV_OFFICE_JEV` | enabled | `0`, `false`, or `off` disables the Jev classification layer in Jev Office. |
| `HERDR_JEV_TIMEOUT_MS` | `5000` | Timeout of the `overview --json` poll in Jev Office. Values below `250` are raised to `250`, values above `2147483647` are lowered to it, and invalid or non-positive values use the default. |
| `HERDR_JEV_POLL_MS` | `3000` | Interval of the `overview --json` poll in Jev Office, bounded like `HERDR_JEV_TIMEOUT_MS`. |
| `HERDR_JEV_BIN` | `herdr-jev` | Executable used by plugin scripts and Jev Office. |
| `HERDR_JEV_PLACEMENT` | `overlay` | Placement used by `herdr-plugin/open-pane.sh`; manifest actions set `tab`. |
| `HERDR_JEV_RESUME_CLIENT`, `HERDR_JEV_RESUME_SESSION` | unset | Set by session picker for resume pane (`claude`, `codex`, `kimi`, `opencode`). |
| `HERDR_JEV_ENABLE_OPENCODE` | off | `1` lets `detect` treat OpenCode as configured. |
| `HERDR_JEV_EXCLUDE_CLIENTS` | unset | Comma-separated clients excluded from `detect` recommendations and routed execution stages. |
| `HERDR_JEV_TEST_GUARD` | unset | `1` blocks real Herdr mutations and real agent launches (used by `tests/preload.ts`). |
| `HERDR_JEV_CLI` | `bun src/cli.ts` | Command `scripts/smoke.sh` runs instead of the checkout CLI. |
| `HERDR_JEV_STATUSLINE_STYLE` | `powerline` | Statusline shape: `arc` (`hairline`), `minimal` (`compact`), or `powerline` (`pill`, `capsule`). Input is trimmed and case-insensitive; unknown values use `powerline`. Caller `style` option, then saved `state.style`, takes priority over the environment value. |
| `HERDR_JEV_STATUSLINE_THEME` | `arc` | Statusline palette: `tokyo-night` (`tokyonight`), `catppuccin` (`catppuccin-mocha`, `mocha`), `rose-pine` (`rosepine`), `nord`, `dark` (`neutral`), or `arc` (fallback). Input is trimmed and case-insensitive; underscores are treated as hyphens. Caller `theme` option, then saved `state.theme`, takes priority over the environment value. |
| `HERDR_JEV_STATUSLINE_CAPS` | `powerline` | Segment caps: `round` (`rounded`, `pill`, `capsule`), `minimal` (`flat`, `none`), or `powerline` (fallback). Input is trimmed and case-insensitive. Caller `caps` option, then saved `state.caps`, takes priority over the environment value. |
| `HERDR_JEV_STATUSLINE_HUD` | `auto` (`off` when style is `minimal`) | HUD mode: `on` (`always`, `1`, `true`), `off` (`never`, `0`, `false`), or `auto` for any other value. Input is trimmed and case-insensitive. Caller `hud` option, then saved `state.hud`, takes priority over the environment value. |
| `HERDR_JEV_STATUSLINE_ASCII` | off | ASCII-only output: `1`, `true`, `yes`, or `on` enables; `0`, `false`, `no`, or `off` disables. Input is trimmed and case-insensitive; empty or unrecognized values act as unset (off by default). Caller `ascii` option, then saved `state.ascii`, takes priority over the environment value. |
| `HERDR_JEV_STATUSLINE_COLOR` | default terminal color depth | Set to `256` (case-insensitive after trimming) to use 256-color ANSI codes; every other value uses the normal color codes. This variable only selects color depth and is read directly from the environment; caller options and saved state do not override it. Color enablement is controlled separately by caller `noColor`, saved `state.noColor`, and terminal color detection. |

### Related Variables

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `TYPESAFE_API_KEY` | Env / opt-in vault / fallback | TypeSafe Jev System One key (~260ms response). Falls back to deterministic local heuristic when absent. |
| `TYPESAFE_VAULT_ENTRY` | unset | Optional secret-vault entry passed to `vault get "$TYPESAFE_VAULT_ENTRY"` when `TYPESAFE_API_KEY` is unset. |
| `TYPESAFE_DEFAULT_MODEL` | `jev-1.13.0` | Pinned TypeSafe Jev model version. |
| `AI_HARNESS_ROOT`, `AI_HARNESS_CORE_PATH` | auto-discover | Path to `ai-harness-core`. |
| `EXTERNAL_ROUTE_LOG` | `~/.config/herdr-jev/external-route-log.jsonl` | External router JSONL log read by `herdr-jev router compare`. |
| `AI_HARNESS_GENERATED_DIR` | `~/.local/share/ai-harness/generated` | Directory holding `tool-env.json` written by `harness apply`. |
| `AI_HARNESS_TEST_GUARD` | unset | `1` is honored identically to `HERDR_JEV_TEST_GUARD`. |
| `HERDR_BIN_PATH` | `herdr` | Herdr executable path. |
| `HERDR_PLUGIN_ID` | `herdr-jev` | Plugin ID used to scope `HERDR_PLUGIN_*` variables. |
| `HERDR_PLUGIN_CONFIG_DIR` | `~/.config/herdr/plugins/config/herdr-jev` | Directory holding `standup.md`. |
| `HERDR_PLUGIN_STATE_DIR` | unset | State directory supplied by Herdr to plugin processes. |

---

## Harness & Quota Auto-Discovery

```bash
herdr-jev detect               # Probe installed harnesses, versions, and quota health
herdr-jev detect --json        # Structured JSON for scripts and agents
herdr-jev detect --auto-config # Generate or update .env with healthy detected harnesses
```

---

## Internal & Plumbing Command Reference

`herdr-jev --help` shows the 8 everyday commands (`setup`, `radar`, `status`, `pin`, `route`, `daily`, `review`, `models`). Run `herdr-jev commands` (or `herdr-jev commands --json`) to list every internal and plumbing command.

### Triage, Planning, and Calibration

| Command | Purpose |
| :--- | :--- |
| `triage <task> [-j, --json]` | Classifies complexity (`trivial`, `routine`, `moderate`, `architectural`), research need, effort (`standard`, `high`, `xhigh`), and recommended pipeline (`direct` or `triad`). |
| `plan <task>` | Prints advisory `stages` and canonical `executionStages` (`-c`, `--source-pane`, `-t/--triad`, `--model`, `--available-models`, `--cross-harness`, `-j/--json`). |
| `route <task>` | Triages, plans, and launches canonical stages in Herdr panes (`--tab`, `--split`, `--cwd`, `--wait`, `--verify-command-json`, `--timeout-ms`, `-d/--direction`, `--cross-harness`, `--council off\|auto`). |
| `context [--json]` | Resolves source pane, workspace, and repository without launching anything. |
| `route-turn <turn>` | Pre-flight turn routing (`-c/--client`, `-j/--json`, `--prompt`, `--cold`, `--deadline <ms>`, `--mode off\|shadow\|active`, `--record`). |
| `filter-capabilities <query>` | Ranks relevant Skills and MCP servers via Jev System One with lexical fallback (`--cwd`, `--kind both\|skills\|mcps`, `--limit`, `--no-jev`, `--json`). |
| `prewarm` | Opens the TypeSafe connection pool ahead of real turns. |
| `calibrate` | Measures network latency to `api.typesafe.ai` (`-s/--samples`, `--spacing`, `--margin`, `--ceiling`, `-w/--write-env`). |
| `detect` | Probes installed harnesses and quotas (`-j/--json`, `-w/--write-env`, `-a/--auto-config`). |

### Runs & Workers

| Command | Purpose |
| :--- | :--- |
| `run-status <id>` / `runs get <id>` | Reconcile deadlines, refresh `~/.local/state/herdr-jev/<run-id>/run.json`, and print `{run, projection}`. |
| `run-resume <id>` | Observes an existing attempt and continues verified dependencies (`--timeout-ms`, `--verify-command-json`, `--cwd`, `--cross-harness`, `--council off\|auto`). |
| `runs list [--limit <n>] [--json]` | Merges local projections with `ai-harness external-run --action list`, newest first. |
| `runs retry <id> --from-failed` | Retries only `failed`, `unknown`, and `blocked` stages. |
| `workers list [-j, --json]` | Lists tracked grid workers per caller pane with live agent status. |
| `workers close [--pane <id>] [--all-idle] [--yes]` | Plans or executes closing of idle/done tracked workers and settles Harness runs. |

### `subagent`, `peer-message`, and `peer-read`

```sh
herdr-jev subagent "<prompt>" [-c <source>] [-t <target>] [-r <role>] [--tab | --split | --no-split]
  [--name <handle>] [--model <id>] [--effort standard|high|xhigh] [--source-pane <id>]
  [--cwd <path>] [-d auto|grid|right|down] [--cross-harness <mode>] [-p] [--worktree [name]]
  [--decide yolo|permission]

herdr-jev supervise [--stall-minutes <n>] [--debounce-ms <ms>] [--tick-seconds <n>] [--once]

herdr-jev peer-message <agent> "<text>" [--wait] [--lines <n>] [--timeout-ms <ms>]
herdr-jev peer-message --all "<text>" [--exclude <handle,handle>] [--wait] [--lines <n>] [--timeout-ms <ms>]
herdr-jev peer-read <agent> [--wait] [--lines <n>] [--timeout-ms <ms>]
```

- **Worktree (`--worktree [name]`)**: Creates sibling directory `<repository>-wt-<slug>` on branch `wt/<slug>` from `HEAD` (slug regex `^[A-Za-z0-9][A-Za-z0-9._-]*$`, no `/`, `..`, trailing `.`/`.lock`, or `codex/`). Existing worktrees on `wt/<slug>` are reused; Herdr-Jev never deletes worktrees.
- **Readiness wait**: Polls every 500 ms up to `HERDR_JEV_READY_TIMEOUT_MS` (45 s) until `idle` and native prompt visible (`›` Codex, `❯`/`>` Claude, lone `>` Antigravity).
- **Slow prompt start**: When `herdr agent prompt --wait` fails with `agent_prompt_stalled` (no `working` or `blocked` state within herdr's 5 s), the launch polls the agent every 500 ms up to `HERDR_JEV_PROMPT_START_GRACE_MS` (20 s). If the worker starts or already finished a short turn, the prompt counts as delivered; otherwise the previous behaviour applies (one resend when the prompt is not visible, `promptPending` when it is).
- **Peer turns**: `peer-message` accepts turns only when `idle` or `done`; `--lines` defaults to 2000 (1..100000); `--timeout-ms` defaults to 900000 (1..3600000).

### Child supervision (`--decide`, `supervise`)

A child opened with `subagent --tab|--split` (or MCP `herdr_spawn_subagent` with a tab or split `layout`) is supervised. Its record in the grid state (`<stateDir>/grid/<callerPane>.json`) stores the parent pane (`callerPaneId`), the handle, the original objective (collapsed, redacted, 500 characters) and the decide mode. The decide mode, and the pane's `jev_decide` token, are written only once the launch is acknowledged and any trust dialog is handled, so a child that is still starting is never reported. A launch that ends with `promptPending` (or any earlier failure) is not supervised and carries no `jev_decide`; messaging it later with `peer-message` does not start supervision, and the office keeps notifying the human for it. Captured and inline runs are not supervised.

- **Decide mode**: `--decide yolo|permission` (MCP field `decide`). Without it, the mode follows the parent: `HERDR_JEV_DECIDE`, else the parent pane is probed. A readable status footer wins: the `⏵⏵ bypass permissions on` line among the last five status lines means `yolo`, while any other mode line (`⏵⏵ accept edits on`, `⏸ plan mode on`, `? for shortcuts`) means `permission`. When the footer says nothing about the mode, `herdr pane process-info` is read and only the client's own leader process counts (the foreground process whose pid is the process group leader, or the single client process), carrying a bypass flag such as `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, `--yolo` or `--permission-mode bypassPermissions`; a bypass flag on a tool the parent ran through its shell does not count. An unreadable or unknown parent is `permission`; `HERDR_JEV_BYPASS` is never consulted. The spawn JSON reports `decide` and `decideSource`.
- **Supervisor**: `herdr-jev supervise` is one detached process per Herdr socket, guarded by `<stateDir>/supervise-<hash>.lock`. The first supervised spawn starts it automatically (`supervisor: "started"`, `"already_running"` or `"disabled"` in the spawn JSON; log in `<stateDir>/supervise.log`). Set `HERDR_JEV_SUPERVISE=0` to disable the automatic start and run it yourself. It subscribes to `pane.agent_status_changed` through the wake watcher, so a stop is noticed within the debounce window (1 s) plus one read; a tick (`--tick-seconds`, default 60, at least 5) re-checks states, retries queued notices, re-sends sidebar badges before their one hour lifetime ends and drops stored state for children that are neither registered nor listed by `herdr agent list` (a registry read that misses a live child keeps its state). Wakes, resyncs and ticks run one at a time. `--once` runs one pass and exits.
- **What it reads**: `herdr agent get` for the state, `agent read` (`visible` when blocked, `recent` otherwise) for the text and `agent explain --json` for the matched detection rule. The deterministic summary has a state (`question`, `approval`, `error`, `stalled`, `done`), a one-line reason, the literal prompt text and the visible options. A finished child whose last message ends in a question is reported as `question`. A child that is `done` or `idle` is an `approval` only when a question line sits directly above an option list that ends the output, and an `error` only when the last meaningful line is one; the bare words approve, approval and permission count only while the child is `blocked`. An `idle` child that never worked is ignored.
- **Stall**: while a child is `working`, a hash of its pane tail (ANSI, chrome, spinner glyphs and elapsed times removed; progress counters such as `Processed 1200/50000` are kept) is compared every 2 minutes. When it has not changed for `--stall-minutes` (default 20, or `HERDR_JEV_STALL_MINUTES`), one `stalled` notice is sent per episode.
- **Delivery**: notices go through `converseWithPeer`, so the parent's turn reservation, idle/done requirement and human-draft hold apply. A busy parent keeps the notice queued and it is sent when the parent's own status changes, or on the next wake or tick of the child. An uncertain submission is never replayed. A stale notice is dropped if the child resumes working.
- **Dedupe**: one notice per distinct stop (state, normalized text, options). The same question is not repeated until the child works again. State survives a supervisor restart (`<stateDir>/supervise/state-<hash>.json`).
- **`yolo`**: the notice carries the child's original objective and tells the parent to decide itself, answer with `herdr-jev peer-message <agentName> "<answer>"` (or `herdr agent send-keys <agentName> <option number> enter` while the child is blocked on a native dialog) and not to stop or hand the decision to the user until the objective is executed. It never reaches the human escalation path.
- **`permission`**: the notice tells the parent to ask the user and not decide alone, and for `question`, `approval` and `error` stops the `notify` path also fires (native notification, `HERDR_JEV_NOTIFY_HOOK`, optional escalation) with the question, subject to `HERDR_JEV_NOTIFY_COOLDOWN_S` per child pane. The notice states what really happened: the user was alerted, no new alert was sent because the pane is still in its cooldown, or the notification path failed and the parent must tell the user itself.
- **Sidebar**: the child pane gets `jev_attention` (`needs-you` in permission mode or `needs-parent` in yolo mode while it waits, `working`, `stalled`, `done`) and `jev_attention_reason` through `herdr pane report-metadata`. A `stalled` badge stays until the pane output changes, and every badge is re-sent at half of its one hour lifetime, always together with `jev_decide`. The office never raises its own notification for a pane whose `jev_decide` is `yolo` or whose `jev_attention` is `needs-parent`.

### Overview, Agents, HUD, StatusLine, Adapters & Daily

| Command | Purpose |
| :--- | :--- |
| `overview [--json] [--attention] [--watch]` | Live project, pane, branch, state, model, quota, and run overview without model calls. |
| `agents [--caller <pane>] [--all] [--json [--with-hidden]]` | Tracked swarm agents grouped by project with commit/uncommitted counts (`C/U`). Records proven dead, and legacy records that are stale (absent from a server-wide listing and idle for over 24 hours), are hidden unless `--all` is given, which lists them with `dead` or `stale` in the `STATE` column (`"dead": true` or `"stale": true` in `--json`). `--json` stays a bare array of project groups; `--json --with-hidden` prints `{"groups": [...], "hidden": {"total", "dead", "stale"}}` instead. |
| `agents prune [--apply] [--dry-run] [--json]` | Lists, and with `--apply` removes, the tracked worker records proven dead. A dry run is the default, `--apply` together with `--dry-run` is rejected. See [Stale worker records](#stale-worker-records). |
| `hud [--once] [--json] [--tab agents\|evidence\|health] [--interval <ms>]` | Shared cross-harness terminal HUD for Agents, Evidence, and Health. |
| `statusline [--width <cols>]` | Renders the Arc-calm 1–2 line status line for Claude Code and Antigravity (`agy`) from stdin JSON and local Jev state. |
| `statusline install [--target claude\|agy\|all] [--dry-run] [--uninstall]` | Installs or restores `statusLine.command` in Claude Code and/or Antigravity `settings.json` with backup. |
| `adapter install <target> [--dry-run]` | Installs native harness adapters (e.g. `opencode` plugin to `~/.config/opencode/plugins/herdr-jev.js`). |
| `theme install [--target pi,opencode,kimi,codex] [--mode dark\|light] [--activate] [--dry-run]` | Adds the Arc palette as `arc` and `arc-light` themes (Pi, OpenCode, Kimi, Codex syntax). Only new files unless `--activate`, which sets just the client's active-theme key. Kiro and Antigravity have no custom theme support. See [themes.md](themes.md). |
| `theme status [--json]` / `theme uninstall [--target <list>] [--dry-run]` | Shows theme files and active-theme state; uninstall restores the previous value (if unchanged) and removes only the files install created. |
| `daily [--json] [--md] [--plain] [--project <name>] [--since <iso>] [--write]` | Deterministic end-of-day summary per agent (`<stateDir>/daily/YYYY-MM-DD.md`, mode `0600`). See [daily.md](daily.md). |

#### Stale worker records

Every worker record written to `<stateDir>/grid/<callerPane>.json` when a worker pane is launched carries `server`: the real path of the Herdr socket the pane was created on (`HERDR_SOCKET_PATH`, else the session socket under `~/.config/herdr`, symlinks resolved) and the instance of that socket file (`<inode>:<birth time in ns>`). A restart of the Herdr server binds a new socket file, so a record whose `server` no longer matches the file at its socket was made by a server that is gone. Herdr exposes no server id or pid, which is why the socket file is the identity. When the filesystem has no birth time the instance falls back to the change time and `server` carries `"weak": true`; a weak identity is never used to call a record dead. When the socket cannot be resolved or inspected (a missing file, no inode, a named pipe path on Windows) no `server` is recorded.

`herdr pane list` talks to the server of the environment that runs it (`HERDR_SOCKET_PATH` or `HERDR_SESSION`), not to the server that created a record. The rules below therefore compare the socket of the listing with the socket of the record before they trust the listing. The listing is bound to the real path and instance of the socket it was read from: both are resolved before and after the listing, and if they differ (for example a socket symlink that was retargeted meanwhile) the listing is fetched once more, and discarded when it is still unstable. A listing from the recorded socket is also only trusted while that socket still holds the instance the listing came from.

A record is **provably dead** only when all of these hold:

1. It has a strong `server`. Records written before this field existed (legacy records) are never dead: they stay in `agents --all` and are never removed.
2. A server-wide `herdr pane list` of the current environment succeeded and lists neither the record's pane id nor its terminal id. A listing limited to one tab, or no listing at all, proves nothing.
3. Either the listing was read from the real path in `server`, that socket still holds the instance of the listing and differs from the one in `server` (the server was replaced), or, for the recorded socket, one of these holds:
   - `herdr pane list` run explicitly against it (`HERDR_SOCKET_PATH=<recorded socket>`) answers, does not list the pane or its terminal, and the socket holds a different instance;
   - no listing can be had and nothing listens at the recorded path (the file is absent or the connection is refused), seen twice with a pause between the two probes (one second, `HERDR_JEV_PROBE_RECHECK_MS`). A socket that answers the second probe is classified again from a fresh listing, because a server that is handing its panes over removes the socket for a moment before the new one binds it.

   Any other combination is kept: a server still answering at another socket, an unreadable socket, a socket still holding the same instance, a handoff that kept the pane.

A pane that survives a server restart (for example a live handoff) stays listed, so its record is alive whatever its `server` says.

A legacy record is **stale** when a server-wide `herdr pane list` succeeded and lists neither its pane id nor its terminal id, and its grid file has not been modified for more than 24 hours. That is a display heuristic, not proof: a legacy record does not say which server it belongs to, so it could be a worker of another running Herdr session. It is therefore only ever hidden, never removed. With no listing, a failed listing, a listing limited to one tab, or a recently modified file, legacy records are all shown.

`agents` hides provably dead records and stale legacy records and ends with `N hidden (D proven dead, S stale) · agents --all shows them`. `agents --all` shows every record, marking the dead ones `dead` and the stale legacy ones `stale` (two distinct marks, `"dead": true` and `"stale": true` in `--json`). Neither command writes anything for this classification; the older cleanup of records whose own caller pane is listed but whose pane is gone is unchanged.

`agents prune` is the only command that removes records, and only the provably dead ones. It prints the count of provably dead, legacy (kept, stale or not), unverifiable (kept: a weak identity, a server that is still present, unreadable or answering elsewhere, or no server-wide listing) and alive records, then one line per record it would remove. Without `--apply` nothing changes. With `--apply` it removes exactly the listed records, matching the caller file, the pane id and the recorded `server` under the grid lock, so a record rewritten in the meantime is left alone, and only then settles the worker run of each record it really removed as `closed`. A run that cannot be settled keeps its record in the file, with a retry count, for a later prune (three attempts at most). Legacy records, stale or not, are never touched.

#### HUD Agents tab: project groups, run ladder, and keys

- **Project groups**: runs are grouped by working directory (`▸ project  1 running · 1 failed · 1 done`). Projects with live work come first; inside a project, running runs sort before waiting/blocked, then finished ones. The tab caps itself at 6 projects × 4 runs (`HUD_MAX_PROJECT_GROUPS`, equal to the Swarm Grid threshold) and says how many were hidden: `+N more` under a project for runs past the per-project cap, and `+1 more project` / `+N more projects` after the list for projects past the project cap. Above 6 agents the tab switches to the Swarm Grid instead.
- **Run ladder**: every run row ends in a 4-rung meter, `▰▰▰▱ 3/4`: `started` → `working` (tool calls seen) → `verified` (a passing `test`/`lint`/`build` receipt) → `done`. A run that failed, or whose only receipts are failing ones, renders the meter in the error tone. The ladder is derived at render time from existing run events and receipts, so `hud --json` is unchanged.
- **Keys**: `1` / `2` / `3` jump to a tab, `h` / `l` or `Tab` cycle tabs (wraps), `q` quits. A one-line glyph legend sits above the footer when there is room.

<p align="center">
  <img src="screenshots/hud-agents-ladder.png" alt="HUD Agents tab grouped by project with per-run ▰▰▰▱ ladder meters and a glyph legend" width="760" />
</p>

> These HUD ideas (project-grouped queue with running-first ordering and row caps, a fixed-length pipeline ladder shown as `reached/total`, a documented single-width glyph vocabulary, and h/l navigation) were inspired by the terminal dashboard of [Pilot](https://github.com/qf-studio/pilot) (BSL 1.1). Only the ideas were adapted; the implementation is original and no Pilot code or assets are included.

### Standup, Inbox PR Alerts, Notify & Classify-Pane

- **`standup`**: Sends daily instructions from `standup.md` to eligible `idle`/`done` panes (`--file`, `--dry-run`, `--yes`, `--auto`, `--force`, `--pane`, `--json`). Variables: `{{date}}`, `{{project}}`, `{{branch}}`, `{{agent}}`. See [standup.md](standup.md).
- **`inbox watch-pr <ref> --session <key> [--interval <s>] [--once]`** / **`inbox list`**: Watches GitHub PR transitions via authenticated `gh` and writes deduplicated alerts into the Harness inbox.
- **`notify`**: Sends deduplicated native Herdr notifications and optional `HERDR_JEV_NOTIFY_HOOK` callbacks for `--attention now` panes with per-pane cooldown (`HERDR_JEV_NOTIFY_COOLDOWN_S`, default 600 s). Supports `--dry-run`, `--json`, `--release`, `--release-stale`, `--release-all`.
- **`classify-pane --json`**: Classifies redacted terminal pane JSON from stdin into `{ state, stateConfidence, attention, attentionScore, blockedReason, activity, jevMs, model }`. See [jev-office.md](jev-office.md).

### Models, Pins, Quotas, Scheduling & MCP

| Command | Purpose |
| :--- | :--- |
| `pin set <sourceTier> <client>/<model> [--effort <e>] [--fallback auto\|strict]` | Writes a persistent route pin into `~/.config/herdr-jev/routing.json`. |
| `pin list [--json]` / `pin unset <sourceTier>` | Lists or removes user routing pins. |
| `models list [--json] [--client <c>]` | Shows configured models, user overrides, and fallback cascades. |
| `models sync [--dry-run] [--offline] [--json]` | Probes installed CLIs and reconciles user-scoped `~/.config/herdr-jev/models.local.json` (mode `0600`) without modifying git or user pins. |
| `models sync-schedule <install\|status\|remove> [--backend systemd\|launchd\|crontab] [--hour <h>] [--minute <m>]` | Manages the daily background model sync timer. |
| `models set <client>.<role> <model>` | Saves a local role override. |
| `models classify <client> <model>` / `models scan [client]` / `models catalog [client]` | Classifies a model via Jev, lists known models, or queries `ai-harness model-catalog`. |
| `quota status` / `quota exhaust <client> <model> [-m <min>]` / `quota reset [client]` | Views usage snapshots and manages model circuit breakers. |
| `studio`, `effort`, `sessions`, `pending` | Companion workflows; see [companions.md](companions.md). |
| `mcp` | Starts the MCP stdio server (`herdr_triage`, `herdr_plan`, `herdr_spawn_subagent`, `herdr_peer_message`, `herdr_peer_read`, `herdr_clink`, `herdr_consensus`, `herdr_decide`, `herdr_gate`, `herdr_execution_guard`, `herdr_verify_contract`, `herdr_fit_check`). |
| `diff-gate` | Fast Jev metadata hygiene pre-filter over local git diff with secret blocking (`--base`, `--staged`, `--stdin`, `--message`, `--assert`, `--min-p`, `--json`). |

---

## MCP Capability Tags (`mcp-profile`)

`herdr-jev mcp-profile` turns a task and working directory into abstract MCP capability tags without storing private server names or hosts in the repository:

```bash
herdr-jev mcp-profile --task "<task text>" --cwd <dir> --json
herdr-jev mcp-profile --task "<task text>" --cwd <dir>         # comma-separated tags
herdr-jev mcp-profile --task "<task text>" --offline           # deterministic fallback
herdr-jev mcp-profile --cwd <dir>                              # cwd markers only
```

Vocabulary (in output order): `memory`, `context`, `docs`, `design`, `browser`, `bi`, `windows`, `messaging`, `media`, `cloud-gpu`, `reasoning`, `orchestration`, `evaluation`, `social`.

- **Task keywords**: Accent- and case-insensitive phrase patterns (`screenshot` -> `browser`, `documentação` -> `docs`), excluding generic stems.
- **Jev triage**: `needsResearch` -> `context`; effort `high`/`xhigh` -> `reasoning`.
- **Working directory markers**: `playwright.config.*` / `cypress.config.*` -> `browser`; `*.pbix` / `*.pbit` -> `bi`; `components.json` / `.storybook` -> `design`.

---

## Pre-Flight Turn Routing & Resilient Engine (`route-turn`)

In ~330ms, `herdr-jev route-turn` evaluates four decisions before a turn begins:

| Decision | How It Is Evaluated |
| :--- | :--- |
| **Model Tier** | Derived via `scoreQuantile(probabilities, 0.60)` over difficulty situations, with floor on broad scope. |
| **Effort Budget** | Derived from the difficulty quantile (`low`, `medium`, `high`, `xhigh`). |
| **Tools Offered** | Absolute Noul bar for write/execute tools (`Bash`, `Edit`, `Write`); read tools admitted from ranking tail ($p \ge 0.25$). |
| **Skill Suggested** | Ranked choice over catalog, gated by 4 request-shape Nouls (`acts_on_system`, `follows_procedure`, `prose_suffices`, `produces_artifact`). |

Key transport safeguards:

1. **Socket-Preserving Deadline**: `Promise.race` returns a 0ms fallback on timeout without aborting the underlying fetch, keeping HTTP keep-alive / TLS sockets warm in the pool and storing late responses in the LRU cache.
2. **Bimodal Quantile Scoring (0.60)**: Cuts under-provisioning on complex architectural tasks from 31.5% to 1.9%.
3. **4th Gate (`produces_artifact`)**: Unlocks advisory, architecture, and review skills without requiring shell execution (94.4% skill routing accuracy).
4. **Prefix Cache Preservation**: Appends `<skill_relevance>` strictly after the system prompt cache breakpoint (`systemPromptParts`).
5. **Double Handshake Prewarming**: `herdr-jev prewarm` amortizes cold TLS handshakes (~1,150ms -> ~275–340ms).

---

## Subagent Execution, Cross-Harness Delegation & Custom Aliases

### Split Pane vs Inline Mode

| Attribute | Native Inline Mode (`--no-split`) | Herdr Split Pane Mode (`--split`) |
| :--- | :--- | :--- |
| **Execution Context** | Current terminal session | Dedicated Herdr multiplexer pane |
| **Visibility** | Live tool calls and output inline | Isolated scrollback in grid or split pane |
| **Layout** | Current buffer | Balanced grid by default; `right`/`down` or `HERDR_JEV_LAYOUT=role` |
| **Recommended Scope** | Quick searches, standalone CLIs | Deep research, multi-file refactors, Triad pipelines |

### Cross-Harness Delegation & Quota-Safe Cascade

Configure via `HERDR_JEV_CROSS_HARNESS`:

- **Disabled**: unset, `0`, `false`, `off`, `none`, `disabled` (`subagent` treats unset as `auto`).
- **Auto**: `1`, `true`, `on`, `auto` (Jev selects optimal peer per role).
- **Ordered Peer Array**: `HERDR_JEV_CROSS_HARNESS="codex,antigravity"` or JSON `["codex","antigravity"]`.
- **Directional Mapping**: `HERDR_JEV_CROSS_HARNESS="claude:codex,antigravity;codex:claude"`.

When a target peer exhausts quota or trips a circuit breaker:
1. **Intra-client cascade**: Steps down the target client's fallback chain.
2. **Cross-harness cascade**: Falls through to the next healthy peer in priority order.
3. **Host fallback**: Safely returns to the caller's source harness so execution never stalls.

### Custom Client Aliases & Wrappers

Enable with `HERDR_JEV_ALLOW_ALIASES=1`:

```bash
export HERDR_JEV_ALLOW_ALIASES=1
export HERDR_JEV_ALIASES='{"claude-wrapper":"claude","claude-alt":"claude"}'
export HERDR_JEV_BIN_CLAUDE_WRAPPER="claude-wrapper"
```

Names containing `claude`, `codex`, `agy`, `kimi`, or `opencode` inherit their base client's flag conventions and model catalog automatically.

---

## Persistent Agent-to-Agent Conversations

`herdr-jev subagent "Review this design" --target claude --model sonnet --effort high --tab` opens a peer in a new tab and returns `agentName`. Continue on the same native session with `herdr-jev peer-message <agentName> "..." --wait` and `herdr-jev peer-read <agentName>`.

- Use `--name <stable-handle>` (or MCP `agentName`) as a single-dispatch key backed by an atomic zero-byte fence so retries retain the existing peer instead of duplicating tabs.
- Explicit targets forbidden by `HERDR_JEV_CROSS_HARNESS` fail before launch rather than silently substituting another client.
- An explicit `--model` without `--target` keeps the cascade's CLI when that CLI lists the id exactly, otherwise runs on the source CLI when its catalog lists the id or its family and it has a usable account (a Kiro or Cursor source never qualifies), otherwise keeps the cascade's CLI when it can run the id by family or is Kiro or Cursor, otherwise runs on the installed CLI that can run the id; when several can, the one named after the id's family wins and none is chosen if no CLI is. The chosen CLI goes through the same cross-harness permission and declared accounts as an explicit target. A family several CLIs list is a definite fit only for the CLI named after it (`claude-opus-5-6` is Claude's, only a guess for Antigravity). When the cascade's CLI cannot run the id and no step chooses another, the call fails before launch with `Model <id> cannot run on <cli>; CLIs that can run it: <cli>, <cli> (not installed)`; a chosen CLI that is not installed, or that is exhausted with no usable account while nothing else can run the id, fails too. Kiro and Cursor are treated as able to run any id wherever they are the cascade's pick, and `gpt-oss` ids only match an exact listing. OpenCode hosts models from several vendors as `provider/model`: when Claude, Codex, Antigravity or Kimi can run an id, OpenCode only counts for it when it lists the id as typed or through a declared alias, so `gpt-6.2-sol` is Codex's and `provider/gpt-6.2-sol` is OpenCode's; an id only OpenCode's providers offer still belongs to OpenCode.
- `--target` with a `--model` the target cannot run, while another CLI can, fails before launch with `Model <id> belongs to <cli> or <cli>, not <target>`; alias, Kiro, Cursor and OpenCode targets and unlisted ids are not checked.
- Effort mapping: Jev `standard` maps to native `medium`; Antigravity maps `xhigh` to `max`. Spawn metadata separates `recommendedEffort`, applied native `effort`, and `effortApplied`.

---

## Dynamic Models, Local Sync & Quota Cascade

Precedence order for resolving a client + role model:

1. **Environment variables** (`HERDR_JEV_<CLIENT>_<ROLE>`)
2. **Persistent user pins** (`~/.config/herdr-jev/routing.json`, edited via `herdr-jev pin set` or `/jev pin`)
3. **User-scoped local synced catalog** (`~/.config/herdr-jev/models.local.json`, updated by `herdr-jev models sync` and daily schedule)
4. **Repository defaults** ([`config/models.json`](../config/models.json))

```bash
# Refresh ~/.config/herdr-jev/models.local.json from installed CLIs without touching git or user pins
herdr-jev models sync

# Manage quota circuit breakers manually
herdr-jev quota exhaust antigravity gemini-4-neon --minutes 120
herdr-jev quota status
herdr-jev quota reset antigravity

# Auto-classify a newly released model with TypeSafe Jev
herdr-jev models classify codex gpt-6.3-nova
herdr-jev models scan
```

---

## Claude Code Mod Pane Internals

The Claude Code plugin lives in [`claude-plugin/`](../claude-plugin/README.md) and exposes `/jev` (with tabs `1 Agents`, `2 Evidence`, `3 Tasks`, `4 Doctor`) and clickable inline `TurnCard`.

- **Live activity**: Tracks native subagents via `turn.step`, `tool.call`, and `turn.complete` filtered by `agentId`, and tracks external `codex`/`agy`/`kimi`/`opencode` workers by tailing new bytes from `events.jsonl`.
- **Real progress only**: Progress bars render a percentage only when backed by `harness_step(done, total, note)` or a worker `{"type":"progress","percent":N}` event; otherwise rows show real step counts rather than invented percentages.
- **Adaptive Swarm Grid (`> 6` agents or `g` toggle)**: For `<= 6` agents, renders calm 2-line clickable cards. For `> 6` parallel workers (up to 32 via `swarmConcurrency`), switches to a responsive multi-column Braille Swarm Grid (`001..020`, Unicode braille bars `⣿⣷⣶⣦⣤⣄⣀⠀`, status glyphs, clickable cells opening the detail drawer, and aggregate footer bar). Toggle anytime via `g`, `/jev grid`, `/jev cards`, or `/jev auto`.
- **Auto-open & throttling**: Opens automatically when a delegation or `Agent` spawn starts (`autoOpenPane`, default on); closing via `×` suppresses auto-open for the session. Redraws throttle to 4/s with a 12-line ring buffer per agent (200 agents max).
- **Pixel crew (opt-in `pixelCrew: true`)**: Renders per-CLI sprites (`src/identity/art.ts` mirrored byte-for-byte in `claude-plugin/hooks/art-core.ts`) using terminal `Raster` quadrants or Desktop `Svg`. `reducedMotion` pins frame 0.
- **Plan bars from `plan-progress`**: The pane reads the `plan-progress.plans` session atom (read-only, validated as `unknown`; a missing plugin or malformed value shows nothing). A compact plan block is pinned under the tab bar on `Agents`, `Evidence` and `Doctor` (`Tasks` shows the full list in its place, so no tab is left without progress): up to 3 open plans, each with title, `Stage k/N · name`, the active step and a `Plan (done/total)` bar styled like the Swarm Grid footer. Title, stage, active step and note wrap into at most 2 lines inside the pane width. The block has a height budget (a third of the pane height, between 4 and 10 rows): when the plans do not fit in full each shows only its title and bar, and if that still overflows only the first plan plus one `+N plans · Tasks tab` line (also used from the fourth plan on). Text is cut at whole characters and measured in terminal columns, so emoji and CJK never split or overflow. In a narrow pane the bar shrinks away before the text wraps and the label shortens to `done/total`. `needs_input` and `error` use the warning and error tones, a running plan with the optional `stale: true` field is tagged `stale` with `○` in the inactive tone, and a `done` plan lingers 5 s from `endedAt`. `Tasks` lists every open plan with its own bar, note, stages and steps (`✓ ● ○ ✗ –`) ahead of the harness plan, and its badge adds ` · N` open plans.
- **`herdr-jev.plansHosted` contract**: boolean atom, default `false`, `true` only while a `$.ui.panes()` check confirms the `jev` pane is placed and shown (a render alone never sets it: the first non-`widget` render schedules the check through a 1 ms timer, since state writes are denied during `ui.render`, and the check repeats every 2 s while the pane is visible). Because every tab draws the bars (pinned block or the `Tasks` list), a visible pane always shows them. Cleared on `ui.close`, `session.end` except `clear`, `widget` placement, when the pane is unplaced, behind another tab or missing from the list, and when `$.ui.panes()` fails or hangs (unknown means `false`, since showing the bars twice is better than showing them nowhere). A confirmation expires after 5 s: without a new successful check the atom falls back to `false`, and `widget` placement writes `false` immediately without waiting for `$.ui.panes()`. Answers from a superseded check are discarded. `plan-progress` should hide its inline bars while it is `true`.
- **Compact agent rows**: A finished agent shows its title in bold (up to 2 lines, ellipsis only past the second), the summary muted below it (up to 2 lines) and a short muted right-aligned footer `model · 40m · ↓337k`, with no `»` prefix and no brackets. The header reads `3 active · 8 done · ↓1.9M · 7d 90%` and the `Progress` row is a bare bar with `8/8`; colour is kept for what needs attention (a quota at 85% or more, failures, blocked work) and everything else is dim; a quota turns warning at 85% and error at 95%, in the header and in the `Tasks` footer alike.
- **TurnCard**: One-line summary above the prompt (`Turn · 3 files · tests ✓14 · 1 delegated · 48k tok · test ✓ · lint ✓ · build ✓`); clicking jumps directly to the `Evidence` tab. Disable with `turnCard: false`.

---

## Worker Panes (`worker-run`, `panes`)

```sh
herdr-jev worker-run --cli codex|agy|claude|kimi|opencode --model <M> [--effort <E>] \
  --prompt-file <F> --run-id <R> [--cwd <D>] [--timeout <S>] [--inactivity <S>]

herdr-jev panes start|pump|status|list|focus|close|restart|send|tab|layout|abort|watch
```

`worker-run` runs an external worker in its own process group and appends redacted `start`, `out`, and `exit` events to `<stateDir>/runs/<R>/events.jsonl` (timeouts terminate the entire process group). `panes` manages worker placement through a `PaneHost` (Herdr, tmux, Ghostty, or background) keeping at most 3 visible panes while queuing the rest.

```sh
herdr-jev panes start --host hc --cli <id> [--model M] [--effort E] (--prompt T | --prompt-file F) --cwd D \
  [--run <id>] [--parent <t>] [--parent-depth N] [--max-children N] [--max-depth N] [--cli-spec <json|@file>]
herdr-jev panes resume <runId> (--prompt T | --prompt-file F) [--host H] [--parent <t>] \
  [--parent-depth N] [--max-children N] [--max-depth N]
```

- **`hc` host**: one terminal per run, created with `hc run --json --bg --label herdr-jev.run=<runId>` and `--parent <t>`. Without `--parent` the parent is `HC_TERMINAL_ID` when set, and that value also groups the children cap. A run with no parent is started with `--no-parent`, so it never adopts the terminal that happens to launch it. Inside an `hc` terminal the host is chosen after Herdr and before tmux, even with tmux running inside; it needs `HC_TERMINAL_ID` and `hc` on `PATH`, and `--host hc` works without them. A child ends when its parent's program ends, and `hc` types a note into the parent's terminal when the child finishes, which is what wakes the parent: do not add `--no-notify` or `--outlive-parent`. The terminal ends with the worker. With `hc` missing the start fails with `reason: "hc_missing"`. When `HC_TERMINAL_ID` is set and stdout is a TTY, `worker-run` writes the OSC 7501 agent status (`working`, then `idle` or `error`).
- **Lost workers** (`hc` host only): when a run has no `exit` event and `hc get <t> --json` answers that its terminal is `finished`, `panes pump`, `panes status --runs` and `panes resume` record an `exit` event with `outcome: "failed"` and `lost: true`, which frees the parent's slot and lets the run be resumed. Any other answer (`not_found`, an error, a timeout, unreadable output) means unknown and marks nothing; other hosts are never marked. A later real `exit` event replaces the lost one in the summary.
- **Output**: one JSON line `{runId, status: started|queued|failed, host, paneId, title, eventsFile, depth, reason?, limit?}`. The exit code is 0 for `started` and `queued`, non-zero for `failed`. Every failure of `panes start` and `panes resume` prints `{status: "failed", reason, message, error, paneId: null}` plus `runId`, `host`, `depth`, `limit`, `continuedFrom` or `continuedBy` when known; `error` repeats `message` for older readers, and `reason` is one of `usage` (bad arguments, details in `message`), `run_id_invalid`, `depth`, `hc_missing`, `run_exists`, `spec_invalid`, `model_unavailable`, `host_failed`, `unknown_run`, `still_running`, `not_resumable` or `already_continued`. `paneId` is null while `queued`; on the `hc` host `panes status --runs` reports the same terminal address as `paneId`.
- **`--model`**: optional. A built-in CLI without it runs the catalog model for `--role` (`implementer` when omitted), through the usual layers (environment override, pin, `models.local.json`, `config/models.json`). If the catalog has none the start fails with `reason: "model_unavailable"`.
- **`--run <id>`**: the caller may choose the run id, 1 to 64 characters of `a-z`, `0-9` and `-` (`run_id_invalid` otherwise). An id that already exists fails with `reason: "run_exists"` and touches nothing.
- **Values**: `--prompt`, `--prompt-file`, `--cwd` and `--cli-spec` always take the next argument as their value, even when it starts with `--`.
- **Final state**: `state` in `panes status --runs` is `queued`, `running`, `done`, `failed`, `timeout` or `interrupted`; `status` is `working`, `blocked`, `idle`, `error`, `retry` or null; the `exit` event carries `outcome` as `done`, `failed`, `timeout` or `interrupted`.
- **Children cap** (`hc` host only): at most 3 live runs per `--parent`, runs without a parent counted as one group (`--max-children`, `HERDR_JEV_MAX_CHILDREN`). The next run stays `queued` until `panes pump`, which every worker runs when it ends, frees a slot. It does not touch the global `--max`.
- **Depth cap** (every host, including a delegation started by a hook from inside a worker, which is refused at the third level): a child's depth is `--parent-depth` (else `HERDR_JEV_DEPTH`, else 0) plus 1, and the ceiling is `--max-depth` (else `HERDR_JEV_MAX_DEPTH`, else 2); raise either one to allow deeper delegation. A deeper run fails with `reason: "depth"`, `limit` and `depth`, and nothing is created. The worker line sets `HERDR_JEV_DEPTH`, which the CLI inherits; `RunSummary` and the `start` event carry `depth`.
- **Declared CLI** (`--cli-spec`, inline JSON or `@file`): `{id, command, args, prompt: {mode: stdin|arg|flag, flag?, separator?}, resume?: {args, sessionPattern?}, env?}`. `id` matches `[a-z0-9-]{1,32}`, is not a built-in CLI and equals `--cli`. In `arg` mode a request starting with `-` is read by the program as a flag; set `prompt.separator` (for example `"--"`) to put it before the request in `arg` and `flag` modes, and check that the program treats it as an end of options. `{model}` in `args` is replaced by `--model` (an error when none is given). The validated spec is stored in `runs/<id>/cli.json`; an invalid one fails with `reason: "spec_invalid"` and a message naming the field.
- **Sessions**: `RunSummary` has `sessionId`, `resumable`, `continuedFrom` and `continuedBy`. Claude gets a worker generated `--session-id`, and a session known up front is `resumable` only once the CLI printed to stdout or exited 0 (the `out` event marks stderr lines with `stderr: true`); Codex reports its id in the output (resume needs a plain model and a writable sandbox, since `codex exec resume` takes no `-p` or `--sandbox`); kimi, opencode and agy have no confirmed way to learn the id and are not resumable. A declared CLI resumes with `resume.args` (always, or once `sessionPattern`, a regex with one capture group, has matched an output line when the args use `{session}`). The pattern is tried only on the first 200 output lines, cut to 256 characters each, and is dropped for the rest of the run once its attempts add up to 2 s. A capture that ends exactly at the 256 character cut is discarded, since the id may have been cut.
- **`panes resume <runId>`**: starts a new run with the same CLI, model, effort, role, account, folder and spec, in the resumed form, and prints the start output plus `continuedFrom`; the original gets a `continued` event. It refuses with `unknown_run`, `still_running`, `not_resumable` (also for a run that moved to another CLI or account by failover) or `already_continued` (with `continuedBy`), exit code 1, creating nothing. The same caps apply.

---

## Jev Office

Jev Office draws every agent at a desk grouped by workspace and tab, with state, branch, uncommitted changes, model, weekly quota, and run summary. Launch via Command Palette (**Jev: Office view**) or standalone:

```sh
node herdr-plugin/office/office.mjs
node herdr-plugin/office/office.mjs --demo
node herdr-plugin/office/office.mjs --once --demo
```

| Flag | Effect |
| :--- | :--- |
| `--demo` | Synthetic roster and swarm data; no Herdr server or Jev calls. |
| `--once` | Renders one frame and exits. |
| `--quiet` | Suppresses waiting-for-you toasts. |
| `--no-title` | Leaves terminal window title untouched. |
| `--no-graphics` | Text only, no pixel charts. |
| `--no-git` | Skips `git` probes in agent checkouts. |
| `--no-context` | Skips context-window fullness checks. |
| `--follow` | Starts in follow-raised-hands mode. |
| `--zoom=cubicle\|auto\|list` | Initial zoom level (defaults to `auto`). |

### Hotkeys

| Key | Action |
| :--- | :--- |
| `arrows`, `hjkl`, `tab` | Move between desks. |
| `enter`, `space` | Inspect selected agent (hires on empty desk; opens swarm panel when subagents exist). |
| `y`, `n` / `Y` | Approve/deny blocked agent request (`Y` arms standing grant; `enter` confirms, `esc` cancels). |
| `s` / `a` / `A` | Answer blocked agent / assign job / Standup broadcast after review. |
| `+` | Open hire menu (`hjkl` pick, `enter` hire, `w` worktree, `e` branch name, `t` drop worktree). |
| `w` / `W` | Open swarm panel (or cycle scope tab/workspace/all); `W` always cycles scope. |
| `b` / `F` | Jump to next blocked agent / toggle follow mode. |
| `z` / `/` / `f` / `r` / `q` / `esc` | Cycle zoom / filter / focus pane / refresh / quit / close panel. |

In the **Swarm panel**: `1`–`9` focuses that subagent slot, `c` plans closing idle/done subagents (`y` confirms, `n`/`esc` cancels), `esc`/`w` closes the panel.

### Jev Classification Markers

Enabled by default (`HERDR_JEV_OFFICE_JEV=0` disables; always off in `--demo`). Sends recent cleaned pane text to `herdr-jev classify-pane --json` with rate limits (200-entry cache, 1 call/min per working desk, max 20 calls/min globally, 3 s timeout fallback):

- State overrides native color/label at confidence `>= 0.7`.
- Bold amber `!` indicates attention `now`; dim `·` indicates `soon`.
- Monitor displays classified activity (`testing`, `editing`, `reading`, `running`, `planning`, `error`, `approval?`, `answer?`) at confidence `>= 0.45`.

---

## Review Gate (`review`), `prove`, and Review Council

### Independent Review Gate (`review`)

```sh
herdr-jev review [--scopes "name=path1,path2;name2=path3"] [--timeout-ms <ms>] [--verify-command-json <path>] [--base <ref>]
  [--client <client>] [--cwd <path>] [--session <id>] [--model <id>] [--available-models <ids>]
  [--council [auto]] [--task <text>] [--council-cooldown <ms>] [--council-members <list>] [--council-timeout <ms>] [--council-wait <ms>] [--json]
```

1. Runs `ai-harness review-verify` with the detected repository test command (or `--verify-command-json`), declaring scopes.
2. Runs one read-only `ai-harness review-judge --scope <name>` per scope (up to 4 concurrent; up to 32 split scopes max; 100 KB prompt cap per scope). Refuses sensitive uncommitted or committed secret files (`sensitive_uncommitted_files` / `sensitive_committed_files`). Uncovered changed files automatically enter an `uncovered` scope so changed files are never skipped.
3. Reads `ai-harness review-findings` and exits `0` only on `ready`. A `pending` scope that timed out is retried once on the same snapshot. Command files are written mode `0600` under `<stateDir>/review/<session>/` and removed on exit.

### Change-Proof Runner (`prove`)

```sh
herdr-jev prove [--base <ref>] [--test-command-json <path>] [--setup-command-json <path>] [--test-file <path>]... [--timeout <ms>] [--json]
```

Proves that tests changed by a diff fail without the source change and pass with it, inside a throwaway `git clone --shared --no-checkout` copy under `<stateDir>/prove/` (mode `0700`, hooks disabled, `origin` removed, deleted on every outcome including interruption). Verdicts: `proven` (exit `0`), `not_proven`, `broken`, `no_tests`, `error`. Note: the copy is not a security sandbox; run only trusted test commands.

### Advisory Review Council (`council` / `review --council`)

`src/council` runs parallel read-only reviews across external CLIs (`codex`, `kimi`, `antigravity`) in scrubbed throwaway exported directories (`0700`, sensitive paths excluded, env scrubbed of repo-pointing paths) and synthesizes agreements, disagreements, and unique findings via `src/council/synth.ts` (redacted by `src/council/text.ts` before leaving the machine).

- **Commands**: `herdr-jev council [--council-members ...] [--base <ref>] [--question <text>] [--auto --task "<summary>"] [--json]` or `herdr-jev review --council [auto]`.
- **Advisory only**: Never changes review gate status, exit code, or Harness state.
- **Auto gate (`--council auto`)**: Runs only when Jev triages `--task` as `moderate` or `architectural`, diff hash changed since last council run, and `--council-cooldown` (default 600 s) elapsed.
- Live validation checklist for Kimi and Antigravity members: [plans/council-live-validation.md](plans/council-live-validation.md).

---

## Proxy Supervision

`herdr-jev proxies status|check [--repair] [--json]` monitors local proxies declared in `~/.config/jev/proxies.local.yml` (mode `0600`; template at [`config/proxies.example.yml`](../config/proxies.example.yml)). Acts only after two failed checks 10 s apart, never restarts `activating`/`failed` or system units, respects rising `NRestarts`, and rate-limits restarts to once per 10 minutes per proxy. Enable in the Claude mod with `proxies: true`.

---

## Scheduling, Testing, Privacy Scanning & Contingency

### Scheduling

- **Daily Model Sync**: Built-in cross-platform scheduler (`systemd --user` on Linux, `launchd` on macOS, `crontab` fallback) managed via `herdr-jev setup --schedule` or `herdr-jev models sync-schedule install|status|remove`.
- **Unattended Standup & Daily**: See [standup.md](standup.md) and [daily.md](daily.md).

### Testing

```sh
bun run test
bun test ./test/
bun run typecheck
bun run smoke
```

- `bunfig.toml` preloads `tests/preload.ts`, setting `HERDR_JEV_TEST_GUARD=1` and `AI_HARNESS_TEST_GUARD=1` with isolated temp `HERDR_JEV_STATE_DIR` and `HERDR_JEV_CONFIG_DIR`.
- The test guard blocks mutating `herdr` calls and live agent launches outside temp fake binaries (`tests/fake-harness.ts`).
- `bun run smoke` runs `scripts/smoke.sh` read-only against the checkout CLI and running Herdr (`SMOKE_LIVE_JEV=1` / `SMOKE_LIVE_NOTIFY=1` opt-in). See [smoke.md](smoke.md).

### Privacy Scanning

`scripts/privacy-scan.sh` runs as a pre-commit hook (`bash scripts/install-hooks.sh`), scanning staged additions against `~/.config/jev/private-terms.txt` (kept outside the repo) and `gitleaks protect --staged`. Fixture secrets for redaction tests are allowlisted in [`.gitleaks.toml`](../.gitleaks.toml).

### Contingency & Reversal Plan

1. **Zero-Cost Local Fallback**: Removing `TYPESAFE_API_KEY` or encountering HTTP 402/429/5xx engages [`src/triage/client.ts`](../src/triage/client.ts)'s 0ms deterministic local heuristic automatically.
2. **Open-Weights Endpoint**: `src/triage/client.ts` can target a local Ollama or OpenAI-compatible endpoint.
3. **Clean Unlink**: `herdr plugin unlink herdr-jev` removes the plugin cleanly at any time.

---

## Additional Docs

- [Architecture Diagram (Interactive HTML)](architecture.html)
- [Companion Features (Studio, Pending, Sessions, Effort)](companions.md)
- [Daily Reports](daily.md)
- [Standup Automation](standup.md)
- [Jev Office Architecture](jev-office.md)
- [Observability](observability.md)
- [Smoke Suite](smoke.md)
- [Arc Themes for Other CLIs](themes.md)
- [Claude Code Mod Reference](../claude-plugin/README.md)
- [OpenCode v2 Adapter](../adapters/opencode/README.md)
- [Codex CLI Headless Hook Emitter](../adapters/codex/README.md)
