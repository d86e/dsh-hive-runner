# dsh-hive-runner

A DSH host plugin for [Hive](https://github.com/d86e/hive). It turns the old
"one tool call = one round" runner into a **resident supervisor**: a Cordis
service with an effect-owned timer that keeps taking Hive cards for a registry
of repositories while the Web UI is closed.

Concurrency is **demand-driven**: every ready task gets its own subagent. The
number of worker bees equals the current ready-task count, not a configured
number. Real capacity is owned by DSH's `subagent.maxActiveSubagents` and by the
model provider; when that capacity is exhausted the supervisor **queues and
retries**, it never drops a card.

No extra HTTP server, no extra port: the plugin uses DSH's own command
execution (`ctx.shell`), subagent service (`ctx.subagents`) and same-origin
Connection Fetch route. It never imports `node:child_process`, because spawning directly
would bypass the sandbox, session policy, credential scrubbing, output caps and
cancellation (see `dsh-hive-panel/docs/RESEARCH.md` §1).

English | [中文](README.zh-CN.md)

## What it adds

| Surface | Purpose |
| --- | --- |
| `HiveSupervisor` (`ctx.hiveSupervisor`) | Resident, repository-scoped scheduler: tick, drain the ready queue, back off, auto-pause |
| `GET /api/hive-runner?op=status` | Per-repository `{ repo, state, lastRoundAt, lastError, inFlight, paused, backlog }` |
| `POST /api/hive-runner?op=pause` | Pause one repository (`repo` in the JSON body or query string) |
| `POST /api/hive-runner?op=resume` | Resume one repository and clear its failure budget |
| `hive_run_round` tool | Drain the ready queue now in one repository (model-triggered) |
| `hive_tasks_ready` tool | `hive-tasks ready --json` |
| `hive_board` tool | `hive board --json` |
| `hive_supervisor_status` tool | Same payload as `op=status` |

## How many bees

- **One ready card, one subagent.** A repository's worker count is whatever is
  ready at that moment: ten ready cards start ten workers, two start two. The
  cards decide the number; no configured concurrency does.
- **`roleConcurrency` is an operations throttle, not the worker count.** It
  defaults to `null` (unlimited). Configure it only to cap selected roles per
  repository; unlisted roles stay unlimited and `0` disables a role
  (`{ coder: 5 }`, `{ queen: 0 }`).
- **The hard ceiling is DSH's subagent capacity.** `subagent.maxActiveSubagents`
  in the DSH profile (plus the model provider's rate limits) decides how many can
  actually run. When DSH rejects a start with `ACTIVATION_LIMIT_REACHED`, the
  already-claimed card goes back into the queue, waits `capacityRetryMs`
  (default 2 s) and is retried — it is never dropped. `status` reports the queue
  as `backlog: { queued, inFlight, completed }`.
- **Watch and control it on the same route.** `GET
  /api/hive-runner?op=status` lists every repository with its state and backlog;
  `POST ?op=pause` / `?op=resume` with `{ "repo": "/abs/repo" }` stops or
  restarts one repository. A repository auto-pauses after 3 consecutive round
  exceptions by default; `resume` clears the failure budget.

```bash
# queued / running counts for every repository
curl -s 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=status' | jq '.repos[] | {repo, state, backlog}'

# stop and restart one repository
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=pause' \
  -H 'content-type: application/json' -d '{"repo":"/abs/repo"}'
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=resume' \
  -H 'content-type: application/json' -d '{"repo":"/abs/repo"}'
```

The **Capacity** subsection below keeps the operational detail: raising
`maxActiveSubagents`, token cost, and the claim-TTL caveat for large queues.

## Supervisor semantics

A round = read **all** ready cards → claim each card → run it as a DSH subagent →
verify that HEAD moved and that the card's acceptance command passes → record
`done`/`fail`. All Hive/git commands go through `ctx.shell` with an allowlist:
`hive-tasks ready|claim|show|done|fail --json` (plus the fixed
`git rev-parse HEAD` probe and the card's own acceptance command).

- **One task, one subagent.** The default concurrency policy is unlimited: the
  number of workers equals the number of ready cards in the repository.
- **Per repository serial.** One repository has at most one drain in flight;
  distinct repositories may run concurrently up to `maxConcurrentRepos`
  (default 2).
- **Optional role caps.** `roleConcurrency` defaults to `null` (unlimited).
  Configure an object only as an operations throttle; listed roles are capped,
  unlisted roles stay unlimited, and `0` disables a role
  (e.g. `{ coder: 5 }` or `{ queen: 0 }`).
- **Capacity is queued, not dropped.** When DSH rejects a subagent start with
  `ACTIVATION_LIMIT_REACHED` (`subagent.maxActiveSubagents` exhausted), the
  claimed card goes back to the head of the in-memory queue, waits
  `capacityRetryMs` and is retried. `status` exposes the queue as
  `backlog: { queued, inFlight, completed }`.

```text
        new / resume
             │
             ▼
          ┌──────┐  tick due + ready cards   ┌─────────┐   drain done   ┌──────┐
          │ idle │ ───────────────────────▶ │ running │ ─────────────▶ │ idle │
          └──────┘                            └─────────┘                └──────┘
             │                                  │   ▲
             │ tick due, no ready cards         │   │ exception (1st, 2nd)
             ▼                                  ▼   │
          ┌─────────┐  idleBackoffMs 120s   ┌─────────┐
          │ backoff │ ◀──────────────────── │ running │
          └─────────┘                      └─────────┘
                                                │ 3 consecutive exceptions
                                                ▼
                                           ┌────────┐  POST ?op=resume
                                           │ paused │ ──────────────▶ idle
                                           └────────┘
```

| State | Meaning | Next attempt |
| --- | --- | --- |
| `idle` | Registered, waiting; last drain succeeded or nothing ran yet | next tick after `intervalMs` (30 s) |
| `running` | A drain is in flight for this repository (`inFlight: true`) | when it settles |
| `backoff` | No ready cards, or the last drain threw | no cards: `idleBackoffMs` (120 s); exception: `min(idleBackoffMs, intervalMs·2^failures)` → 60 s, 120 s |
| `paused` | Skipped by every tick until a human resumes it | none |

- **Pause** a repository in three ways: config `paused: ["/abs/repo"]` at load,
  `POST /api/hive-runner?op=pause`, or automatically after
  `maxConsecutiveFailures` (default 3) consecutive **round exceptions**.
- **Resume** with `POST /api/hive-runner?op=resume` (body/query `repo`). Resume
  clears `consecutiveFailures` and `lastError`. An auto-paused repository never
  resumes itself: that is the point of the failure budget.
- Card-level failures are **not** round exceptions: a card that produces no
  commit or fails acceptance is recorded as `fail` and the drain continues.
- Environmental errors (no live DSH agent to parent a subagent, no subagent
  provider) are **deferrable**: they set `lastError` and back off for
  `idleBackoffMs`, but do not count towards auto-pause.
- The supervisor starts with one immediate tick, then one tick every
  `intervalMs`. Per-repository due times mean a long drain in one repository
  never blocks another.
- The timer lives in a Cordis effect, so it follows the host plugin lifecycle:
  it keeps running when the browser tab closes and stops when the plugin unloads.

### Capacity: how many bees can actually fly

`roleConcurrency` and the supervisor's own limits are **not** the real
ceiling. The real ceiling is DSH's profile setting
`subagent.maxActiveSubagents` (the desktop profile default is 80 — verify your
profile) plus the model provider's rate limits.

- If a tick finds 200 ready cards, the supervisor queues 200 work items and starts
  as many as DSH admits; the rest show up as `backlog.queued` and are retried
  after `capacityRetryMs` (default 2 s) until they complete.
- To run more concurrently, raise `subagent.maxActiveSubagents` in the DSH
  profile (for example to 128) **and** check the provider's rate limits. Token
  consumption grows roughly linearly with the number of concurrent subagents, so
  measure a small repository first and ramp up.
- If you need a hard, predictable ceiling for ops (load-shedding, cost control),
  use `roleConcurrency` — for example `{ coder: 5, tester: 2 }`.

### Why a live agent can matter

DSH's subagent service parents every child on an Agent. Tool-triggered rounds use
the calling agent. Supervisor rounds have no tool call, so they use
`parentSession` when configured, otherwise the first live agent. If no session
is live, the drain is deferred (status `lastError` explains it, state
`backoff`, no auto-pause) until a session opens. Opening a DSH session restores
work without touching the supervisor.

## Relation to `hive-run --watch`

`hive-run --watch` loops inside one CLI process over one repository, with its own
short backoff. This plugin does **not** invoke `--watch` and does not modify the
`hive-runner` CLI. The supervisor owns the cadence: 30 s tick, 120 s idle
backoff, per-repository state, failure budget, pause API. `hive-run --once` is
still available manually; do not run it against the same repository while the
supervisor is active (claims/leases keep it safe, but the work is duplicated).

## Configuration

Defaults live in [`cordis.patch.yml`](cordis.patch.yml) with comments; the same
keys are accepted as plugin `config`:

| Key | Default | Meaning |
| --- | --- | --- |
| `repos` | `[]` | Absolute repository paths to drive |
| `autoDiscover` | `false` | Scan `discoverRoots` for repos whose git dir has `refs/hive/v1` |
| `discoverRoots` | `[]` | Absolute roots to scan; empty = parents of `repos` |
| `discoverDepth` | `3` | Bounded scan depth; `node_modules`/`.git` are skipped |
| `discoverIntervalMs` | `600000` | Re-discovery period |
| `intervalMs` | `30000` | Tick period |
| `idleBackoffMs` | `120000` | No-work backoff per repository |
| `maxConcurrentRepos` | `2` | Cross-repository concurrency cap (one drain per repo) |
| `maxConsecutiveFailures` | `3` | Round exceptions before auto-pause |
| `paused` | `[]` | Absolute repositories paused at load |
| `agent` / `ttl` | `dsh` / `5m` | Claim identity / claim TTL |
| `roleConcurrency` | `null` | Optional per-role concurrent-worker caps; `null` = unlimited, unlisted roles unlimited, `0` disables |
| `capacityRetryMs` | `2000` | Retry delay for capacity-queued cards |
| `provider` | `spawn` | Subagent provider used for card workers |
| `parentSession` | `null` | Pin supervisor drains to one live session |
| `cwd` | `process.cwd()` | Default repository for tool calls without `repo` |
| `tasksBin` / `hiveBin` / `gitBin` | PATH | Binary overrides; `HIVE_TASKS_BIN` / `HIVE_BIN` win over the first two |
| `cliTimeoutMs` / `headTimeoutMs` / `acceptanceTimeoutMs` | `120000` / `30000` / `900000` | Command timeouts |
| `debug` | `false` | Verbose supervisor logging |

`hive-tasks` must be resolvable from the DSH host's `PATH` (or point
`tasksBin` / `HIVE_TASKS_BIN` at it). The plugin fails loud if `ctx.shell` is
missing instead of falling back to `child_process`.

## Observability and control

```bash
# Status (same-origin, authenticated DSH Web session)
curl -s 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=status' | jq

# Pause one repository
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=pause' \
  -H 'content-type: application/json' \
  -d '{"repo":"/abs/repo"}'

# Resume one repository (query parameter form)
curl -s -X POST 'http://127.0.0.1:<dsh-port>/api/hive-runner?op=resume&repo=%2Fabs%2Frepo'
```

`op=status` response (one entry per repository; extra diagnostic fields included):

```json
{
  "ok": true,
  "op": "status",
  "started": true,
  "intervalMs": 30000,
  "idleBackoffMs": 120000,
  "maxConcurrentRepos": 2,
  "maxConsecutiveFailures": 3,
  "roleConcurrency": null,
  "capacityRetryMs": 2000,
  "lastTickAt": "2026-12-04T00:00:00.000Z",
  "lastDiscoverError": null,
  "repos": [
    {
      "repo": "/abs/repo",
      "state": "running",
      "lastRoundAt": "2026-12-04T00:00:01.000Z",
      "lastError": null,
      "inFlight": true,
      "paused": false,
      "pausedBy": null,
      "pausedReason": null,
      "nextAttemptAt": null,
      "consecutiveFailures": 0,
      "lastCards": 0,
      "lastResults": 0,
      "backlog": { "queued": 37, "inFlight": 80, "completed": 12 }
    }
  ]
}
```

`backlog.queued` = cards waiting for DSH capacity (or a role cap);
`backlog.inFlight` = card workers currently running; `backlog.completed` =
cards finished in the current/last drain. Unknown `op` → `400`. Missing
`repo` → `400`. Unknown `repo` → `404`.

## Install

Install into the profile that boots the DSH host where you want the supervisor to
run. For the **desktop** profile (the one the DSH Desktop app runs), edit it by
hand — `dsh plugin --profile desktop ...` refuses because that profile is
managed exclusively by the Electron application:

```diff
   "dependencies": {
+    "dsh-hive-runner": "link:/path/to/dsh-hive-runner",
   },
   "dsh": {
     "profile": {
       "bundles": [
+        "dsh-hive-runner"
       ]
     }
   }
```

```bash
cd ~/.dsh/profiles/desktop
pnpm install
```

The trailing JSON comma depends on where the entry lands: keep it when
another dependency follows, drop it for the last one. Add `config.repos` (or
`autoDiscover`) to the `hive-runner` entry in the profile's `cordis.patch.yml`,
then restart DSH. On a CLI profile such as `web` you
can also use `dsh plugin --profile web add /path/to/dsh-hive-runner`; check that
`bundles` in that profile's `package.json` lists `dsh-hive-runner`.

## Tests

```bash
npm test          # or: node --test test/*.test.js
```

The suite is a pure shim (no DSH process, no timers, no real CLI) and covers:
the default unlimited start of N ready cards, capacity-exhaustion queueing
without dropping a card, optional role caps queueing the excess, the tick state
machine (ready → run, empty → backoff, paused → skip, 3 failures → auto-pause),
pause/resume routing, the command allowlist and quoting, discovery, card
done/fail paths, and an architecture guard that the plugin never spawns child
processes.

## Risks / limits

- Depends on DSH 0.2.2-rc.* public host APIs (`ctx.shell`, `ctx.subagents`,
  `ctx.tools`, `connection.fetch.register`); re-run the suite on DSH upgrades.
- **Capacity is external and finite.** DSH's `subagent.maxActiveSubagents`
  (desktop profile default 80 — check your profile) and provider rate limits cap
  real parallelism. Over-capacity cards wait in `backlog.queued` and are retried;
  raising `maxActiveSubagents` (for example 128) increases throughput, but
  token consumption grows roughly linearly with concurrency — start with a small
  repository and ramp up. Use `roleConcurrency` if you need a deterministic cap.
- Queued cards hold their Hive claim while waiting; if the queue outlives the
  claim TTL (`ttl`, default 5m) the card becomes reclaimable and the queued copy
  is skipped as "claim held/lost". Raise `ttl` for large backlogs.
- Supervisor drains are agentless: the deployment sandbox default applies, with
  the repository pinned as the policy workspace root. A `read-only` deployment
  mode makes claim/write commands fail (recorded in `lastError`), by design.
- Card workers need a live parent Agent (see above); without one drains defer.
- A card's `acceptance` command is repository-controlled shell, run under the
  same sandbox policy; treat the repository as trusted input.
- A drain keeps waiting for DSH capacity (with `capacityRetryMs` retries) while
  the queue is non-empty; if other agents hold every subagent slot for a long
  time, pause the repository through the API instead of expecting a timeout.
- The in-memory queue does not survive a DSH restart; claimed cards return to the
  board after the claim TTL.
- `hive-tasks` must be on the host PATH or configured explicitly.

## License

MIT
