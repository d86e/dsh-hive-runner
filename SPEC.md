# dsh-hive-runner — protocol specification

Status: 0.8.0, verified against DSH 0.2.2-rc.5.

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
| `engines.node` | `>=22.19` | Matches the DSH runtime |

## 2. Host surfaces

| Surface | Registration | Purpose |
| --- | --- | --- |
| `HiveSupervisor` | `ctx.provide('hiveSupervisor', supervisor)` | Resident scheduler service |
| Timer | `ctx.effect(() => { supervisor.start(); patrol.start(); return () => { patrol.stop(); supervisor.stop() } })` | Ticks while DSH runs, independent of browser tabs |
| Fetch route | `ctx.connection.fetch.register({ path: '/api/hive-runner', methods: ['GET','POST'], requestBody: 'buffered', fetch })` | Same-origin control and observability |
| Queen notifier | `agent.followup(createUserMessage(...))` on the live registered queen Session | Delivers one anomaly digest; `steer`/`inject` fallbacks |
| Tools | `ctx.tools.register(defineTool(...))` | See §7: round/board/tasks/arch-review/events/lessons/recall/roles/supervisor-control/interventions/anomalies |

All shell work goes through `ctx.shell.resolve` + `ctx.shell.execute`; task agents are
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
  "queens": [{ "repo": "/abs/repo", "sessionId": "queen-session-id" }],
  "queenSessionId": "queen-session-id",
  "waiting": null,
  "queenBoundaryViolations": 0,
  "crossRepoBlocked": 0,
  "lastCrossRepoBlocked": null,
  "lastQueenBoundaryViolation": null,
  "lastTickAt": "2026-12-04T00:00:00.000Z",
  "lastDiscoverError": null,
  "pendingAnomalies": 0,
  "repoCount": 1,
  "queenTools": ["hive_arch_review", "run_code"],
  "queenToolsSessionId": "queen-session-id",
  "queenToolsListedAt": "2026-12-05T09:00:00.000Z",
  "queenToolsError": null,
  "claimedButOrphaned": 0,
  "workerSessionIds": ["worker-session-id"],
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
      "queenSessionId": "queen-session-id",
      "unmanaged": false,
      "waiting": null,
      "claimedButOrphaned": 0,
      "orphanRecovered": 0,
      "orphanRecoveryAt": null,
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
          "parentSource": "queen",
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
      "lastSkipReason": null,
      "gate": null
    }
  ]
}
```

- `roles[role].limit` — effective live-agent cap (persisted file > repo config >
  global role config > `defaultRoleConcurrency`), with `roles[role].source` =
  `limits.json` | `config` | `default`.
- `taskRoles` — roles actually present on the board, including roles absent from
  `roles.yaml`/config; they appear in `roles` with their effective limit and source.
- `roles[role].live` — agents running right now; a finished agent frees its slot
  immediately.
- `roles[role].queued` — fetched tasks waiting for a slot; they do not count as live.
- `backlog` — aggregate `{ queued, inFlight, completed }` for the current or last drain.
- `pendingCheckpoints` — progress checkpoints queued while no live queen Session was
  available; the next patrol/queen registration flushes them.
- `queenTools` — one-shot diagnostic list of tool schema names visible to the registered
  queen Agent, with `queenToolsSessionId`, `queenToolsListedAt`, `queenToolsError`.
- `repos` / `repoCount` — the status-visible repository registry. `hiveSupervisor.addRepo(repo)`
  adds one at runtime (absolute path, must be an initialized Hive repository; idempotent;
  rejects a relative or uninitialized path).
- `queens` — repo → queen Session mapping (`[{ repo, sessionId }]`, latest per repo).
  Workers are parented only to the queen of their repo. `queenSessionId`/`waiting`
  are a single-queen compatibility view (global id is `null` with several queens).
- `crossRepoBlocked` / `lastCrossRepoBlocked` — queen hive_* calls rejected because
  `repo` did not resolve to the Session cwd (`女王只能操作自己所在的仓库`).
- Per-repo `queenSessionId`/`unmanaged` — a repo with no matching queen is unmanaged,
  never dispatched to and never notified.
- `waiting` — per repository (and top level) `"no-queen-session"` before the queen
  Session is registered; then `null`. It is a startup-order hint, never an error.
- `claimedButOrphaned` / `orphanRecovered` / `orphanRecoveryAt` — after a supervisor
  restart, the first tick releases announcements for claims owned by this runner
  identity (not by another agent) and not backed by a live worker, then reopens them
  with reason `orphaned by supervisor restart`; the values are the detected and
  reopened counts and the recovery time. The top-level status aggregates the counts.
- `workerSessionIds` — worker Session ids across repositories, also available via
  `hiveSupervisor.isWorkerSession(sessionId)` / `workerSessionIds()`; the panel uses
  this to keep worker conversations out of queen mode.
- `workers` — the agents currently running in this repository, each with
  `cardId`, `role`, `agent`, `sessionId`, `agentName`, `parentSource` (`queen`),
  `startedAt`, `lastOutputAt`,
  `heartbeat` (`ok` | `warn`), `claimDeadline` and `timeoutAt`; the panel uses the
  Session id to open the agent chat.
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

### 3.4 `GET ?op=pending` / `POST ?op=ack`

Pending queen anomalies (the digest queue). `GET ?op=pending[&all=1]` returns
`{ ok: true, op: "pending", count, items: [{ id, kind, severity, repo, cardId, role,
summary, detail, count, at, lastAt, deliveredAt }] }`; `all=1` includes already
delivered entries. `POST ?op=ack { ids: [...] }` marks entries delivered and returns
`{ ok: true, op: "ack", changed }`; a missing/empty `ids` array -> `400`
`hive/missing-ids`, a non-POST -> `405`. Anomaly delivery itself does not use this
route: the supervisor injects the digest into the queen Session and only falls back to
the pending list when no live Session exists.

## 4. Per-repository limits

Precedence for one role in one repository:

1. queen runtime (memory only, 1..cap; dispatch uses min(cap, runtime));
2. persistent human cap in `<repo>/.hive/limits.json` (written by `op=limits`, read at
   startup, hot-reloaded when mtime/size changes);
3. `config.roleConcurrency["<abs repo>"]` (repository override in the plugin config);
4. `config.roleConcurrency[role]` (global role map; default `{ coder: 5, tester: 5 }`);
5. `config.defaultRoleConcurrency` (default `5`, for every role not listed above).

The persisted file contains only the human cap and is safe to commit: `{ "coder": 2,
"tester": 0 }`. Runtime is memory-only and never written. A malformed file is ignored,
previous values stay and `limitsError` is reported in status. Status exposes
`limits.cap`, `limits.runtime`, `limits.effective` and `limits.difference`.

## 5. Concurrency and capacity

- At most 5 **live** agents per role per repository by default.
- Queued tasks do not use a slot; when an agent finishes it immediately takes the next
  queued task of the same role.
- `maxConcurrentRepos` (default 2) limits how many repositories drain at the same time;
  a single repository is always serial.
- DSH's `subagent.maxActiveSubagents` is the hard ceiling below the plugin:
  `startActivation` can reject with `ACTIVATION_LIMIT_REACHED`. The queue requeues the
  claimed task, waits `capacityRetryMs` (default 2000) and retries; nothing is dropped.
- A role limit of `0` leaves the role's ready tasks untouched on the Hive board.

## 6. Supervisor state machine

```text
idle --tick, ready tasks--> running --drain done--> idle (next tick)
idle --tick, no tasks--> backoff (idleBackoffMs)
running --drain exception--> backoff (intervalMs * 2^failures, capped at idleBackoffMs)
running --3 consecutive exceptions--> paused (auto; requires explicit resume)
paused --resume--> idle
```

Task-level failures (no commit, acceptance failure, non-completed subagent) are recorded
in Hive as `fail` and do not count as round exceptions. Environmental errors (no live
parent agent, no subagent provider) are deferrable: they set `lastError` and back off
for `idleBackoffMs` without consuming the failure budget.

## 7. Tools

All tools return a JSON string. `repo` defaults to `config.cwd` and must be a configured
repository unless it is that default.

Task titles contain only the result: `hive_tasks add/edit` and every `split` card reject
repository/stage prefixes and `编号：` prefixes (the id carries the number), e.g.
`实现背景音乐生成`, not `ai/A5：实现背景音乐生成`.

| Tool | Parameters | Output |
| --- | --- | --- |
| `hive_run_round` | `repo`, `ttl`, `agent` | Per-task results, role state and remaining queue |
| `hive_tasks_ready` | `repo`, `role`, `limit` | Ready tasks, best first |
| `hive_board` | `repo` | Presence board |
| `hive_supervisor_status` | - | Same data as `GET ?op=status` (including `pendingAnomalies`) |
| `hive_tasks` | `action` = `list`/`show`/`add`/`edit`/`split`/`supersede`/`reopen`/`retry`/`rm` + task fields | Tasks with a `lastRun` summary (output tail, heartbeat, overlaps); add/edit/split/supersede/reopen/retry return the changed task(s) |
| `hive_arch_review` | `repo`, `card`, `verdict: pass\|reject`, `findings[]`, `summary` | Appends an `arch_review` event; the task must be `done`; a `reject` needs at least one actionable finding |
| `hive_events` | `repo`, `kind`, `task`, `limit` | Event-log tail, newest first |
| `hive_lesson_add` | `repo`, `text`, `scope`, `evidence`, `status` | `hive lesson add` output |
| `hive_recall` | `repo`, `query` | Applicable lessons |
| `hive_roles` | `action` = `list`/`add`/`rm` + `name`, `adapter`, `model`, `prompt`, `description`, `force` | `hive roles` output |
| `hive_supervisor_control` | `action` = `status`/`pause`/`resume`/`limits`/`concurrency`, `repo`, `reason`, `roleLimits` | Supervisor/repository snapshot |
| `hive_anomalies` | `action` = `list`/`ack`/`patrol`, `ids`, `all`, `limit` | Pending digest queue or one patrol result |
| `hive_intervene` | `repo`, `action: reopen|split|reassign|pause|abort|fail|guide|supersede|remove|rebuild|escalate`, `card`, `reason`, `cards[]`, `role`, `sessionId` | The intervention event, created tasks, intervention count and escalation flag |
| `hive_ops` | `repo`, `action: status|pause|resume|limits|run-round|health|diagnose|test|typecheck|build|services`, `args?` | Queen-only operational action result; `diagnose` is restricted to the read-only whitelist, shell actions have a 120 s timeout and 64 KiB cap, and every action/denial appends a `hive_ops` event |

### 7.1 Long-running services

`.hive/services.yaml` is the only service allowlist: each entry declares `name`,
`command`, `port` and an optional 127.0.0.1 `health`. A `service`-role card starts the
declared command detached (`setsid nohup <command> >> .hive/services/<name>.log 2>&1 &`),
writes `.hive/services/<name>.json` with pointer/PID/port, and its acceptance is the local
health check; the card can be done while the service keeps running. The patrol reads the
records, probes the declared ports, and creates or reopens a service card when a service
is down, emitting `service_down`/`service_started` events. Commands or ports outside the
YAML are rejected. `hive_ops action=services` lists declared/running state.
Event/CLI attribution follows the caller: queen `hive_tasks`/`hive_intervene`/
`hive_arch_review` actions set `HIVE_AGENT=queen` and write `actor: "queen"`; worker
completion (`done`/`fail`) sets `HIVE_AGENT=worker:<role>` and writes that actor; host
actions (service card creation/audit, service events, host arch-review fallback) write
`actor: "supervisor"`. Claim identity stays the configured runner identity so restart
claim recovery remains consistent; the CLI `HIVE_AGENT` is the same actor for each
individual action.
The queen's tools never claim or finish a task: `hive-tasks claim`/`done` stay with the
supervisor. `hive tasks rm` is forwarded without `--force`, so a claimed task is refused
by the CLI instead of being deleted under a live agent. `hive_run_round` refuses to run
before a queen Session is registered (it throws `waiting: no-queen-session`).

Tool-triggered rounds use the calling Session's sandbox policy; resident rounds use the
deployment policy with the repository pinned as the workspace root.

## 8. Round preconditions and agent protocol

Every task agent is parented to the **queen conversation**: the Session where the
panel was initialised and the queen took over. The panel registers that Session id
with the supervisor (`POST /api/hive-runner?op=queen { sessionId }` or
`hiveSupervisor.setQueenSession()`); the same activation calls
`hiveSupervisor.addRepo(cwd)` for the initialized repository (absolute, validated,
idempotent) so it appears in `status.repos` and is supervised without a restart. The
registration lives in plugin memory and the
next panel access re-registers it after a restart. Before registration the supervisor
does not dispatch: the round is skipped and status reports
`waiting: "no-queen-session"` (a startup-order hint, not an error). While the
registered Session is live, every activation uses exactly its Agent. There is no
fallback to another Session or to the first live Agent; once registered, dispatch
does not depend on any other user session being live.

On the first tick for each registered repository the supervisor also recovers this
runner's own orphaned claims: claimed tasks whose owner is `config.agent` and whose
id is not in the current live workers are treated as left by the previous process.
Their scope announcements are released, the tasks are reopened with reason
`orphaned by supervisor restart` (attempt+1), and the same tick continues to normal
dispatch. Claims owned by other agents are never touched. Status exposes
`claimedButOrphaned` / `orphanRecovered` / `orphanRecoveryAt` per repository (and the
aggregate count).

Before every drain the supervisor requires a Hive-initialised repository whose
`<repo>/.git/hooks/pre-commit` runs merge-on-commit (it mentions merge-on-commit or moc).
A missing hook is a deferrable environment error: the repository backs off,
`environmentError` is reported, and no task is failed and no auto-pause counts.

Per task:

1. `hive guard <scope...> --task <id> --ttl <ttl> --json` announces the task's scope
   before the agent starts, using the claim agent and a per-task `HIVE_INSTANCE` (the
   task id) so concurrent agents of one runner are distinct announcers. hive-consensus
   1.5.0 announcements never block: `hive guard` always exits 0 and publishes the
   announced paths on the board. The runner parses the JSON document's advisory
   `overlaps` array, logs the agent names and keeps the entries on the run record. A
   non-zero exit (an unexpected CLI problem) and malformed or empty JSON are tolerated:
   they are logged or ignored and never fail the task.
2. `hive recall` runs once for every scope entry and once for the repository root (query
   `.`); the deduplicated lessons are injected at the top of the agent prompt (after
   the title/role, before the goal) under `## Recalled experience (hive recall)`. A read
   error is logged and recorded on the run record's `lessons.error`, and never blocks
   the task. Writing lessons (`hive lesson add`) and reading them at the start are a
   pair: a lesson nobody reads does not compound.
