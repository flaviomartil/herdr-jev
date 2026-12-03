# Agent observability

`herdr-jev overview --watch` refreshes project, pane, branch, observed state, model and available weekly quota every two seconds without model calls. `--json` exposes the same records; `--attention` filters agents waiting for input or review.

New agents launched through Jev report their parent pane, role, model and handle through Herdr metadata. Historical panes and subagents running internally inside Codex or Claude do not expose this lineage. Observed completion is not verification of the work. Metadata expires after 24 hours.

The **Jev: Radar overview** action opens Jev Radar and **Jev: Lantern assistant** opens the native Lantern assistant using the existing Claude settings and approval policy. Both are Command Palette actions declared in `herdr-plugin.toml`; bind them to keys in the Herdr configuration if you want shortcuts. The assistant uses the overview for status and Jev for routing work.

Radar starts in the current workspace. Press `g` to switch between that workspace and all workspaces, `d` to show completed agents, `s` to cycle through run stages, and `↑`/`↓` or `j`/`k` to select an agent. `Enter` focuses its Herdr pane and `Esc` or `q` closes Radar. You can open the same view with `herdr-jev overview --interactive`.

**Precisa de você** shows up to three attention items. An open inbox item retains its original timestamp after the pane's live report expires. `Enter` opens the exact live pane when available. For a closed pane, use `r` to ask Herdr to resume the recorded session. Radar also shows agents sharing a checkout. Linked Git worktrees are tracked independently.

Press `t` to open the selected session's timeline and `[` or `]` to move between events. It brings together GitHub receipts, counts from indexed turns and verification metadata. Open the source Claude session for its artifacts. Where the underlying source supplies an evaluated revision, Radar can indicate that it differs from the current one.

The execution summary uses the Harness run projection for verified stages. An agent’s progress bar shows its own fresh report, which can end at 100% while verification is still pending.

Agents can report activity from their own pane:

```sh
herdr-jev report --activity "Testing authentication" --percent 40
herdr-jev report --activity "Which branch should I use?" --reason question --event branch-choice-1
herdr-jev report --activity "Ready for review" --percent 100 --event review-1
herdr-jev overview --attention --json
```

Reports are redacted, tied to the terminal/native session and repository, and expire after five minutes. `overview` orders immediate attention before review and ordinary work, while keeping native execution state intact. Office displays reported activity/progress and skips Jev classification while the matching report is fresh. A reported 100% creates a review event and becomes attention `soon` once the native agent is idle/done; it never verifies a run or bypasses independent review.

Questions, approvals, errors and review reports require a supported native session already indexed by `ai-harness sessions index`. They create an inbox event in the existing Harness history database before sending pane metadata. Inbox failures are reported; metadata failure leaves the persisted event available. Normal activity reports need only a verified terminal identity.

```sh
herdr-jev inbox add "Inspect the failing check" --session <indexed-session> --kind error --event check-failure-1
herdr-jev inbox list --all
herdr-jev inbox seen <work-id>
herdr-jev inbox done <work-id>
herdr-jev inbox list --all --status done
```

`seen` records visibility and leaves the item pending. `done` acknowledges it administratively; neither command submits a prompt, grants permission or verifies work. Replaying the same session/kind/event creates one item, including concurrent producers and after acknowledgement. Use a new event id for a new occurrence. Reports without `--event` derive a stable id from their redacted activity and reason. Events remain visible through `pending list` and its existing session picker after activity expires, a notification is missed or the process restarts.

The GitHub watcher records the state of tracked pull requests and checks for the observed head SHA. It also records observed changes to the PR head. For a push outside that watcher, record an occurrence with its expected remote commit.

```sh
herdr-jev inbox watch-pr 'owner/repo#42' --session 'claude:native-id' --once
herdr-jev inbox record-push --session 'claude:native-id' --repo owner/repo --branch feat/example --sha <full-sha> --event example-push-1
```

The push receipt is confirmed when the remote branch matches the expected SHA. An unavailable or different head leaves the receipt to reconcile. Reuse its event ID when checking the same occurrence again.
