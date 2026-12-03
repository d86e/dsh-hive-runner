# dsh-hive-runner

A DSH host plugin for [Hive](https://github.com/d86e/hive). It runs a **resident
supervisor** inside DSH: while the app is open, it keeps taking ready Hive task
cards for a set of repositories and runs one DSH subagent ("bee") per card,
respecting the per-role concurrency limits you set in the Hive panel.

The supervisor lives in the DSH host process (not in the browser tab): close the
panel or the window and it keeps working as long as DSH is running. It uses
DSH's own shell and subagent services, so commands stay inside the deployment
sandbox; it never spawns processes outside the harness.

English | [中文](README.zh-CN.md)

## What it does

- For every configured repository it reads the ready task cards and dispatches
  one worker subagent per card.
- **Only live workers occupy a slot.** A card that is waiting for a slot is not
  counted; when a worker finishes its card, the slot is freed immediately and
  the next waiting card of the same role starts.
- Each role has its own limit. The default is **5 live workers per role**
  (other roles not listed also default to 5).
- **0 pauses a role**: its ready cards stay on the Hive board and are not
  dispatched.
- A repository is always processed one drain at a time; different repositories
  can run in parallel (2 by default).
- A card that produces no commit, fails its acceptance command or whose worker
  stops early is recorded as failed in Hive; the rest of the queue continues.
- If a repository keeps failing, it backs off and is auto-paused after three
  consecutive failures. Paused repositories never resume by themselves.

## Changing the number of bees

Everything is controlled from the **Hive panel**:

1. Open the Hive panel in DSH and select the **Runner** tab.
2. In **Per-role workers** (每角色蜂数量) set the number for each role: this is
   how many live workers of that role may run at the same time in that
   repository. Use 0 to pause a role.
3. Changes take effect immediately (no restart, no plugin reload).
4. The value is saved to `<repo>/.hive/limits.json`, so it also survives DSH
   restarts. The file is plain JSON and **safe to commit** into the repository,
   which shares the same limits with every teammate and every machine.

To pause or resume the whole repository, use the **Pause / Resume** button in
the same Runner tab. Pause stops new work from being scheduled; cards that are
already running finish, and resume makes the repository eligible again on the
next tick.

The panel also shows, per role, the configured limit, how many workers are live
right now, and how many cards are waiting for a slot.

## How many bees should I set?

The limits are user settings, not a hardcoded number. Small values (the default
5 per role) keep token cost predictable. Only when you set the values very high
does the supervisor approximate "as many bees as ready tasks", because the real
ceiling is DSH's subagent capacity plus the model provider's rate limits:

- DSH's profile setting `subagent.maxActiveSubagents` (desktop profile default
  80 — check your profile) caps how many subagents can exist at once across the
  whole app. If more cards become ready than the capacity allows, they simply
  wait and are retried; no card is dropped.
- Token consumption grows roughly linearly with the number of concurrent bees.
  Measure a small repository first, then raise the numbers.
- If you want more parallelism than the default, raise both the panel limits and
  `subagent.maxActiveSubagents` (for example to 128), and confirm the provider
  rate limits.

## Configuration

Deployment defaults live in [`cordis.patch.yml`](cordis.patch.yml); the same
keys are accepted as plugin `config`. User-facing keys:

| Key | Default | Meaning |
| --- | --- | --- |
| `repos` | `[]` | Absolute repository paths to drive |
| `autoDiscover` | `false` | Find initialized Hive repositories under `discoverRoots` |
| `discoverRoots` | `[]` | Roots to scan when auto-discovering; empty = parents of `repos` |
| `intervalMs` / `idleBackoffMs` | `30000` / `120000` | How often to look for work / how long to wait when a repository is empty |
| `maxConcurrentRepos` | `2` | How many repositories may work at the same time |
| `roleConcurrency` | `{ coder: 5, tester: 5 }` | Initial/fallback per-role worker limits |
| `defaultRoleConcurrency` | `5` | Fallback for roles not listed in `roleConcurrency` |
| `paused` | `[]` | Repositories paused at startup (absolute paths) |
| `agent` / `ttl` | `dsh` / `5m` | Identity and lease TTL for claims |
| `provider` | `spawn` | DSH subagent provider used for workers |
| `parentSession` | `null` | Optional live session used as the parent for workers |

`roleConcurrency` is only the initial value and the fallback; the per-repository
panel values in `.hive/limits.json` take precedence for the roles they contain.
Repository-specific defaults can also be written in the config with
absolute-path keys, for example `{ "/abs/repo": { "coder": 3 } }`.

`hive-tasks` must be resolvable from the DSH host's `PATH` (or configured as
`tasksBin`). If DSH's shell service is unavailable the plugin fails loudly
instead of bypassing the sandbox.

## Relation to `hive-run --watch`

`hive-run --watch` loops inside one CLI process over one repository. This plugin
does **not** invoke `--watch` and does not modify the `hive-runner` CLI: the
supervisor owns the cadence (tick every 30 s, back off when empty, persist
per-role limits, pause/resume from the panel). `hive-run --once` still works
manually; do not run it against a repository while the supervisor is active on
the same repository.

## Install

Install into the profile that boots the DSH host where the supervisor should run.
The **desktop** profile is managed by the DSH Desktop app, so
`dsh plugin --profile desktop ...` refuses to edit it; edit it by hand:

1. In `~/.dsh/profiles/desktop/package.json`, add
   `"dsh-hive-runner": "link:/path/to/dsh-hive-runner"` to `dependencies` and
   `"dsh-hive-runner"` to `dsh.profile.bundles`.
2. Run `cd ~/.dsh/profiles/desktop && pnpm install`.
3. Add your repositories to the `hive-runner` entry in that profile's
   `cordis.patch.yml`, restart DSH, and open the Hive panel Runner tab.

For a CLI profile such as `web`, `dsh plugin --profile web add /path/to/dsh-hive-runner`
also works; check that `dsh.profile.bundles` lists `dsh-hive-runner`.

## Internal documentation

Protocol and implementation details (transport route, request/response shapes,
state-machine internals, persistence precedence) are for maintainers only:
[docs/DESIGN.md](docs/DESIGN.md).

## Tests

```bash
npm test          # or: node --test test/*.test.js
```

The suite is a pure shim (no DSH process, no real timers, no real CLI) and covers
the default five-per-role limits, live-only slot accounting with immediate
refill, queued cards not occupying slots, 0 pausing a role, persisted limits
taking effect immediately and surviving a restart, invalid limit updates being
rejected, the state machine, the card round paths, discovery, the command
allowlist and an architecture guard that the plugin never spawns child
processes.

## Risks / limits

- The hard ceiling is DSH's `subagent.maxActiveSubagents` plus provider rate
  limits; those cards wait and retry, so very large limits do not increase real
  throughput by themselves. Token cost grows with concurrency.
- Cards waiting in a repository's queue hold their Hive claim; if the wait
  outlives the claim TTL (`ttl`, default 5m) the claim expires and the card can
  be reclaimed. Raise `ttl` for very large queues.
- Workers need a live DSH agent as their parent. If no session is live, the
  repository waits (and says why in the panel) instead of failing.
- Supervisor work is agentless with respect to sandbox mode: the deployment's
  default policy applies with the repository pinned as the workspace root. A
  read-only deployment therefore cannot claim/write cards.
- A card's acceptance command is repository-controlled shell executed under the
  same sandbox policy; treat the repository as trusted input.
- Queues are in memory; after a DSH restart, claimed cards return to the board
  after their claim TTL.
- `hive-tasks` must be on the host PATH or configured explicitly.

## License

MIT