3. The agent prompt hard-codes the consensus rules (announce every scope entry
   including `resource:` keys with `--task <task id>` and the runner's claim identity,
   so the agent's announcement belongs to this task and can never be mistaken for
   another writer's; treat overlaps as information only, keep working and do not shrink
   the scope; clear your own announcements before finishing; never delete another
   agent's announcements) and the commit rules (plain `git commit` only, never
   `--no-verify`/history rewrites, resolve hook conflicts in place keeping both sides).
4. Every Hive/git shell command carries `HIVE_AGENT=<claim identity>` in its
   environment; every per-task Hive command (`claim`, `guard`, `done`, `fail`,
   `release`, `renew`) also carries `HIVE_INSTANCE=<task id>`. Subagent
   activations inject both variables into the
   in-process agent environment for their lifetime (DSH's model-facing bash tool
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
   used and the read error when one occurred), and `output` (the agent's final
   result message only: the text blocks of its last assistant message, with
   reasoning/thinking, tool calls and the narration around them stripped; a provider
   that returned no typed text block falls back to the last non-empty text, and a run
   with no text at all falls back to the task verdict; capped to the smaller of the
   last 200 lines and the last 32 KiB of UTF-8). A started subagent activation
   also adds `sessionId` (the child Session id returned by `startActivation`) and
   `agentName` (its model-facing child name); both keys are omitted when no activation
   was accepted (for example an activation that threw, or a deferrable environment
   error), so consumers can distinguish "no agent chat" from an empty value. The
   running record is rewritten as soon as the activation is accepted, so a task that is
   still in progress already exposes its agent Session and name. The file is
   overwritten per attempt, so only the most recent run is kept; read failures and
   write failures are ignored by the round and never change the task verdict. While the
   agent runs, the record also carries `heartbeat` (`ok`/`warn`) and
   `lastOutputAt`, advanced when the repository HEAD moves.
