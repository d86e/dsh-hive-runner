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

While DSH Desktop is not running, add `"dsh-hive-runner": "^0.6.7"` to the profile's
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
