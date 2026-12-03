# dsh-hive-runner — protocol specification

Status: 0.6.7, verified against DSH 0.2.2-rc.5.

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
  "supervisorSessionId": "sup-session-id",
  "supervisorSessionSource": "dedicated",
  "supervisorSessionTitle": "Hive supervisor",
  "supervisorSessionError": null,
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
      "parentSource": "dedicated",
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
          "parentSource": "dedicated",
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
- `supervisorSession*` — the dedicated host session that parents every worker:
  its session id, `source` (`dedicated` | `degraded` | `fallback`), title and the
  last reason it could not be created/kept alive.
- `parentSource` — whether this repository's workers currently use the dedicated
  supervisor session (`dedicated`) or a fallback live agent (`fallback`).
- `workers` — the cards currently running in this repository, each with
  `cardId`, `role`, `agent`, `sessionId`, `agentName`, `parentSource`, `startedAt`, `lastOutputAt`,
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

Every card worker is parented to a dedicated host Agent + Session titled `Hive
supervisor`. The plugin creates it at startup through `ctx.agents.create()` and titles
it with `ctx.sessionTitle.rename()`, keeps it alive with a retry timer, and never uses
a user chat session as the parent when the dedicated one is available. Dispatch does
not depend on any user session being live. If creation fails or the dedicated session
is disposed, status reports `supervisorSessionSource: "degraded" | "fallback"` with
`supervisorSessionError`, per-repository `parentSource` and the same source on live
workers/run records; only then does the runner fall back to a live agent.

Before every drain the supervisor requires a Hive-initialised repository whose
`<repo>/.git/hooks/pre-commit` runs merge-on-commit (it mentions merge-on-commit or moc).
A missing hook is a deferrable environment error: the repository backs off,
`environmentError` is reported, and no card is failed and no auto-pause counts.

Per card:

1. `hive guard <scope...> --task <id> --ttl <ttl> --json` announces the card's scope
   before the worker starts, using the claim agent and a per-card `HIVE_INSTANCE` (the
   card id) so concurrent workers of one runner are distinct announcers. hive-consensus
   1.5.0 announcements never block: `hive guard` always exits 0 and publishes the
   announced paths on the board. The runner parses the JSON document's advisory
   `overlaps` array, logs the agent names and keeps the entries on the run record. A
   non-zero exit (an unexpected CLI problem) and malformed or empty JSON are tolerated:
   they are logged or ignored and never fail the card.
2. `hive recall` runs once for every scope entry and once for the repository root (query
   `.`); the deduplicated lessons are injected at the top of the worker prompt (after
   the title/role, before the goal) under `## Recalled experience (hive recall)`. A read
   error is logged and recorded on the run record's `lessons.error`, and never blocks
   the card. Writing lessons (`hive lesson add`) and reading them at the start are a
   pair: a lesson nobody reads does not compound.
3. The worker prompt hard-codes the consensus rules (announce every scope entry
   including `resource:` keys with `--task <card id>` and the runner's claim identity,
   so the worker's announcement belongs to this card and can never be mistaken for
   another writer's; treat overlaps as information only, keep working and do not shrink
   the scope; clear your own announcements before finishing; never delete another
   agent's announcements) and the commit rules (plain `git commit` only, never
   `--no-verify`/history rewrites, resolve hook conflicts in place keeping both sides).
4. Every Hive/git shell command carries `HIVE_AGENT=<claim identity>` in its
   environment; every per-card Hive command (`claim`, `guard`, `done`, `fail`,
   `release`, `renew`) also carries `HIVE_INSTANCE=<card id>`. Worker subagent
   activations inject both variables into the
   in-process worker environment for their lifetime (DSH's model-facing bash tool
   inherits ambient env) and restore the previous values afterwards.
5. Done verification requires HEAD to have moved and the merge-on-commit hook to still be
   present; announcements for the scope are best-effort released after done or fail.
6. Every attempt writes `<repo>/.hive/runs/<cardId>.json`: `running` when the attempt
   starts, a second `running` write after the lesson read (now carrying `lessons`), then
   the terminal state for done, failed and exceptional endings. The record carries
   `cardId`, `agent`, `startedAt`, `endedAt`, `status`, optional
   `exitCode`/`commit`, optional `overlaps` (`[{ key, agent, task, expiresAt }]`, only
   entries with a non-empty string agent, capped at 100, omitted when empty), `lessons`
   (`{ count, scopes, error? }`: the number of deduplicated lessons read, the queries
   used and the read error when one occurred), and `output` (the worker's final
   result message only: the text blocks of its last assistant message, with
   reasoning/thinking, tool calls and the narration around them stripped; a provider
   that returned no typed text block falls back to the last non-empty text, and a run
   with no text at all falls back to the card verdict; capped to the smaller of the
   last 200 lines and the last 32 KiB of UTF-8). A started worker activation
   also adds `sessionId` (the child Session id returned by `startActivation`) and
   `agentName` (its model-facing child name); both keys are omitted when no activation
   was accepted (for example an activation that threw, or a deferrable environment
   error), so consumers can distinguish "no worker chat" from an empty value. The
   running record is rewritten as soon as the activation is accepted, so a card that is
   still in progress already exposes its worker Session and name. The file is
   overwritten per attempt, so only the most recent run is kept; read failures and
   write failures are ignored by the round and never change the card verdict. While the
   worker runs, the record also carries `heartbeat` (`ok`/`warn`) and
   `lastOutputAt`, advanced when the repository HEAD moves.
7. Every card has a hard wall-clock limit `cardTimeoutMs` (default 15 min). At the
   deadline the worker signal is aborted, the card is recorded failed with a timeout
   reason, and the scope announcements are released. The claim TTL never aborts a
   running card. A running worker whose HEAD has not moved for `heartbeatWarnMs`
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