7. Every task has a hard wall-clock limit `cardTimeoutMs` (default 30 min). At the
   deadline the agent signal is aborted, the task is recorded failed with a timeout
   reason, and the scope announcements are released. The claim TTL never aborts a
   running task. A running agent whose HEAD has not moved for `heartbeatWarnMs`
   (default 5 min) is marked `heartbeat: "warn"` in status and the run record;
   heartbeat polling uses `heartbeatIntervalMs` (default 30 s).

The supervisor reads the Hive mode every round: freeze is a full stop for
dispatched task work (including cards tagged `fix`), matching pause semantics; ready
tasks stay on the board and are reported through `mode`, `frozenSkipped` and
`lastSkipReason`.

## 8.6 The queen coordination pipeline

Two sources feed one digest:

- **Event-driven** — `lib/round.js` emits `card-failed`, `card-timeout`,
  `heartbeat-warn`, `worker-aborted`; `lib/supervisor.js` emits `round-failed`,
  `auto-paused`, `environment-error`. The plugin pushes them into an in-memory
  AnomalyFeed (`lib/anomalies.js`): entries coalesce per `(kind, repo, cardId)`
  inside a ten-minute window and are bounded by `anomalyMax`.
- **Patrol** — `lib/patrol.js` re-reads `supervisor.status()` every `patrolIntervalMs`
  (default 5 seconds; same-repo board reads reuse a 2-second cache) and pushes `auto-paused`, `environment-error`, `heartbeat-warn`
  (agent heartbeat `warn`) and `card-timeout` (agent past `timeoutAt`), so a missed
  event is recovered even though only one digest is delivered.

