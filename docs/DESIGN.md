# dsh-hive-runner — design and wire protocol

This document is for maintainers. User documentation lives in
[`README.md`](../README.md) / [`README.zh-CN.md`](../README.zh-CN.md) and does
not describe transport details.

## 1. Host surfaces

| Surface | Registration | Purpose |
| --- | --- | --- |
| `HiveSupervisor` | `ctx.provide('hiveSupervisor', supervisor)` | Resident scheduler service |
| Timer | `ctx.effect(() => { supervisor.start(); return () => supervisor.stop(); })` | Ticks while DSH runs, independent of browser tabs |
| Fetch route | `ctx.connection.fetch.register({ path: '/api/hive-runner', methods: ['GET','POST'], requestBody: 'buffered', fetch })` | Same-origin control/observability |
| Tools | `ctx.tools.register(defineTool(...))` | `hive_run_round`, `hive_tasks_ready`, `hive_board`, `hive_supervisor_status` |

All shell work goes through `ctx.shell.resolve` + `ctx.shell.execute`; card
workers are DSH subagents via `ctx.subagents.startActivation`. No
`node:child_process` anywhere (architecture test enforces this).

## 2. HTTP protocol

Path: `/api/hive-runner`. JSON request/response. Unknown `op` → `400`;
missing `repo` → `400`; unknown `repo` → `404`.

### `GET ?op=status`

Response:

```json
{
  "ok": true,
  "op": "status",
  "started": true,
  "intervalMs": 30000,
  "idleBackoffMs": 120000,
  "maxConcurrentRepos": 2,
  "maxConsecutiveFailures": 3,
  "roleConcurrency": { "coder": 5, "tester": 5 },
  "repoRoleConcurrency": {},
  "defaultRoleConcurrency": 5,
  "capacityRetryMs": 2000,
  "queenSessionId": "queen-session-id",
  "waiting": null,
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
      "lastCheckAt": "2026-12-04T00:00:02.000Z",
      "nextAttemptAt": null,
      "consecutiveFailures": 0,
      "lastCards": 0,
      "lastResults": 0,
      "waiting": null,
      "backlog": { "queued": 3, "inFlight": 5, "completed": 12 },
      "roles": {
        "coder": { "limit": 5, "live": 5, "queued": 3 },
        "tester": { "limit": 5, "live": 0, "queued": 0 }
      },
      "workers": [
        {
          "cardId": "readme-89ab",
          "role": "coder",
          "agent": "dsh",
          "sessionId": "session-id",
          "agentName": "agent-1",
          "startedAt": "2026-12-04T00:00:03.000Z",
          "lastOutputAt": "2026-12-04T00:02:00.000Z",
          "heartbeat": "ok",
          "claimDeadline": "2026-12-04T00:05:03.000Z",
          "timeoutAt": "2026-12-04T00:15:03.000Z"
        }
      ],
      "limitsError": null
    }
  ]
}
```

- `roles[role].limit` — effective live-worker cap (persisted file > config >
  `defaultRoleConcurrency`).
- `roles[role].live` — card workers running **now**; a completed worker frees
  its slot immediately.
- `roles[role].queued` — fetched cards waiting for a slot (they do not count
  against `live`).
- `backlog` — aggregate `{ queued, inFlight, completed }` for the current or
  last drain.
- `queenSessionId` — the queen conversation registered by the panel; every worker is
  parented to exactly this Session. `waiting` is `"no-queen-session"` until the
  registration arrives (startup-order hint, not an error); the supervisor never
  falls back to another Session. Workers/run records carry `parentSource: "queen"`.
- `workers` — live workers in this repository: `cardId`, `role`, `agent`,
  `sessionId`, `agentName`, `startedAt`, `lastOutputAt`, `heartbeat`
  (`ok`/`warn`), `claimDeadline`, `timeoutAt`. The Session id is written into the
  `.hive/runs/<cardId>.json` record as soon as the activation is accepted.
- `state` — `idle` | `running` | `backoff` | `paused`.

Every card has a hard `cardTimeoutMs` deadline (default 15 min); when it expires
the worker is aborted, the card is recorded failed and its announcements are released.
The claim TTL is observability only (`claimDeadline` in status) and never aborts a
running card. While a worker runs, the repository HEAD is polled as the output signal;
no movement for `heartbeatWarnMs` marks `heartbeat: "warn"` in status/run record.

### `POST ?op=pause` / `POST ?op=resume`

Body or query: `{ "repo": "/abs/repo" }`. Returns
`{ ok: true, op: "pause"|"resume", repo: <repository status> }`.

### `POST ?op=limits`

Body:

```json
{ "repo": "/abs/repo", "roleLimits": { "coder": 2, "tester": 0 } }
```

