# dsh-hive-runner — protocol specification

Status: 0.6.5, verified against DSH 0.2.2-rc.5.

This document is normative for the host contract of the plugin. It is written for
maintainers: user documentation is [README.md](README.md) and
[README.zh-CN.md](README.zh-CN.md) and deliberately omits these details. Implementation
notes are in [docs/DESIGN.md](docs/DESIGN.md).

## 1. Package contract

| Field | Value | Meaning |
| --- | --- | --- |
| `name` | `dsh-hive-runner` | Package and Cordis plugin name |
| `main` / `exports["."]` | `./index.js` | Cordis host plugin (`name`, `inject`, `apply`) |
| `dsh.bundle.patch` | `./cordis.patch.yml` | Inserts the host plugin entry (`id: hive-runner`) into the composition |
| `peerDependencies` | `@deepseek-ai/dsh-tools` | Provided by the DSH host |
| `engines.node` | `>=22` | Matches the DSH runtime |

## 2. Host surfaces

| Surface | Registration | Purpose |
| --- | --- | --- |
| `HiveSupervisor` | `ctx.provide('hiveSupervisor', supervisor)` | Resident scheduler service |
| Timer | `ctx.effect(() => { supervisor.start(); return () => supervisor.stop() })` | Ticks while DSH runs, independent of browser tabs |
| Fetch route | `ctx.connection.fetch.register({ path: '/api/hive-runner', methods: ['GET','POST'], requestBody: 'buffered', fetch })` | Same-origin control and observability |
| Tools | `ctx.tools.register(defineTool(...))` | `hive_run_round`, `hive_tasks_ready`, `hive_board`, `hive_supervisor_status` |

All shell work goes through `ctx.shell.resolve` + `ctx.shell.execute`; card workers are
DSH subagents started with `ctx.subagents.startActivation`. The plugin never imports
`node:child_process` (architecture test).

## 3. HTTP protocol

Path: `/api/hive-runner`, JSON request/response, same-origin and authenticated by DSH's
connection layer.

Errors: unknown `op` -> `400`; missing `repo` -> `400`; unknown repository -> `404`;
wrong method -> `405` (`hive/method-not-allowed`).