Delivery: task events schedule a debounced flush (`anomalyDebounceMs`, default 3 s); a
flush renders `renderDigest(pending)` and calls the notifier
(`lib/notify.js`), which resolves the live Agent for the registered queen Session and
injects one user-role message:

```js
{ id: <uuid>, role: 'user', content: [{ type: 'text', text: digest }],
  source: { kind: 'hive-runner' } }
```

`agent.followup(message)` is the primary path (ordinary next turn, wakes the driver);
`agent.steer` and `agent.inject` are fallbacks for a future Agent surface. The session
log only requires a non-empty string source kind and consumers fall through unknown
producers, so a plugin-produced user message is valid without a DSH change. When no live
Agent exists the digest is *not* marked delivered: it stays pending, is listed by
`hive_anomalies`/`GET ?op=pending`, counted by `pendingAnomalies` in status, and is
flushed by the next `setQueenSession` registration or patrol tick. A healthy swarm
delivers nothing.

### 8.6.1 Progress checkpoints

The 5-second patrol also sends a progress digest to the queen (not just anomalies):
(1) the queue is drained — no pending/claimed tasks, including failed ones — and the
first checkpoint after a restart needs only 5 seconds of drained state; later ones use
`checkpointDrainMs` (default 10 min); (2) all tasks are done or the gate phase advanced
/ `releaseReady` became true — delivered immediately via the settled/gate hooks, not on
the next tick; (3) no ready task exists while unfinished tasks remain, continuously for
`checkpointIdleMs` (default 10 min). The first checkpoint after startup is labelled
`supervisor 刚启动`. Board reads reuse a 2-second same-repo cache and back off 15 seconds
after a shell failure. The digest carries done/failed/pending/claimed/total counts, recent completed
task titles, gate phase/releaseReady, a bounded last-10-minute event summary, the
trigger, and the instruction: `评估目标是否达成：未达成请继续拆解下一批任务并说明依据；
达成请汇总结果并请人类确认发布。`. The same state is sent once (state signature =
counts + gate + recent completed ids); a change re-arms it. With no live queen
Session it stays pending (`status.pendingCheckpoints`) and is flushed by the next
patrol or queen registration.

