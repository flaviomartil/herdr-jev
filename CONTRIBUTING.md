# Contributing to herdr-jev

Thanks for being here! herdr-jev is built by people like you, and first-time contributors are genuinely welcome. This guide gets you from zero to a merged pull request.

## The short version

1. Find an [unassigned good first issue](https://github.com/flaviomartil/herdr-jev/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22+no%3Aassignee).
2. Comment `/assign` on the issue. You're assigned automatically if it's free.
3. Set up the project (below), make the change on a branch, and open a PR that says `Closes #<issue>`.
4. A maintainer reviews within 3 days.

## Claiming issues

- **Get assigned before you start.** Comment `/assign` (or ask in your own words, like "can I work on this?") and a bot assigns you if the issue is free. Unassigned PRs are reviewed, but if someone else holds the issue, theirs comes first.
- **7 days to open a PR.** The bot reminds you on day 5 and unassigns you on day 7 if there is no linked PR, so others can take it. A draft PR or a quick progress comment resets the clock.
- **At most 5 open issues at a time.** Done with one? Take the next.
- **Can't finish?** Comment `/unassign` and it goes back to the pool. No hard feelings, ever.

## Setting up

You need [Bun](https://bun.sh) 1.2 or newer and git. Herdr is optional: `status`, `pin`, `models`, `statusline` and `hud` work standalone. Inline `subagent` runs also skip Herdr but need the agent CLI you pick (for example `claude`) on your `PATH`.

```bash
git clone https://github.com/<your-username>/herdr-jev.git
cd herdr-jev
bun install --frozen-lockfile
bun run start -- --help
```

No `.env` is needed: without `TYPESAFE_API_KEY`, triage uses the local fallback. For remote triage, copy `.env.example` to `.env` and set a real key.

Before you push:

```bash
bun run typecheck && bun run test
```

On a busy or constrained host, `bun run test:serial` runs the same suite one file at a time.

Stuck on setup? Open an [issue](https://github.com/flaviomartil/herdr-jev/issues/new/choose). Setup questions mean the docs need work, so they're always welcome.

## Trying herdr-jev without an API key

No API keys are needed to set up, run the tests, or try the everyday commands. The only optional key is `TYPESAFE_API_KEY`, used by the TypeSafe Jev triage service. Without it (and without `TYPESAFE_VAULT_ENTRY`), herdr-jev falls back to a deterministic local heuristic with no network call.

```bash
bun run start -- status                              # shows "TypeSafe API Key  Fallback · deterministic local"
bun run start -- triage "fix a typo in the README" --json   # "rawAnswers": { "fallback": true, "reason": "missing-api-key" }
```

**Works without a key**

| Command | What happens without a key |
|---|---|
| `triage <task>` | Local keyword heuristic. Confidence is fixed at 50%, and the JSON output says `"fallback": true` |
| `route-turn` | Local heuristic; the `why` list says `fallback triggered: missing_key` |
| `mcp-profile` | Uses the fallback triage (`"fallback": true` in `--json`) |
| `filter-capabilities` | Lexical ranking (`source=lexical-fallback (missing_key)`) |
| `status`, `models`, `pin`, `statusline`, `hud`, `agents`, `detect` | Don't call TypeSafe at all |
| `bun run test`, `bun run typecheck` | Tests use fakes and the test guard, so no key is needed |

To see the Jev Office with sample data, run `node herdr-plugin/office/office.mjs --demo` (a fake roster, no Herdr server needed; this is demo mode, not related to the key).

**Needs a key**

These stop with a `missing_key` result instead of falling back:

- `diff-gate`: prints `status=error ... reason=missing_key` and exits with code 2.
- `classify-pane`: prints `classify-pane: TYPESAFE_API_KEY is not set` on stderr and exits with code 1. With `--json` it prints `{"status":"error","reason":"missing_key"}` on stdout instead (fixed in #51; was a `JevError` stack trace, #26).
- The Review Council's Jev scoring (`council`): its summary reports `missing_key: TYPESAFE_API_KEY is not set ...` instead of scoring the findings. The reviews themselves come from the agent CLIs (`codex`, `kimi`, `antigravity`), so they need those CLIs installed and logged in.

**Adding a key**

Copy `.env.example` to `.env` and set `TYPESAFE_API_KEY`, or set `TYPESAFE_VAULT_ENTRY` to read it from `vault get`.

## Making the change

- Branch from `main`: `git checkout -b fix/123-short-description`.
- Keep the PR to its issue. Unrelated cleanups go in their own PR.
- Add or update tests for behaviour changes.
- For visible changes, add before and after screenshots.
- Commit messages: `type: short summary` (for example `fix: handle empty config`). Types: feat, fix, docs, test, refactor, perf, ci, chore.

## Issue labels

| Label | What it means |
|---|---|
| `good first issue` | Small and well scoped, with pointers to the files involved |
| `help wanted` | Bigger work we'd love help with |
| `first-timers-only` | Saved for someone's very first contribution here |
| `level: beginner` / `intermediate` / `advanced` | How much context the work needs |

## What reviewers look for

- It solves the linked issue and nothing else.
- It works: `bun run typecheck && bun run test` passes locally, CI is green, and you've tried it yourself.
- Tests cover the change, and they fail without it.
- Code reads like the code around it.
- You can explain every line.

We merge what makes the project better for its users. Sometimes that means a polite "not right now" for a working change that doesn't fit; it's never a judgement of you.

## AI policy

AI-assisted code is welcome. You are the author: read, understand and test every line before you open the PR, and be ready to explain it in review.

## Recognition

Every merged contributor is credited in the release notes.

## Code of conduct

Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md); report problems to [@flaviomartil](https://github.com/flaviomartil) on GitHub. For anything you'd rather not post publicly, use GitHub's [report content](https://docs.github.com/en/communities/maintaining-your-safety-on-github/reporting-abuse-or-spam) option.