### 3.1 `GET ?op=status`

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
      "limitsError": null,
      "environmentError": null,
      "mode": null,
      "frozenSkipped": 0,
      "lastSkipReason": null
    }
  ]
}
```

- `roles[role].limit` — effective live-worker cap (persisted file > repo config >
  global role config > `defaultRoleConcurrency`).
- `roles[role].live` — workers running right now; a finished worker frees its slot
  immediately.
- `roles[role].queued` — fetched cards waiting for a slot; they do not count as live.
- `backlog` — aggregate `{ queued, inFlight, completed }` for the current or last drain.
- `workers` — the cards currently running in this repository, each with
  `cardId`, `role`, `agent`, `sessionId`, `agentName`, `startedAt`, `lastOutputAt`,
  `heartbeat` (`ok` | `warn`), `claimDeadline` and `timeoutAt`; the panel uses the
  Session id to open the worker chat.
- `state` — `idle` | `running` | `backoff` | `paused`.

### 3.2 `POST ?op=pause` / `POST ?op=resume`

Body or query: `{ "repo": "/abs/repo" }`. Response:
`{ ok: true, op: "pause"|"resume", repo: <repository status> }`.

### 3.3 `POST ?op=limits`

Body:

```json
{ "repo": "/abs/repo", "roleLimits": { "coder": 2, "tester": 0 } }
```

- Values are integers `0..999`; `0` pauses the role. Role names match
  `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`.
- The values merge into `<repo>/.hive/limits.json` (atomic write) and apply to the next
  dispatch immediately; a running drain reads limits only at its start.
- Response: `{ ok: true, op: "limits", repo: <repository status> }`.
- Malformed values -> `400` `hive/invalid-role-limits`.

## 4. Per-repository limits

Precedence for one role in one repository:

1. `<repo>/.hive/limits.json` role entry (written by `op=limits`, read at startup,
   hot-reloaded when mtime/size changes);
2. `config.roleConcurrency["<abs repo>"]` (repository override in the plugin config);
3. `config.roleConcurrency[role]` (global role map; default `{ coder: 5, tester: 5 }`);
4. `config.defaultRoleConcurrency` (default `5`, for every role not listed above).

The persisted file contains only runtime overrides and is safe to commit. Shape:
`{ "coder": 2, "tester": 0 }`. A malformed file is ignored, previous values stay and
`limitsError` is reported in status.

## 5. Concurrency and capacity

- At most 5 **live** workers per role per repository by default.
- Queued cards do not occupy a slot; when a worker finishes it immediately takes the next
  queued card of the same role.
- `maxConcurrentRepos` (default 2) limits how many repositories drain at the same time;
  a single repository is always serial.
- DSH's `subagent.maxActiveSubagents` is the hard ceiling below the plugin:
  `startActivation` can reject with `ACTIVATION_LIMIT_REACHED`. The queue requeues the
  claimed card, waits `capacityRetryMs` (default 2000) and retries; nothing is dropped.
- A role limit of `0` leaves the role's ready cards untouched on the Hive board.

## 6. Supervisor state machine

```text
idle --tick, ready cards--> running --drain done--> idle (next tick)
idle --tick, no cards--> backoff (idleBackoffMs)
running --drain exception--> backoff (intervalMs * 2^failures, capped at idleBackoffMs)
running --3 consecutive exceptions--> paused (auto; requires explicit resume)
paused --resume--> idle
```

Card-level failures (no commit, acceptance failure, non-completed subagent) are recorded
in Hive as `fail` and do not count as round exceptions. Environmental errors (no live
parent agent, no subagent provider) are deferrable: they set `lastError` and back off
for `idleBackoffMs` without consuming the failure budget.

## 7. Tools

All tools return a JSON string. `repo` defaults to `config.cwd` and must be a configured
repository unless it is that default.

| Tool | Parameters | Output |
| --- | --- | --- |
| `hive_run_round` | `repo`, `ttl`, `agent` | Per-card results, role state and remaining queue |
| `hive_tasks_ready` | `repo`, `role`, `limit` | Ready cards, best first |
| `hive_board` | `repo` | Presence board |
| `hive_supervisor_status` | - | Same data as `GET ?op=status` |

Tool-triggered rounds use the calling Session's sandbox policy; resident rounds use the
deployment policy with the repository pinned as the workspace root.

## 8. Round preconditions and worker protocol

Before every drain the supervisor requires a Hive-initialised repository whose
`<repo>/.git/hooks/pre-commit` runs merge-on-commit (it mentions merge-on-commit or moc).
A missing hook is a deferrable environment error: the repository backs off,
`environmentError` is reported, and no card is failed and no auto-pause counts.

Per card:

1. `hive guard <scope...> --agent <claim identity>` co-signs the card's leases before
   the worker starts, using the SAME identity as `hive claim` (a different identity would
   be denied by the claim's own leases). Exit 2 with our own identity as the holder is
   allowed and renewed; exit 2 means another agent holds the scope: that card fails with
   the holder information and
   no worker or commit happens.
2. `hive recall <scope>` lessons are injected into the worker prompt (best effort).
3. The worker prompt hard-codes the consensus rules (guard every scope entry including
   `resource:` keys, stop and report on exit 2, never edit out of scope or drop lease
   refs) and the commit rules (plain `git commit` only, never `--no-verify`/history
   rewrites, resolve hook conflicts in place).
4. Every Hive/git shell command carries `HIVE_AGENT=<claim identity>` in its environment.
   Worker subagent activations inject that variable into the in-process worker environment
   for their lifetime (DSH's model-facing bash tool inherits ambient env), and the worker
   prompt requires `HIVE_AGENT` on every command, especially `git commit`. A pre-commit
   warning that `HIVE_AGENT is not set` / lease enforcement was skipped is detected in the
   worker output and raised as the deferrable environment error
   `hive/no-hive-agent-env`: the repository backs off and reports `environmentError`; the
   card is neither done nor failed and no auto-pause counts.
5. Done verification requires HEAD to have moved and the merge-on-commit hook to still be
   present; leases for the scope are best-effort released after done or fail.
6. Every attempt writes `<repo>/.hive/runs/<cardId>.json`: `running` when the attempt
   starts, then the terminal state for done, failed, guard-denied and exceptional
   endings. The record carries `cardId`, `agent`, `startedAt`, `endedAt`, `status`,
   optional `exitCode`/`commit`, and `output` (the smaller of the worker's last 200
   lines and its last 32 KiB of UTF-8). A started worker activation also adds
   `sessionId` (the child Session id returned by `startActivation`) and `agentName`
   (its model-facing child name); both keys are omitted when no activation was
   accepted, for example after a guard denial, so consumers can distinguish
   "no worker chat" from an empty value. The running record is rewritten as soon as
   the activation is accepted, so a card that is still in progress already exposes
   its worker Session and name. The file is overwritten per attempt, so only the
   most recent run is kept; read failures and write failures are ignored by the
   round and never change the card verdict. While the worker runs, the record also
   carries `heartbeat` (`ok`/`warn`) and `lastOutputAt`, advanced when the
   repository HEAD moves.
7. Every card has a hard wall-clock limit `cardTimeoutMs` (default 15 min). At the
   deadline the worker signal is aborted, the card is recorded failed with a timeout
   reason, and the scope leases are released. While the worker is in flight the claim
   lease is checked every `leaseCheckMs` (default 1 s); an expired claim aborts the
   worker, records the card failed with a lease-expiry reason and releases the leases
   immediately. A running worker whose HEAD has not moved for `heartbeatWarnMs`
   (default 5 min) is marked `heartbeat: "warn"` in status and the run record;
   heartbeat polling uses `heartbeatIntervalMs` (default 30 s).

The supervisor reads the Hive mode every round: in freeze mode only fix cards are
dispatched, other ready cards stay on the board and are reported through `mode`,
`frozenSkipped` and `lastSkipReason`.

## 9. Security invariants

- Commands are built from fixed templates; ids, roles, agents, TTLs and shas are
  regex-validated, free text is POSIX-quoted before entering `bash -c`.
- Card `acceptance` is repository-controlled shell under the same policy: treat the
  repository as trusted input.
- The route is same-origin and authenticated by DSH; no port is opened.
- Auto-paused repositories require an explicit resume.

## 10. Compatibility

Host APIs used: `tools.register`, `shell.resolve/execute`, `subagents.startActivation`,
`connection.fetch.register`, `provide`, `effect`. A DSH upgrade can change these:
re-run `npm test` and `npm run check` against the installed DSH before releasing.