A host-side fallback writes the same durable event without the agent tool:
`hiveSupervisor.recordArchReview(repo, { card, verdict, findings, summary })`; the
read-only `hive_events` tool verifies the appended event.

All queen actions are repository-scoped mechanically. Every `hive_*` tool with a
`repo` parameter is wrapped: for a registered queen the repo must resolve to the
Session cwd (omitted means cwd), otherwise the tool fails before its body with
`女王只能操作自己所在的仓库` and `crossRepoBlocked` increments. Anomaly/checkpoint
delivery is grouped per repo and only goes to that repo's queen; no match stays
pending. Repositories without a queen are unmanaged and never dispatch. Event writers
validate the absolute repo path and reject symlink escapes.
### 8.6.2 Queen tool boundary

DSH's `ctx.tools.guard` lets a plugin veto a tool call after pre-execute policy and
before the body. The runner registers one global guard. A Session is recognized as
queen when its id equals `queenSessionId` **or** it is an ordinary non-worker Session
whose cwd contains `.hive/roles/queen.md`; an explicit latest `/queen off` command event
suppresses the veto for that Session (`/queen on` re-enables it). Two tool classes are
vetoed: delegation (`subagent`, `subagent_fork`, `subagent_claude_code`) and mutation
(an explicit `QUEEN_MUTATING_TOOLS` name list: write/edit/apply_patch/str_replace_editor,
bash/pwsh, notebook/office/terminal/ralph/create_worktree and common aliases).
Read-only tools (read/grep/glob/web_*/hive_*/list_agents/...) stay allowed. `run_code`
is allowed because PTC is the queen's transport; its nested write/edit/bash calls carry
the same Agent and go through the shared pipeline's guard, so they are still vetoed.
The call fails with `女王可以用 hive_* 与只读工具，实现请交给 worker（检测到 <tool>
调用，已拦截）`; the body never runs. The attempt is appended to `<repo>/.hive/events.jsonl` with
`kind: "queen_boundary_violation"` (`ts`, `actor`, `tool`, `message`, `sessionId`),
pushed as a `queen-boundary-violation` anomaly so the digest reaches the queen, and
counted in status (`queenBoundaryViolations`, `lastQueenBoundaryViolation`). A cwd-
recognized queen is also registered through `setQueenSession()` (idempotent) so the
panel can display it. Worker Sessions are exempt from the whole boundary: the guard
first asks `hiveSupervisor.isWorkerSession(sessionId)` (activeRuns, including the
reserved child id before activation) and falls back to header lineage
(`origin: "subagent"`, positive `delegationDepth`, or `parentSession === queenSessionId`),
returning before any queen classification so write/edit/bash work normally. The guard
sees model-requested tool executions only; supervisor dispatch through
`ctx.subagents.startActivation` and a worker's own subagent calls do not pass through
it, so the swarm and worker delegation keep working.