- `roleLimits` values are integers `0..999`; `0` pauses the role. Role names
  match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`.
- The values merge into `<repo>/.hive/limits.json` (atomic write) and apply to
  the next dispatch immediately; a running drain reads limits only at its start.
- Returns `{ ok: true, op: "limits", repo: <repository status> }`.
- Malformed values → `400` `hive/invalid-role-limits`; non-POST → `405`
  `hive/method-not-allowed`; unknown repo → `404`.

### `POST ?op=queen`

Body: `{ "sessionId": "<live queen Session id>" }`.

- Registers the queen conversation that owns every worker. The panel calls this
  when its init/queen activation succeeds (or calls the `hiveSupervisor`
  service's `setQueenSession()` from the host side). Registration is in-memory;
  after a plugin restart the next panel access re-registers it.
- Until registration the supervisor does not dispatch: `status` reports
  `waiting: "no-queen-session"` per repository and at the top level. This is a
  startup-order hint, not an error; the supervisor never picks another Session.
- Returns `{ ok: true, op: "queen", queenSessionId, waiting: null, repos: ... }`.
- Missing `sessionId` -> `400` `hive/missing-session-id`; non-POST -> `405`.
## 3. Per-repository limits

Precedence for one role in one repository:

1. `<repo>/.hive/limits.json` role entry (runtime/persisted, written by
   `op=limits`, read at startup and hot-reloaded when mtime/size changes);
2. `config.roleConcurrency["<abs repo>"]` (repo override in the plugin config);
3. `config.roleConcurrency[role]` (global role map; default
   `{ coder: 5, tester: 5 }`);
4. `config.defaultRoleConcurrency` (default `5`; applies to every role not
   listed above).

The persisted file contains only runtime overrides and is safe to commit. A
malformed file is ignored (previous in-memory values stay, `limitsError` is
reported in status). File shape:

```json
{ "coder": 2, "tester": 0 }
```

## 4. Concurrency and capacity

- Default behaviour: at most 5 **live** workers per role per repository.
- Queued cards do not occupy a slot. A worker that finishes a card immediately
  takes the next queued card of the same role.
- `maxConcurrentRepos` (default 2) limits how many repositories may drain at the
  same time. A repository is always serial.
- DSH's `subagent.maxActiveSubagents` is the hard ceiling below the plugin:
  `startActivation` can reject with `ACTIVATION_LIMIT_REACHED`. The queue
  treats that as a retry: the claimed card goes back to its role queue, the
  worker waits `capacityRetryMs` (default 2000), and retries. Nothing is
  dropped.
- A role limit of `0` leaves its ready cards untouched on the Hive board.

## 5. Supervisor state machine

```text
idle --tick, ready cards--> running --drain done--> idle (next tick in intervalMs)
idle --tick, no cards--> backoff (idleBackoffMs 120s)
running --drain exception--> backoff (intervalMs * 2^failures, capped idleBackoffMs)
running --3 consecutive exceptions--> paused (auto; requires resume)
paused --resume--> idle
```

Card-level failures (no commit / acceptance failure / non-completed subagent)
are recorded in Hive as `fail` and do not count as round exceptions.
Environmental errors (no live parent Agent, no subagent provider) are
deferrable: they set `lastError` and back off for `idleBackoffMs` without
consuming the failure budget.

## 6. Module layout

| File | Responsibility |
| --- | --- |
| `index.js` | Cordis plugin entry: config, limits store, supervisor service/timer, Fetch route, tools |
| `lib/supervisor.js` | Repository registry + state machine + per-repo queue/backlog/roles; exposes `setRoleLimits` |
| `lib/queue.js` | Live-only per-role worker pools, immediate slot refill, capacity requeue, per-role state callback |
| `lib/round.js` | One card end to end: claim → announcement/timeout guard (`hive guard` overlaps) + lesson read (`hive recall`) → subagent activation → commit/acceptance verify → done/fail + last-run record |
| `lib/runs.js` | `<repo>/.hive/runs/<cardId>.json` last-run records: path validation, 200-line/32-KiB output truncation, optional worker `sessionId`/`agentName`, advisory `overlaps`, `lessons` read summary, best-effort write |
| `lib/limits.js` | `<repo>/.hive/limits.json` read/write/hot-reload and precedence helpers |
| `lib/config.js` | Config defaults/validation, role map parsing, effective-limit helpers |
| `lib/commands.js` | Allowlisted `hive-tasks` / `git` / acceptance commands with shell quoting |
| `lib/shell.js` | `ctx.shell.resolve/execute` adapter (sandbox policy per call) |
| `lib/discover.js` | `refs/hive/v1` repository discovery |
| `lib/http.js` | `/api/hive-runner` Fetch route (status/pause/resume/limits) |

## 7. Security notes

- Commands are built from fixed templates; card ids, roles, agents, TTLs and
  shas are regex-validated, free text is POSIX-quoted before entering `bash -c`.
- Agentless supervisor calls resolve the deployment sandbox policy and pin its
  workspace root to the target repository; tool-triggered calls use the calling
  session's policy.
- Card `acceptance` is repository-controlled shell under the same policy: treat
  the repository as trusted input.

## 8. Tests

`node --test test/*.test.js`. Suites: supervisor state machine and limits
persistence/hot reload, live-only role queue, single-card round paths (announcement
overlaps, lesson reads, timeouts), config,
HTTP protocol (including `op=limits` validation), discovery, command allowlist,
and an architecture guard (no child processes; README protocol hygiene).
