<div align="center">

# dsh-hive-runner

**English** · [简体中文](README.zh-CN.md)

**A resident Hive supervisor inside DSH.** While DSH is open it keeps taking ready task
cards for your repositories and runs one DSH subagent ("bee") per card, inside the
per-role worker limits you set in the Hive panel.

[![CI](https://img.shields.io/github/actions/workflow/status/d86e/dsh-hive-runner/ci.yml?style=for-the-badge&logo=github)](https://github.com/d86e/dsh-hive-runner/actions)
[![npm](https://img.shields.io/npm/v/dsh-hive-runner?style=for-the-badge&logo=npm&color=cb3837)](https://www.npmjs.com/package/dsh-hive-runner)
[![License](https://img.shields.io/badge/license-MIT-yellow?style=for-the-badge)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen?style=for-the-badge&logo=node.js)](https://nodejs.org)

</div>

---

[Hive](https://github.com/d86e/hive) coordinates a swarm of coding agents inside git: task
cards with acceptance commands, path announcements, a presence board and a commit-time
merge, all stored as refs and files in the repository itself. The
[hive-runner](https://github.com/d86e/hive-runner) CLI runs **one** round and exits.

**dsh-hive-runner** makes that loop resident inside DSH. It runs a supervisor in the DSH
host process — not in the browser tab — so closing the panel or the window does not stop
it; it keeps working as long as DSH is running. Workers are DSH subagents, and every shell
call goes through DSH's own shell seam, so the work stays inside the deployment sandbox:
the plugin never spawns processes outside the harness.

## What it does

- For every configured repository it reads the ready task cards and dispatches one worker
  subagent per card.
- **Only live workers occupy a slot.** A card waiting for a slot is not counted; when a
  worker finishes its card the slot is freed immediately and the next waiting card of the
  same role starts.
- Each role has its own limit. The default is **5 live workers per role** for roles that
  are not configured.
- **0 pauses a role**: its ready cards stay on the Hive board and are not dispatched.
- A repository is always processed one drain at a time; different repositories can run in
  parallel (2 by default).
- A card that produces no commit, fails its acceptance command, or whose worker stops
  early is recorded as failed in Hive; the rest of the queue continues.
- If a repository keeps failing, it backs off and is auto-paused after three consecutive
  failures. Paused repositories never resume by themselves.
- Workers follow the Hive consensus announcement protocol: before a worker starts, the
  supervisor announces the card's scope with `hive guard` (every scope entry, including
  `resource:` keys) and clears those announcements afterwards. An overlap with another
  agent's announcement is advisory only: the worker keeps working, and merge-on-commit
  three-way merges the concurrent edits at commit time (unresolved conflicts stay as
  markers).
- Lessons are read before every card and written after it: the supervisor runs
  `hive recall` for every scope path plus the repository root and injects the
  deduplicated matches at the top of the worker prompt; workers record genuinely new
  knowledge with `hive lesson add`. Writing a lesson and reading it at the start of the
  next card are a pair — one without the other does not compound.
- Commits are verified against merge-on-commit: the repository must have the
  merge-on-commit pre-commit hook (`hive init` installs it), and a card only counts as
  done when HEAD moved through that hook.
- While the repository is in Hive freeze mode, non-fix cards stay on the board instead of
  failing.

## Worker sessions

Workers run in the **queen conversation**: the Session where you opened the Hive panel
and finished `hive init` (or where the queen took over). The panel registers that
Session with the supervisor, and from then on every card worker is parented to it — the
workers show up as subagents in that same conversation, so you can open them from your
own session.

- Nothing is dispatched before the queen Session is registered: status reports
  `waiting: no-queen-session`, a startup-order hint rather than an error.
- The supervisor keeps using exactly that registered Session; it never switches to a
  different chat.
- Once registered, dispatch works with zero other user sessions and keeps running when
  the panel/UI is closed.

## The queen as coordinator

Since 0.7 the registered queen Session is a **coordinator, supervisor and reviewer**, not
only a task splitter. The runner gives her the actions below and feeds her the anomalies
she must act on. The authoritative contract is `<repo>/.hive/roles/queen.md` (written by
`hive init`) plus the `hive-queen` skill; this section documents the host behaviour.

### Her actions

| Tool | What the queen uses it for |
| --- | --- |
| `hive_board`, `hive_tasks_ready` | who is doing what, what is ready now |
| `hive_tasks` | `list`/`show` (card + last-run record: output tail, heartbeat, overlaps) and `add`/`reopen`/`retry`/`rm` for ordering, splitting and remediation |
| `hive_arch_review` | record the architecture review of an accepted (done) card: appends a durable `arch_review` event `{ card, verdict, findings }` to `.hive/events.jsonl` |
| `hive_events` | read the event tail (for example every `arch_review` still missing) |
| `hive_lesson_add`, `hive_recall` | knowledge management: read before planning, write after an episode |
| `hive_roles` | `list`/`add`/`rm` roles in `.hive/roles.yaml` |
| `hive_supervisor_status`, `hive_supervisor_control` | status; `pause`/`resume` a repository and `limits` (per-role worker caps) to throttle the swarm |
| `hive_anomalies` | `list`/`ack` the pending anomaly digest, `patrol` runs one audit tick now |
| `hive_run_round` | run one round on demand |

The hard boundary stays: the queen never claims or finishes a card (`hive-tasks claim` /
`done` belong to workers and the supervisor) and never edits or commits code. Card
metadata (add/reopen/retry/rm), roles and lessons are coordination state, not code.

### When the queen hears from the supervisor

The runner turns supervision events — `card-failed`, `card-timeout`,
`heartbeat-warn`, `worker-aborted`, `round-failed`, `auto-paused`,
`environment-error` — into one compact digest and **injects it into the queen
conversation** through DSH's public Agent inbox:

```text
agent.followup({ id, role: 'user', content: [{ type: 'text', text: digest }],
                 source: { kind: 'hive-runner' } })
```

(`followup` queues an ordinary next turn and wakes the queen; `steer`/`inject` are
fallbacks. The user-role message with a plugin source kind passes the session-log
contract, so no DSH change is needed.) Duplicate events coalesce per
`(kind, repo, card)` in a ten-minute window and card events debounce for three seconds,
so a noisy minute becomes **one** message, not ten.

Two guarantees keep this quiet:

- **Only anomalies are delivered.** A healthy swarm produces no message at all; the
  periodical **patrol** (`patrolMs`, default 5 minutes) re-reads the supervisor status,
  reports auto-paused repositories, stalled heartbeats and workers past their deadline,
  and delivers only when something is pending.
- **Nothing is lost when no queen is live.** If the panel is closed or the Session is
  gone the digest stays in the pending list: `hive_anomalies` lists and acknowledges it,
  `hive_supervisor_status` reports `pendingAnomalies`, and the next registered queen
  Session flushes the queue. `notifyQueen: false` keeps the pending list only.

### The gates the queen orchestrates

1. **Single card**: the worker commits and the card acceptance command must pass.
2. **Architecture review**: the queen reviews every accepted card (batched at the next
   patrol is fine) against directory/module boundaries, dependency direction, naming,
   duplicated capabilities, error handling, docs/ADR updates, consistency with existing
   patterns and test coverage; `pass` is recorded as an `arch_review` event,
   `reject` reopens the card with a reason and spawns one or more fine-grained fix cards.
3. **Functional-group tests**: after a related set of cards (one functional unit) lands,
   she dispatches module-level integration test cards.
4. **Overall tests**: before release/delivery, separate cards for smoke, end-to-end,
   regression, performance, compatibility/cross-platform, security, and docs/examples
   consistency — each with an executable acceptance command.
5. **Release**: only after every gate is green; a failure at any gate becomes fix cards
   plus `after` links, never a silent retry.

### Gate labels and release readiness

The gate order is mechanical, not just prose. Two labels turn the board into a
pipeline, and the supervisor refuses to dispatch a gate before the previous one is
all green:

| Tag | Cards | Dispatches when |
| --- | --- | --- |
| (none) | ordinary work cards | always |
| `gate:group` | module / functional-group integration tests | every base card is `done` |
| `gate:overall` | overall tests (smoke, e2e, regression, performance, compatibility, security, docs) | every `gate:group` card is `done` |

A phase is "all green" only when every card in it is `done`: a `failed` or `claimed`
card keeps the next gate closed, so the queen has to reopen/remove/fix it. This is a
tag plus ordinary dependencies — the four card states are unchanged. Status exposes the
computed `gate` per repository:

```json
"gate": { "phase": "base|group|overall|released|no-overall|unknown",
          "base": { "total": 3, "done": 1, "outstanding": 2, "failed": 0 },
          "group": { ... }, "overall": { ... },
          "releaseReady": false, "reason": "waiting for 2 base card(s)" }
```

`releaseReady` is true only when an overall gate card exists and every gate is green —
that is the "an overall gate passed" fact a release must be checked against. A repository
with no `gate:overall` card reports `phase: "no-overall"` and cannot be released.

### Interventions on stuck cards

The queen acts, not just reports. `hive_intervene` performs one action **and** records a
durable `queen_intervention { card, action, reason }` event:

| Action | When | What happens |
| --- | --- | --- |
| `reopen` | the implementation path was wrong; the card itself is fine | reopens the card with the guidance in its `reason` — the next worker prompt opens with `## Queen guidance for this attempt`, so the diagnosis is the main guidance channel |
| `split` | the card is too coarse | creates fine-grained cards (each needs `acceptance`), reopens the original with the new ids |
| `reassign` | the role/implementation route is wrong | creates cards for another role, reopens the original |
| `remove` | the card content has no value or repeats are meaningless | deletes the card, but records its title/state/scope in the event first — nothing disappears silently |
| `rebuild` | title/scope/acceptance/dependencies were wrong | deletes and recreates it (new cards reference the old id in `reason`/`after`); allowed at most twice per card |
| `pause` | the cause is environmental (missing external dependency) | pauses dispatch for the repository; status carries the reason |
| `fail` | no solution exists | only confirms a card a worker already failed (the queen never changes a card state) and records why |
| `guide` | a worker is live and a nudge helps | delivers the guidance message to that worker Session (optional path; the reopen reason remains the main channel) |
| `escalate` | a human must decide | records the escalation; after more than **3** interventions on one card the runner also writes a `queen_escalation` event and raises the error-severity `queen-escalation` anomaly (the red flag) |

Every action requires a reason with evidence. A reopen writes the guidance into the card's
reason, so the panel's card drawer shows it and the next worker prompt opens with it; the
events tail (`hive_events` / the panel's event list) shows every intervention and, for a
deletion, the removed card's summary.

### Architecture review is audited

A `done` card must carry an `arch_review` event. Every patrol checks the board; a done
card with no review older than `archReviewGraceMs` (10 minutes) becomes an
`arch-review-missing` anomaly, is logged as a warning and appears in the queen's pending
digest. The queen reviews at the next patrol (batched) and records
`hive_arch_review { card, verdict: pass|reject, findings[] }`; a reject reopens the card
and spawns fine-grained fix cards.

The same-class rule: a third occurrence of one problem (three rejected reviews of the same
kind, three identical failures) is promoted to a convention — written to
`docs/CONVENTIONS.md` / `AGENTS.md` / an ADR, not just remembered in the chat.

### New configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `patrolMs` | `300000` (5 min) | queen patrol period; a tick delivers only when something is pending |
| `notifyQueen` | `true` | inject the digest into the registered queen Session; `false` = pending list only |
| `anomalyDebounceMs` | `3000` | coalescing window before one digest is sent |
| `anomalyMax` | `50` | bound on the undelivered anomaly queue |
| `archReviewGraceMs` | `600000` (10 min) | grace before a done card without an `arch_review` event is flagged |
| `rolesBin` | `null` | executable for `hive roles` (umbrella `@d86e/hive`); falls back to `hiveBin` |

## Requirements

- DSH 0.2.2-rc.5 with the `desktop` or `web` profile — the version the plugin is
  developed against. Node 22 or newer.
- The [hive](https://github.com/d86e/hive) and
  [hive-tasks](https://github.com/d86e/hive-tasks) packages. `hive-tasks` and `hive`
  are called by their PATH names by default and retried through `npx` when the shell
  cannot find them; `tasksBin`/`hiveBin` pin an explicit executable instead.
- Repositories already initialised with Hive (`hive init`), unless you enable discovery.
- The [Hive panel](https://github.com/d86e/dsh-hive-panel) **0.2.3 or newer**. It
  registers the queen conversation when you initialise the repository there (and
  re-registers it on every panel access); without that registration the supervisor
  waits and dispatches nothing.

## Install

Install into the profile that boots the DSH host where the supervisor should run. Use the
`dsh` CLI of the same version as the DSH runtime (this plugin declares compatibility with
DSH 0.2.2-rc.5):

1. **Quit DSH Desktop completely.** The `desktop` profile belongs to the Desktop app and
   is locked while it runs. If the app has never been opened, start it once so it creates
   `~/.dsh/profiles/desktop/package.json`, then quit.

2. **Install the plugin into the profile.** `dsh` and `pnpm` must be on PATH; the
   command updates both `dependencies` and `dsh.profile.bundles`:

   ```bash
   dsh plugin --profile desktop add dsh-hive-runner
   ```

   For a CLI profile such as `web`, use
   `dsh plugin --profile web add dsh-hive-runner` and restart with `dsh web`.

3. Add your repositories to the `hive-runner` entry in that profile's
   `cordis.patch.yml`, restart DSH, and open the Hive panel's **Runner** tab.

<details>
<summary>Manual profile edit (same result, only needed when the CLI is unavailable)</summary>

While DSH Desktop is not running, add `"dsh-hive-runner": "^0.7.0"` to the profile's
`dependencies`, add `dsh-hive-runner` to `dsh.profile.bundles`, then
`cd ~/.dsh/profiles/desktop && pnpm install`.

</details>

## Five-minute quickstart

1. **Install** the plugin as above and restart DSH.
2. **Add one repository** to the `hive-runner` config entry:

   ```yaml
   - id: hive-runner
     name: dsh-hive-runner
     config:
       repos:
         - /absolute/path/to/your/repo
   ```

3. **Create a ready card** in that repository (the Hive CLI, from the repository root):

   ```bash
   hive tasks add --title "add token refresh" --role coder \
     --scope src/auth.ts --acceptance "npm test -- auth"
   ```

4. **Watch it run.** The supervisor ticks every 30 seconds, claims the card and starts a
   DSH subagent worker for it. The Hive panel's Runner tab shows the per-role limits, live
   workers and cards waiting for a slot; the card moves to done when the worker commits and
   the acceptance command passes.
5. **Adjust the swarm.** Set per-role worker counts in the panel (0 pauses a role), or
   pause the whole repository with the same tab. Changes take effect immediately.

The supervisor keeps running with the panel closed. To stop all work, pause the
repository or remove it from `repos`.

## Changing the number of bees

Everything is controlled from the **Hive panel**:

1. Open the Hive panel in DSH and select the **Runner** tab.
2. In **Per-role workers** (每角色蜂数量) set the number for each role: how many live
   workers of that role may run at the same time in that repository. Use 0 to pause a role.
3. Changes take effect immediately (no restart, no plugin reload).
4. The value is saved to `<repo>/.hive/limits.json`, so it also survives DSH restarts.
   The file is plain JSON and **safe to commit** into the repository, which shares the same
   limits with every teammate and every machine.

To pause or resume the whole repository, use the **Pause / Resume** button in the same
Runner tab. Pause stops new work from being scheduled; cards that are already running
finish, and resume makes the repository eligible again on the next tick.

The panel also shows, per role, the configured limit, how many workers are live right now,
and how many cards are waiting for a slot. For a running card it exposes the worker
Session (so you can open that conversation), the start time and a heartbeat warning when
the worker has produced no commit/output for a while; stuck cards are aborted and failed
at `cardTimeoutMs` (default 15 minutes).

## How many bees should I set?

The limits are user settings, not a hardcoded number. Small values (the default 5 per
role) keep token cost predictable. Only when you set the values very high does the
supervisor approximate "as many bees as ready tasks", because the real ceiling is DSH's
subagent capacity plus the model provider's rate limits:

- DSH's profile setting `subagent.maxActiveSubagents` (desktop profile default 80 - check
  your profile) caps how many subagents can exist at once across the whole app. If more
  cards become ready than the capacity allows, they wait and are retried; no card is
  dropped.
- Token consumption grows roughly linearly with the number of concurrent bees. Measure a
  small repository first, then raise the numbers.
- If you want more parallelism than the default, raise both the panel limits and
  `subagent.maxActiveSubagents` (for example to 128), and confirm the provider rate limits.

## Configuration

Deployment defaults live in [`cordis.patch.yml`](cordis.patch.yml); the same keys are
accepted as plugin `config`. User-facing keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `repos` | `[]` | Absolute repository paths to drive |
| `autoDiscover` | `false` | Find initialised Hive repositories under `discoverRoots` |
| `discoverRoots` | `[]` | Roots to scan when auto-discovering; empty = parents of `repos` |
| `intervalMs` / `idleBackoffMs` | `30000` / `120000` | How often to look for work / how long to wait when a repository is empty |
| `maxConcurrentRepos` | `2` | How many repositories may work at the same time |
| `cardTimeoutMs` | `900000` | Hard limit per card: abort the worker and fail the card at the deadline |
| `heartbeatWarnMs` / `heartbeatIntervalMs` | `300000` / `30000` | Mark a running worker as heartbeat-warn after this long without output / how often to check |
| `roleConcurrency` | `{ coder: 5, tester: 5 }` | Initial/fallback per-role worker limits |
| `defaultRoleConcurrency` | `5` | Fallback for roles not listed in `roleConcurrency` |
| `paused` | `[]` | Repositories paused at startup (absolute paths) |
| `agent` / `ttl` | `dsh` / `20m` | Identity and claim TTL for claims (raise `ttl` for very large waiting queues) |
| `provider` | `spawn` | DSH subagent provider used for workers |
| `parentSession` | `null` | Optional live session used as the parent for workers |
| `tasksBin` / `hiveBin` | `null` | Explicit `hive-tasks` / `hive` executables (PATH name or absolute path). Default: the PATH name, retried once through `npx -y -p hive-tasks` / `npx -y -p hive-consensus` when missing |
| `gitBin` | `git` | Git executable |
| `cliTimeoutMs` / `headTimeoutMs` / `acceptanceTimeoutMs` | `120000` / `30000` / `900000` | Command timeouts |
| `debug` | `false` | Verbose supervisor logging |

`roleConcurrency` is only the initial value and the fallback; the per-repository panel
values in `.hive/limits.json` take precedence for the roles they contain.
Repository-specific defaults can also be written in the config with absolute-path keys,
for example `{ "/abs/repo": { "coder": 3 } }`.

`hive-tasks` and `hive` are resolved from the DSH shell's `PATH` by default. When a
PATH lookup misses, the supervisor retries the same command once through `npx -y -p
<hive-tasks|hive-consensus>`; if that also fails, the error carries an install hint
(`npm i -g ...` plus the `tasksBin`/`hiveBin` key to set). First use needs network
access for npx to populate its cache; on an offline machine install the CLIs globally or
pin `tasksBin`/`hiveBin` to absolute paths. If DSH's shell service is unavailable the
plugin fails loudly instead of bypassing the sandbox.

## Architecture

```
DSH host process (alive as long as the app runs)
  dsh-hive-runner
   |
   +-- HiveSupervisor: tick every 30 s, per-repository backoff, pause/resume
   |     |
   |     +-- repository registry: config.repos, discovery, <repo>/.hive/limits.json
   |     +-- ready cards: hive-tasks through DSH's shell seam (sandbox applies)
   |     +-- per-role queues: live-only slots, default 5, 0 pauses a role
   |     |
   |     +-- one card round
   |           claim -> DSH subagent worker ("bee") -> commit + acceptance
   |                 -> verify -> done | fail on the Hive board
   |
   +-- Hive panel Runner tab: per-role limits, live counts, pause/resume
```

The supervisor owns the cadence (tick, backoff, persistence, pause state). A card worker
is a normal DSH subagent; its commands and shell run through the harness under the
applicable sandbox policy.

## Relationship to the other Hive projects

| Project | What it does | How this plugin relates |
| --- | --- | --- |
| [hive](https://github.com/d86e/hive) | One CLI entry point: init, roles, tasks, run, board, commit, doctor | The supervisor reads state and cards through the Hive CLIs |
| [hive-tasks](https://github.com/d86e/hive-tasks) | Task cards with dependencies, priority and acceptance | Ready cards are fetched, claimed, completed or failed through it |
| [hive-consensus](https://github.com/d86e/hive-consensus) | Path announcements, presence board, freeze mode, shared lessons | `hive guard` publishes each worker's paths; overlaps are advisory and merge-on-commit resolves the concurrent writes |
| [hive-runner](https://github.com/d86e/hive-runner) | One execution round per invocation (`hive-run --once`) | This plugin uses the same round primitives, resident and DSH-native |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | Three-way merge at commit time | Workers' commits go through the repository hook like any other commit |
| [hive-panel](https://github.com/d86e/hive-panel) | Standalone read-only board outside DSH | Not needed; [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) is the DSH-native board |
| [dsh-hive-panel](https://github.com/d86e/dsh-hive-panel) | Hive view inside DSH Web | Optional UI: shows supervisor status and edits the per-role limits |

## Relation to `hive-run --watch`

`hive-run --watch` loops inside one CLI process over one repository. This plugin does
**not** invoke `--watch` and does not modify the `hive-runner` CLI: the supervisor owns
the cadence (tick every 30 s, back off when empty, persist per-role limits, pause/resume
from the panel). `hive-run --once` still works manually; do not run it against a
repository while the supervisor is active on the same repository.

## FAQ and known limits

**How many bees run at once?** Per role and per repository, the configured limit (default
5) of live workers. Across repositories, at most `maxConcurrentRepos` drains run at the
same time; DSH's `subagent.maxActiveSubagents` is the hard ceiling below that. Cards that
do not fit wait and are retried, so very large limits do not increase real throughput by
themselves, and token cost grows with concurrency.

**A card is claimed but not started.** Cards waiting in a repository's queue hold their
Hive claim; if the wait outlives the claim TTL (`ttl`, default 20m) the claim expires and
the card can be reclaimed. Raise `ttl` for very large queues.

**A repository says it is waiting.** Workers need a live DSH agent as their parent. When
no session is live the repository waits (and the panel says why) instead of failing.

**A repository is paused and does not restart.** That is deliberate: auto-pause after
three consecutive failures, and pause from the panel, both require an explicit resume.

**Does it write without asking?** It claims cards and commits through the normal Hive and
git flows of the repository. The acceptance command comes from the card, i.e. from the
repository; treat the repository as trusted input. A read-only deployment cannot claim or
write cards.

**What survives a DSH restart?** Per-role limits (in `.hive/limits.json`) and the Hive
state (in git refs) survive. In-memory queues do not: claimed cards return to the board
after their claim TTL.

**Do I need the Hive panel?** No. The panel is the convenient front-end for limits and
pause/resume; the supervisor works from `cordis.patch.yml` alone.

## Development

```bash
npm test          # node --test test/*.test.js (124 tests)
npm run check     # node --check on index.js and lib/
npm pack --dry-run
```

The test suite is a pure shim (no DSH process, no real timers, no real CLI) and covers the
default five-per-role limits, live-only slot accounting with immediate refill, queued cards
not occupying slots, 0 pausing a role, persisted limits taking effect immediately and
surviving a restart, invalid limit updates being rejected, the state machine, card round
paths, discovery, the command allowlist, and an architecture guard that the plugin never
spawns child processes.

The protocol is specified in [SPEC.md](SPEC.md); implementation notes are in
[docs/DESIGN.md](docs/DESIGN.md).

## License

MIT © Tommy. See [LICENSE](LICENSE).