## 8.7 Gates and release readiness

Gate ordering is tag-based, never a new task state. `gate:group` tasks dispatch only when
every non-gate base task is `done`; `gate:overall` tasks only when every `gate:group` task
is `done`. A `failed` (or still `claimed`) task is not green and keeps the next gate
closed. `lib/gates.js` computes `gatePhase(tasks)` -> `{ phase, base, group, overall,
releaseReady, reason }` with `phase in base|group|overall|released|no-overall|unknown`
(`ungated` only exists for in-process configurations without a full-board reader; the
plugin always wires one, and status `gate` is `null` until the first computation).
`releaseReady` requires at least one `gate:overall` task and every gate green;
`no-overall` means the repository does not declare a release gate and cannot be released.
The supervisor stores the latest phase on the repository entry (status `gate`) and filters
both the resident round and `hive_run_round` through it. Draft tasks (`draft: true`, a
hive-tasks 1.8 flag, not a state) are excluded from the phase: a parked idea never blocks
a gate. When the full board cannot be read
(`unknown`) only non-gate tasks dispatch; gate tasks wait.

## 8.8 Queen interventions

`hive_intervene` performs one action and appends a durable `queen_intervention` event
`{ kind, task, action, reason, newCards?, removed?, sessionId? }` to
`.hive/events.jsonl`: `reopen` (guidance in the task's `reason`, which the next agent
prompt renders as
`## Queen guidance for this attempt`), `split`, `reassign`, `remove` (records
`{ title, state, scope }` of the deleted task in the event — a deletion must never be
silent), `rebuild` (remove + recreate with the old id referenced; at most twice per task),
`pause` (supervisor pause), `fail` (only confirms a task already `failed`; the queen never
transitions task states), `guide` (delivers a user-role message to a live agent Session
via the Agent inbox; optional path) and `escalate`. Every action requires a reason. After
more than three interventions on one task the runner appends a `queen_escalation` event and
raises the error-severity `queen-escalation` anomaly (red flag for the human).

The patrol also audits done tasks for a missing `arch_review` event: past
`archReviewGraceMs` (default 10 minutes) the task becomes an `arch-review-missing`
anomaly (warning + pending digest entry).

## 8.9 Goal evolution and task lifecycle

The queen treats the human conversation as the primary input and the task tree as a living
structure. Autonomy: inside a confirmed goal she decides and acts on her own — splitting,
editing task details, splitting/removing cards, ordering, pausing/resuming, retrying, arch
reject, superseding — and reports what changed and why afterwards. Only four cases go to the
human: the goal itself changed or is too ambiguous to judge scope; conflicting requirements
with no self-consistent trade-off; irreversible/high-cost actions (release, repo-level data
deletion, external publication); the same task handled three times without progress.

Mechanical support (hive-tasks 1.9+):

- `hive-tasks edit <id>` partial update of title/role/priority/acceptance/scope/after/tags/
  superseded on a pending/failed task (claimed/done -> reopen first). The CLI exposes scope as
  incremental `--scope-add`/`--scope-remove` and dependencies as `--after-set ID,ID`; the
  runner tool accepts replace-style `scope`/`after` lists and translates them. Goal and draft
  cannot be edited; acceptance cannot become empty. Appends `task_edit` with an object of
  changed fields.
- `hive-tasks split <id> --into '<json array>' [--reason R] [--json]` transactional: at least
  two entries `{ title, role?, scope?, acceptance?, after? }` (acceptance falls back to the
  parent's; priority/tags/role/scope inherit), validates everything, creates them and marks the
  original superseded without changing its state (`replacedBy` = first child). Appends
  `task_split { task, cards, kept, replacedBy? }`.
- `hive-tasks supersede <id> --reason R [--replaced-by ID]` sets `superseded: true` +
  `supersededReason` without changing the four-state state; allowed on claimed/running tasks
  (finish it, never dispatch again). Appends `task_supersede`. Draft and superseded are
  independent flags; neither is a state, neither is ever ready/claimable, and neither gates the
  pipeline.
- The runner's `hive_tasks` tool forwards edit/split/supersede; `hive_intervene` adds
  `abort` (stop one live worker now; the card is recorded failed with the reason),
  `supersede` and keeps `pause` for repository-level throttling. Impact analysis is the
  queen's rule: running -> pause/abort/supersede; claimed-waiting -> edit/supersede;
  done-but-overturned -> reopen or a correction card linked with `after`; vanished
  dependency -> edit the dependents' `after`.

## 9. Security invariants

- Commands are built from fixed templates; ids, roles, agents, TTLs and shas are
  regex-validated, free text is POSIX-quoted before entering `bash -c`.
- Task `acceptance` is repository-controlled shell under the same policy: treat the
  repository as trusted input.
- The route is same-origin and authenticated by DSH; no port is opened.
- Auto-paused repositories require an explicit resume.

## 10. Compatibility

Host APIs used: `tools.register`, `shell.resolve/execute`, `subagents.startActivation`,
`connection.fetch.register`, `provide`, `effect`, `inject(['connection'])`,
`agents.get/list` (queen parent + notifier), `sandboxPolicy.resolve`. A DSH upgrade can
change these: re-run `npm test` and `npm run check` against the installed DSH before
releasing.
