# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Version 0.6.0 is the first public snapshot; 0.1.0-0.5.0 were local development
iterations of the plugin before this repository was published.

## [2.0.4] - 2026-12-07

### Documentation

- Documented node mode (lease-derived peers, per-node token cost instead of a shared
  budget) and the Merge-Conflict follow-up flow end to end.
- Removed meta narration from the runner docs; no code or behavior change in this
  release.
### Published

- npm: `dsh-hive-runner@2.0.4` on 2026-12-07.

## [2.0.3] - 2026-12-07

### Added

- **Distributed node mode.** With `.hive/sync.json`, a worker runs `hive sync once`
  before each dispatch tick; a failed sync blocks new claims for that round (live
  workers continue) and is surfaced in status/anomaly/events. Without sync.json the
  runner keeps local single-node behavior.
- Node liveness is lease-derived: peers come from claimed leases (owner, tasks,
  lastActivity, online); no heartbeat blob, and expired leases remain authoritative
  for hub claim recovery.
- **Merge-conflict follow-up tasks.** A `Merge-Conflict:` commit trailer creates a
  durable `merge_conflict_created` event and one coder follow-up task
  (`解决合并冲突：<first path>`) with the `Conflicted-Paths` scope and an
  anti-conflict-marker + build acceptance; duplicates are deduped and follow-up
  failures never block the original done record.
- Status exposes `node { name, role, remote, online, lastSyncAt, lastSyncError, peers }`;
  the default worker timeout is 30 minutes (configurable).

### Tests

- 364 tests pass, including node sync/lease peers and merge-conflict follow-ups.
### Published

- npm: `dsh-hive-runner@2.0.3` on 2026-12-07.

## [2.0.0] - 2026-12-07

### Added

- **Distributed node mode.** A repository with `.hive/sync.json` runs `hive sync once`
  before each dispatch tick; a failed sync blocks new claims for that round (live
  workers continue) and is surfaced in status/anomaly/events. Without sync.json the
  runner keeps local single-node behaviour.
- Node liveness is lease-derived: peers are computed from claimed leases (owner,
  tasks, lastActivity, online); no heartbeat blob is written and expired leases are
  offline but remain the authoritative signal for hub claim recovery.
- **Merge-conflict follow-up tasks.** A worker commit carrying a `Merge-Conflict:`
  trailer creates a durable `merge_conflict_created` event and one coder follow-up
  task (`解决合并冲突：<first path>`) with the `Conflicted-Paths` scope and an
  anti-conflict-marker + package-build acceptance; duplicates are deduped and follow-up
  failures never block the original done record.
- Status exposes `node { name, role, remote, online, lastSyncAt, lastSyncError, peers }`.
- Default worker timeout raised to 30 minutes, configurable per repository.

### Tests

- Node sync per tick, failed sync blocks dispatch, lease-derived peers (online/expired/
  none), Merge-Conflict trailer task/event/dedup, timeout defaults; 364 tests pass.
### Published

- npm: `dsh-hive-runner@2.0.0` on 2026-12-07.

## [1.0.43] - 2026-12-07

### Fixed

- Corrected distributed-node liveness: no `nodes/<name>` heartbeat blob is
  written. A node is online while it has an unexpired claim; peers are derived
  from claimed leases (`owner`, tasks, lastActivity = lease time, online).
  Unexpired leases are online, expired leases are offline and remain the
  authoritative signal for hub claim recovery; no leases -> empty peers.
- Worker per-tick `hive sync once` and failure-blocks-dispatch behaviour is
  retained; no sync.json remains local single-node (node=null).

### Tests

- no lease -> no peers, expired -> offline, valid -> online, worker sync every
  tick, sync failure no dispatch; 364 tests pass.

## [1.0.42] - 2026-12-07

### Added

- Distributed node mode from `<repo>/.hive/sync.json`: a worker runs the configured
  `hive sync once` before each dispatch tick and writes a local node heartbeat; a
  hub writes its own heartbeat without worker sync.
- A failed sync blocks new claims for that round (existing workers continue) and
  is recorded in status/anomaly/events, while the heartbeat remains writable.
- Status exposes `node { name, role, remote, online, lastSyncAt, lastSyncError,
  peers }`; without sync.json the repository keeps local single-node behaviour.
- 363 tests pass.

## [1.0.41] - 2026-12-07

### Added

- After a worker commit, the runner reads HEAD's commit message. A
  `Merge-Conflict:` trailer creates a durable `merge_conflict_created` event and
  one coder follow-up task titled `解决合并冲突：<first path>` with the
  `Conflicted-Paths` scope, an anti-conflict-marker + package-build acceptance,
  and the original task/conflict id in its goal.
- Duplicate conflict follow-ups are skipped (and the event is marked deduped),
  with an in-process guard for concurrent workers. Follow-up failures never
  block or fail the original task's done record.

### Tests

- trailer creates task + event, no trailer creates nothing, duplicate skipped,
  event fields include task/paths/commit/follow-up id; 359 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.41` on 2026-12-07.

## [1.0.40] - 2026-12-06

### Changed

- Concurrency is split into a persistent human/config **cap** and a memory-only
  queen **runtime** (1..cap). Dispatch uses `min(cap, runtime)`; runtime defaults
  to cap on startup/cap change and resets to cap after a restart.
- The queen sets runtime with `hive_supervisor_control action=concurrency`;
  over-cap values are rejected and recorded as `concurrency_changed` (ok=false).
  A queen cap change remains rejected; panel/human writes persist the cap.
- Status exposes `limits.cap`, `limits.runtime`, `limits.effective`, the cap/runtime
  difference and `runtimeSince`.
- Patrol nudges the queen after 10 minutes of runtime below cap with pending work;
  it only suggests restoration and never changes runtime.

### Tests

- runtime within cap up/down, over-cap rejection event, restart/cap default, cap
  change reset/clamp, dispatch honoring effective, patrol hint; 356 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.40` on 2026-12-06.

## [1.0.39] - 2026-12-06

### Changed

- Checkpoint evaluation copy now asks the queen for a product-level review in
  addition to goal completion: real usability of completed work, functional
  conflicts/over-design, architecture consistency, and missing necessary tasks.
  It must propose the next executable improvement batch even when no ready task
  exists. Mechanism and delivery thresholds are unchanged.

### Tests

- checkpoint instruction carries the product-review and no-ready-batch wording;
  352 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.39` on 2026-12-06.

## [1.0.38] - 2026-12-06

### Fixed

- Concurrency limits are mechanically human-only: a queen Session calling
  `hive_supervisor_control action=limits` or `hive_ops action=limits` is rejected
  with `并发上限只能由人类设置` and a durable `limits_denied` event. Panel/host
  (`actor=panel`) callers remain allowed.

### Tests

- queen limits denied + audit event, panel limits allowed; 351 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.38` on 2026-12-06.

## [1.0.37] - 2026-12-06

### Changed

- A retried task (`attempt > 1` or a reopen/retry reason) now receives the
  previous run context in its worker prompt: last status, end/failure reason,
  truncated output tail, short commit (run record or current HEAD), and explicit
  instructions to inspect the repository, keep completed work, continue from the
  first unfinished part, and never reset scope/acceptance.

### Tests

- retry prompt contains previous status/reason/output/commit plus continuation
  instructions; first dispatch contains no previous-attempt section; 349 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.37` on 2026-12-06.

## [1.0.36] - 2026-12-06

### Changed

- Worker timeout default is now 30 minutes (`1800000ms`, `DEFAULT_CARD_TIMEOUT_MS`);
  explicit `cardTimeoutMs` configuration still overrides it.
- Timeout failure/log text now says `task timeout after …ms` instead of
  `card timeout after …ms` (the `card-timeout` anomaly identifier is retained).

### Tests

- default 1800000ms, explicit override, task-based timeout message; 347 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.36` on 2026-12-06.

## [1.0.35] - 2026-12-06

### Fixed

- Claim reconciliation no longer steals a valid, non-expired lease just because
  the local `activeRuns` view is empty: another runner process or an in-flight
  worker may still own it. Expired leases and terminal run records are reconciled.
- Queue and top-up launch reservations are included in the active-id set, closing
  the claim→active-registration race.
- A `hive-tasks done` lost-claim conflict is now an explicit, deferrable
  `hive/done-claim-conflict` with run-record evidence; it does not consume the
  auto-pause failure budget.
- Auto-paused status exposes `resumeAvailable`/`autoPaused` so the panel can show
  Resume instead of Pause.

### Tests

- valid lease not stolen without activeRuns, active queue/launch reservation,
  done-claim conflict evidence, no auto-pause on conflict, auto-pause resume
  status; 346 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.35` on 2026-12-06.

## [1.0.34] - 2026-12-06

### Fixed

- `hive_events` now has an incremental `afterKey` cursor: byte-offset reads plus
  prefix/anchor hashes, no whole-file JSON parse on append, and a `reset=true`
  rebase when the log is pruned or rewritten. `after` is exposed on the tool.
- Ready dispatch is bounded to a 200-task page (`listReady` passes `limit` to
  `hive-tasks ready`) instead of materializing every ready task each tick; the
  ready tool also defaults to a bounded page.
- Task list pagination uses a stable `[stateChangedAt,id]` cursor instead of a
  numeric offset, so inserts/deletes between pages do not shift rows.

### Tests

- event append cursor/no-reparse/prune reset/limit continuation, ready page limit,
  stable pagination under insert/delete; 342 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.34` on 2026-12-06.

## [1.0.33] - 2026-12-06

### Fixed

- The complete "not dispatched" fix: a periodic tick while a drain is in flight now
  top-ups free slots from the current ready list, capacity-rejected cards are retried
  on the next tick instead of being dropped, and `status` exposes `readyCount` plus
  the queued-items detail so a stalled dispatch is visible.
- Model-facing copy says task instead of card, matching the task vocabulary.

### Tests

- 337 tests pass.
### Published

- npm: `dsh-hive-runner@1.0.33` on 2026-12-06.

## [1.0.32] - 2026-12-06

### Fixed

- Claim reconciliation runs on every supervisor tick, independent of pause and
  unrelated to run-record heartbeat. Dead workers whose run record has a commit are
  acceptance-checked and recorded `done`; failures/uncommitted work are reopened.
- Expired claims are released regardless of owner; non-runner owners (lead/queen
  and any foreign identity) are released and audited with
  `lead_claim_released`/`foreign_claim_released` events, never dispatched.
- Pause only freezes reconciliation while paused; resume resets and immediately
  re-reconciles. Paused claims remain for continuation.
- Freeze is a full stop: both the full tick and top-up dispatch no cards, including
  `fix`-tagged tasks (no fix exception).
- Checkpoint delivery state is persisted in `<repo>/.hive/checkpoint-state.json`;
  a restart does not re-send the same checkpoint signature.
- Every tick top-ups an in-flight drain from the current ready list, so newly-ready
  tasks are dispatched without waiting for a wake; capacity rejections are retried
  on the next tick. Status exposes `readyCount` and the queued task details.
- Model-facing tool descriptions, parameter descriptions and error messages use
  task/tasks wording instead of card/cards (identifier names such as cardId and
  card-failed are retained).

### Tests

- per-tick dead-worker recovery, committed acceptance/done, foreign/expired claim
  release, paused resume reconciliation, freeze/top-up stop, checkpoint restart
  dedupe, heartbeat-not-liveness, in-flight top-up, capacity retry and model-copy
  wording; 337 tests pass.

## [1.0.31] - 2026-12-06

### Fixed

- Pause state is persisted to `<repo>/.hive/paused.json` `{ reason, at, by, kind }`
  by both manual and auto pauses and loaded on startup; a restarted repository
  stays paused (never dispatches, never delivers checkpoints/anomalies) until an
  explicit resume clears the marker.
- Status exposes `pausedAt`/`pausedActor` alongside pausedBy/pausedReason.

### Tests

- marker write, restart still paused with no dispatch, resume clears marker;
  321 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.31` on 2026-12-06.

## [1.0.30] - 2026-12-06

### Removed

- Reverted all per-run token/turn telemetry added in 1.0.28/1.0.29: run records
  no longer contain promptChars/promptBytes/turns/usage/source; active worker and
  supervisor status no longer expose those fields, and the efficiency suggestions
  and their tests are gone. Run records are back to the pre-telemetry shape.
- No turn limits, output caps or turn-based failure behavior are present.

### Tests

- 320 tests pass after removing the telemetry tests.

### Published

- npm: `dsh-hive-runner@1.0.30` on 2026-12-06.

## [1.0.29] - 2026-12-06

### Changed

- Efficiency guidance in the worker prompt is advisory only: prefer targeted reads,
  do not re-read unchanged files, keep command output focused. No turn limit, no
  file-read/output byte cap and no turn-based failure are enforced.
- Per-run telemetry keeps `turns`, provider token usage and a
  `promptTokensPerTurn` context-growth proxy; high reported turns remain
  successful telemetry and only real acceptance decides failure.

### Tests

- non-blocking guidance and a 120-turn/4M-token run still finishing done; 323 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.28` on 2026-12-06.

## [1.0.27] - 2026-12-06

### Fixed

- Every limits write appends a `limits_changed` event with `actor`, `caller`,
  `source`, `before`, `after`, `requested` and caller args. HTTP marks the panel
  caller; `hive_ops`/`hive_supervisor_control` mark the queen/tool caller.
- `setRoleLimits` accepts only explicitly named roles: empty maps are rejected
  instead of filling defaults, partial updates merge and untouched roles keep
  their persisted values. Status exposes `lastLimitsChange` (actor/caller/source).

### Tests

- limits_changed attribution/args, requested-only roles, status last writer, empty
  map rejection, partial merge and atomic write; 316 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.29` on 2026-12-06.

## [1.0.28] - 2026-12-06

### Added

- Token governance on worker runs: last-run records and active worker status carry
  prompt chars/bytes, turns and provider token usage (prompt/completion/cached),
  falling back to prompt size + turn count when the provider reports no usage.
- Worker prompts are bounded: at most 5 lessons / 2 KiB, task description truncated
  to 4 KiB, and the repeated consensus/commit contract compressed to a role summary.
- Supervision digests and checkpoints are delivered as <=100-character triggers
  pointing at `hive_anomalies`/`hive_supervisor_status`; detail stays behind the
  tools. Status exposes `lastDigest` chars/items and per-run prompt/usage fields.

### Fixed

- A failed acceptance is verified once and the card fails immediately; no extra
  worker turn.

### Tests

- prompt budgets/lesson caps, provider usage and fallback, one-shot acceptance,
  short digest/checkpoint triggers; 322 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.26` on 2026-12-06.

## [1.0.25] - 2026-12-06

### Fixed

- Rolls up the unpublished 1.0.23 and 1.0.24 fixes: pause aborts workers but keeps
  claimed cards and their announcements (freezing orphan reclamation), resume
  continues claimed cards from the interruption point without re-claiming, a worker
  whose card disappears (deleted/superseded) is aborted immediately, `/queen off`
  unregisters the queen idempotently, and event actors/bin resolution are hardened.

### Tests

- 304 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.25` on 2026-12-06.

### Published

- npm: `dsh-hive-runner@1.0.27` on 2026-12-06.

## [1.0.26] - 2026-12-06

### Fixed

- Supervision digest de-duplication: the stable anomaly-id-set hash is persisted
  with `deliveredAt`; an unchanged set is acknowledged silently (never re-sent),
  so restarting the plugin cannot replay old digests. A changed set is rate-limited
  to one digest per repo per 10 minutes and new items wait for the next window.
- `arch-review-missing` folds into one digest line with count and at most three
  example cards; the digest stays bounded by the 50-entry pending cap.
- Delivery remains ack-immediate (`deliveredAt` written after a successful send).

### Tests

- same-set no repeat and silent ack, changed-set rate limit + later flush, restart
  persistence, arch-review folding with 3 examples, and 50-entry backlog cap;
  309 tests pass.

## [1.0.24] - 2026-12-06

### Fixed

- Pause keeps the claim: aborting a worker interrupts the Session but leaves the
  card claimed and its announcements in place. Resume re-launches claimed cards
  with `claimed:true`/`resumed:true` (no re-claim) and a 'continue from the
  interruption point' prompt. Orphan recovery is frozen while paused.
- Every tick reconciles live workers against the board: a worker whose card was
  deleted or superseded is aborted immediately with a `worker-aborted` event
  (reason task missing/superseded). `hive_intervene remove`/`supersede` and
  `hive_tasks rm`/`supersede` abort and wait for a live worker first.
- `/queen off` host capability: `clearQueenSession(repo, sessionId)`/`queenOff(repo)`
  idempotently unregisters the queen, marks the repository unmanaged and stops
  delivering checkpoints/anomalies to that Session; re-registration works. Exposed
  as HTTP `op=queen-off` and `hive_supervisor_control action=queen-off`.

### Tests

- pause keeps claimed / no orphan recovery / resume continues without re-claim,
  worker reconciliation for deleted and superseded cards, queen-off/status/re-register
  HTTP, and existing suite; 304 tests pass.

## [1.0.23] - 2026-12-06

### Fixed

- Pause is now a real stop: `supervisor.pause()` aborts every live worker in the
  repository via `runner.pauseWorkers()`, records `worker_aborted`, releases the
  claim and leaves the card `pending`; `resume()` does not auto-run it. Panel
  `action=pause`/`repoPath` (and freeze aliases) reach the supervisor route.
- No checkpoint or anomaly digest is delivered for a manually paused repository;
  entries stay pending until resume. Auto-paused anomalies still flow.
- Worker event attribution is decoupled from the claim owner: worker CLI calls carry
  `HIVE_EVENT_ACTOR=worker:<role>` while `HIVE_AGENT`/claim owner stays the runner
  identity (claim, guard, commit_announce and release events show the role).
- Hive binaries are probed once at startup, cached and exposed in status `bins` with
  their source (`config`/`env`/`probe`/`fallback`); only a genuinely missing binary
  reaches the npx fallback.

### Tests

- panel pause route, pause abort/pending card, paused delivery suppression,
  worker claim/guard/release event actors with runner owner, host env restore,
  binary probing/status, and existing suite; 299 tests pass.

## [1.0.22] - 2026-12-05

### Fixed

- A running worker batch no longer hides later cards of other roles. `wake(repo)`
  while a drain is in flight now performs a per-role **top-up** against the current
  ready list: newly-ready `coder` (or any role) cards are dispatched into that role's
  free slots immediately instead of waiting for the entire worker batch to finish.
  Top-up skips active/queued ids, respects `limits.json`/config/default per-role caps,
  records the new role in `taskRoles`, and retries capacity rejections on the next
  wake. Status live counts now read the active worker registry, so top-up workers are
  visible while the original drain is still running.

### Tests

- worker=5 running + coder=6 ready during the same in-flight batch: all six coder
  cards start in parallel and status reports `roles.coder.live = 6`; 289 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.22` on 2026-12-05.

## [1.0.21] - 2026-12-05

### Fixed

- Concurrency limits are discoverable for roles that only appear on the board: each
  repo status now exposes `taskRoles` and every `roles[role]` carries `source` =
  `limits.json` | `config` | `default`. An undefined role such as `worker` can set its
  cap in `.hive/limits.json` (e.g. `{"worker": 20}`) and the panel can see both the
  effective limit and its source; without a file entry it falls back to
  `defaultRoleConcurrency` with `source: "default"`.
- Creating a card (`hive_tasks add`, and intervention-created cards) calls
  `hiveSupervisor.wake(repo)`, so an idle repository with 120 s backoff is re-checked
  immediately instead of waiting for the next idle window; `wakeRequested` is honored
  when a drain finishes.

### Tests

- limits file role source, board-only task role in status, `worker=20` live up to 20,
  default fallback/source, and wake-on-new-card dispatch; 288 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.21` on 2026-12-05.

## [1.0.20] - 2026-12-05

### Fixed

- Event attribution follows the caller: `hive_tasks`/`hive_intervene`/
  `hive_arch_review`/`hive_roles`/`hive_lesson_add` calls from a queen Session pass
  `HIVE_AGENT=queen` to the CLI and write `actor: "queen"` instead of the generic
  `dsh`; worker completion (`done`/`fail`) writes `worker:<role>`; host actions
  (service card creation/audit, service events, host arch-review fallback) write
  `actor: "supervisor"`. Claim identity stays the configured runner identity so
  restart claim recovery and guard announcements remain consistent; the CLI
  `HIVE_AGENT` is the same actor for each individual action.
- Worker completion events no longer inherit the generic configured agent name.

### Tests

- CLI `HIVE_AGENT` attribution for queen/worker/supervisor, round completion
  attribution `worker:coder`, supervisor-created service card and service event
  `actor: supervisor`; 281 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.20` on 2026-12-05.

## [1.0.19] - 2026-12-05

### Fixed

- Task titles are mechanically validated before any card is created: `hive_tasks`
  `add`/`edit`, every `split` replacement card (and `hive_intervene` cards through the
  same command layer) reject titles starting with a repository/stage prefix plus id or
  a bare numeric id plus colon, with the exact rule text `标题只写结果本身：不要仓库/阶段
  前缀与编号（编号由 id 承载），例如用『实现背景音乐生成』而不是『ai/A5：实现背景音乐生成』`.
- The `hive_tasks` tool description and `title` parameter now carry the rule so the
  model rewrites the title immediately instead of retrying the same shape.

### Tests

- Prefix/id rejection, normal result-only titles, split child validation, and the tool
  description rule; 277 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.19` on 2026-12-05.

## [1.0.18] - 2026-12-05

### Fixed

- Long-running guidance now points at agent work: `长驻服务用 service 任务声明
  （.hive/services.yaml），由 worker 用 setsid/nohup 启动并由 supervisor 守护`.
- Service-role worker prompts now carry the full start contract: the declared
  command, `setsid nohup <command> >> .hive/services/<name>.log 2>&1 &`, the
  `.hive/services/<name>.json` PID/port/health record, and the health-URL acceptance.
  The runner loads `.hive/services.yaml` for service cards/tags and injects the real
  declaration; the supervisor patrol probes and re-dispatches on outage.
- `startService` creates `.hive/services/` before the shell opens the log redirect, so
  the detached process starts reliably.

### Tests

- Real end-to-end service lifecycle: temp repo + services.yaml -> supervisor dispatches
  a service card -> detached process listens -> worker returns and the service stays
  alive -> kill -> patrol audit creates the restart card -> restart recovers the port.
  Also verifies the service declaration reaches the round runner's worker prompt.
  274 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.18` on 2026-12-05.

## [1.0.17] - 2026-12-05

### Added

- Queen-only `hive_ops` with an explicit action enum (`status`, `pause`, `resume`,
  `limits`, `run-round`, `health`, `services`, `diagnose`, `test`, `typecheck`, `build`)
  instead of an open shell. `diagnose` accepts only `git status/log/diff/show`, `ls`,
  `curl 127.0.0.1` and `lsof` (plus `.hive/ops.yaml` extensions); `test/typecheck/build`
  run only the fixed pnpm script. Shell actions use the sandboxed shell seam with a
  120 s timeout and 64 KiB output cap; all actions/denials write a `hive_ops` event.
  Repository isolation is enforced by the common hive_* wrapper and queen-only callers.
- Long-running services are agent work, not a human step: `.hive/services.yaml` declares
  name/command/port/health; a service-role card starts the declared command detached
  (`setsid nohup … >> .hive/services/<name>.log 2>&1 &`) and records PID/port in
  `.hive/services/<name>.json`; acceptance is the local health check. The patrol probes
  declared ports, emits `service_down`/`service_started`, and creates/reopens a service
  card when a service is down. `hive_ops action=services` lists them; undeclared
  commands/ports are rejected.

### Tests

- Action enum mapping, diagnose allow/deny/extension, long-running rejection, 120 s
  timeout/64 KiB truncation and `hive_ops` events; service declaration validation,
  detached start/PID record, health acceptance, down/recovery redispatch and failed-card
  reopen. 271 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.17` on 2026-12-05.

## [1.0.16] - 2026-12-05

### Fixed — hard repository isolation (release blocker)

- Queen registration is now a repo → latest-Session mapping (`setQueenSession`,
  HTTP `op=queen` with `repo`; a single-repo deployment may omit it, a one-argument
  panel call infers the repo from the live Session cwd). `status.queens` exposes the
  mapping and each repo reports `queenSessionId`/`unmanaged`.
- Dispatch and parenting are per repo: only a repo with a registered queen dispatches;
  unmanaged repos never dispatch. The round runner passes the repo to the parent
  provider so workers use that repo's queen agent.
- Delivery is per repo: anomaly digests are grouped by repo and checkpoints are only
  delivered to the matching queen; no match stays pending. No cross-repo fallback.
- Tool layer is mechanically enforced: every `hive_*` tool with a `repo` parameter
  rejects a queen call whose repo differs from the Session cwd (omitted means cwd)
  before the body runs, with `女王只能操作自己所在的仓库`, and increments status
  `crossRepoBlocked` / `lastCrossRepoBlocked`.
- Event writers require an absolute repo and reject a `.hive` symlink that would
  redirect the append outside the repository. Orphan recovery remains per repo and
  per runner identity.
- `.hive` events/checkpoints and anomaly delivery no longer leak between repos;
  concurrency (pause and role limits) stays isolated per repository.

### Tests

- New per-layer isolation suite: dispatch/unmanaged, latest-queen-per-repo, pause and
  role-limit isolation, notifier/anomaly/checkpoint delivery, tool-scope rejection for
  `hive_tasks`/`hive_intervene`/`hive_arch_review`/`hive_board`/`hive_events`,
  event-path symlink escape, recovery, and grouped status. 258 tests pass.

### Published

- npm: `dsh-hive-runner@1.0.16` on 2026-12-05.

## [1.0.15] - 2026-12-05

### Fixed

- Queen tool visibility is now diagnosed and observable. On queen registration (and
  retried by the patrol if the agent was not live yet) the plugin lists
  `ctx.tools.schemas(queenAgent)` once, logs `queen visible tools (<n>): ...`, and
  exposes `queenTools` / `queenToolsSessionId` / `queenToolsListedAt` /
  `queenToolsError` in status. Investigation: under PTC the model request declares only
  `run_code`; the plugin tools are registered globally and are bound inside `run_code`
  (live session log shows successful `hive_arch_review` PTC dispatches). The earlier
  "no tools" report came from the boundary guard blocking `run_code` before 1.0.12, not
  from a per-agent registration failure.
- Added a tool-independent host fallback:
  `hiveSupervisor.recordArchReview(repo, { card, verdict, findings, summary })` writes
  the same durable `arch_review` event through the shared host writer, so a caller can
  repair reviews when an agent tool is unavailable; `hive_events` verifies it.

### Published

- npm: `dsh-hive-runner@1.0.15` on 2026-12-05.

## [1.0.14] - 2026-12-05

### Fixed

- Progress checkpoints are near-real-time again: the patrol default is now
  `patrolIntervalMs: 5000` (the old `patrolMs` name is accepted as an alias), the first
  drained checkpoint after a supervisor restart needs only 5 seconds of drained state,
  and the first digest is labelled `supervisor 刚启动`. Later drain checkpoints keep the
  10-minute `checkpointDrainMs` minimum.
- Card settle (`done`/`failed`) and gate-phase/releaseReady changes trigger an immediate
  checkpoint request via new `onSettled`/`onGateChange` hooks instead of waiting for the
  next patrol tick. Same-state dedup still applies.
- Board-read overhead is bounded: consecutive checkpoint ticks reuse the same repository
  `hive-tasks list --json` result for 2 seconds (events invalidate it), and a failing
  shell read backs off for 15 seconds.

### Compatibility

- `patrolMs` is still accepted as a legacy alias for `patrolIntervalMs`; both keys are
  reported on the resolved config.

### Published

- npm: `dsh-hive-runner@1.0.14` on 2026-12-05.

## [1.0.13] - 2026-12-05

### Added

- Progress checkpoints delivered to the queen: the patrol now reports progress, not
  only anomalies. Triggers: a drained queue (no pending/claimed, at least
  `checkpointDrainMs` since the last checkpoint), all tasks done / gate phase advance /
  `releaseReady` flip, or no ready task for `checkpointIdleMs` while unfinished goals
  remain. The digest carries done/failed/pending/claimed/total counts, recent completed
  titles, gate phase/releaseReady, a bounded last-10-minute event summary and the
  instruction to evaluate the goal (split the next batch, or summarize and ask the human
  to confirm release). A state signature deduplicates it; no live queen Session keeps
  checkpoints pending (`status.pendingCheckpoints`) until the next patrol/registration.
- New config keys `checkpointDrainMs` / `checkpointIdleMs` (defaults 600000).

### Published

- npm: `dsh-hive-runner@1.0.13` on 2026-12-05.

## [1.0.12] - 2026-12-05

### Fixed

- The queen can use `run_code` again: PTC mode exposes only `run_code` and the
  mutation list wrongly vetoed it, leaving the queen with no callable tool. `run_code`
  is removed from `QUEEN_MUTATING_TOOLS`; its nested `tools.write` / `tools.edit` /
  `tools.bash` dispatches still pass the same Agent into the shared PTC pipeline, so
  `ctx.tools.guard` vetoes the nested mutation before the body runs. Direct
  write/edit/bash/apply_patch/notebook/office/terminal calls remain vetoed.
- Boundary denial text now says `女王可以用 hive_* 与只读工具，实现请交给 worker`
  instead of suggesting a workflow that leaves the PTC queen tool-less.

## [1.0.11] - 2026-12-05

### Fixed

- Worker Sessions are no longer mistaken for the queen. The supervisor exposes
  `isWorkerSession(sessionId)` / `workerSessionIds()` (backed by `activeRuns`, with
  status top-level `workerSessionIds` for the panel); local providers reserve the
  child Session id before activation and put it in `activeRuns`, closing the
  just-activated window. The queen tool guard returns before any classification for
  worker Sessions, with `origin: "subagent"`, positive `delegationDepth`, or
  `parentSession === queenSessionId` as the restart/provider fallback, so a worker's
  write/edit/bash and subagent tools keep working while the queen is still denied.

### Published

- npm: `dsh-hive-runner@1.0.11` on 2026-12-05.

## [1.0.10] - 2026-12-05

### Fixed

- On the first tick after a (re)start, the supervisor recovers claims left by the
  previous process: for each registered repository it lists claimed tasks, handles
  only those whose owner is `config.agent` and whose id is not in the current live
  workers, releases their scope announcements and reopens them with reason
  `orphaned by supervisor restart` (attempt+1), then continues normal dispatch in the
  same tick. Claims owned by other agents are never touched, and a recovery failure
  backs off without consuming the auto-pause failure budget.

### Added

- Status exposes `claimedButOrphaned` / `orphanRecovered` / `orphanRecoveryAt` per
  repository (plus an aggregate `claimedButOrphaned` at the top level), so a panel
  can distinguish recovered stale claims from real in-flight work.

### Published

- npm: `dsh-hive-runner@1.0.10` on 2026-12-05.

## [1.0.9] - 2026-12-05

### Removed

- Removed the temporary mount diagnostics from `apply()`: the plugin no longer
  writes `/tmp/dsh-hive-runner-probe.json` or `/tmp/dsh-hive-runner-error.txt`.
  `apply()` is a single function again; policy/config failures still propagate (the
  temporary diagnostic wrapper never swallowed them) and real runtime errors keep
  being logged through `console` / the plugin logger.

### Published

- npm: `dsh-hive-runner@1.0.9` on 2026-12-05.

## [1.0.8] - 2026-12-05

### Added

- `hiveSupervisor.addRepo(repo)` registers a repository at runtime: the path must be
  absolute and initialized (a Hive `refs/hive/v1` namespace, or
  `.hive/roles/queen.md`/`.hive/config.json`); registration is idempotent and the
  repository immediately appears in `status().repos` / `status().repoCount`. Panel
  queen activation calls it for the initialized Session cwd, so a repository outside
  the static config starts being supervised without a restart. Relative or
  uninitialized paths are rejected.
- The queen tool boundary now also vetoes mutation tools (write/edit/bash/apply_patch/
  notebook/office/terminal/run_code/...): the queen gets
  `女王不改代码，请用 hive_tasks 建任务，执行交给 supervisor`, the attempt is recorded
  as `queen_boundary_violation`, and read-only tools (read/grep/glob/web_*/hive_*/
  list_agents) stay allowed. DSH has no mutability bit on a tool execution, so
  `QUEEN_MUTATING_TOOLS` is an explicit name list.

### Published

- npm: `dsh-hive-runner@1.0.8` on 2026-12-05.

## [1.0.7] - 2026-12-05

### Diagnostics

- `apply()` is wrapped in `try/catch`: a failure during mount now writes the stack to
  `/tmp/dsh-hive-runner-error.txt` before re-throwing. Together with the
  `/tmp/dsh-hive-runner-probe.json` marker from 1.0.6 this tells whether the desktop
  profile mounts the plugin at all, and if the mount fails, where. No behavior, API or
  config change outside the failure path.

## [1.0.6] - 2026-12-05

### Diagnostics

- `apply()` now writes `/tmp/dsh-hive-runner-probe.json` (an ISO timestamp) when the
  plugin is mounted. This is a diagnostic marker only: it answers whether the desktop
  profile actually runs the plugin's `apply()` at all, separating a load/compatibility
  problem from a runtime behavior problem. No behavior, API or config change.

### Published

- npm: `dsh-hive-runner@1.0.6` on 2026-12-05.

## [1.0.5] - 2026-12-05

### Fixed

- **`@deepseek-ai/dsh-tools` is a plain dependency, not a peer.** The host's
  compatibility gate compares a plugin's `peerDependencies` with the running DSH version
  and disables mismatched plugins before mounting them. Under the DSH 0.2.0-rc.2 runtime
  the peer declaration (pinned to `^0.2.2-rc.5` or written as `*`) made the gate emit
  "disabling incompatible" and the plugin never loaded. The package now declares the tool
  package in `dependencies` (`^0.2.2-rc.5`) and commits the lockfile; there is no peer
  left for the gate to compare, and the entry import resolves from the plugin's own
  `node_modules`.
- Verified with a `--patch` probe: composing the runner's `cordis.patch.yml` over a
  profile lists the `hive-runner` entry and prints no "disabling incompatible" line.
- Historical note: this is the second half of the load fix. 1.0.4 fixed module
  resolution for linked checkouts; 1.0.5 removes the peer that the host gate rejected, so
  0.6.0-1.0.4 could not become active in that runtime.

### Published

- npm: `dsh-hive-runner@1.0.5` on 2026-12-05.

## [1.0.4] - 2026-12-05

### Fixed

- **The plugin actually loads under a linked install.** The entry module imports
  `@deepseek-ai/dsh-tools`; with a `link:` dependency Node resolves from the checkout,
  could not find the host's copy, and the import failed, so DSH never mounted the plugin —
  the supervisor, the Hive tools, the status API and the queen boundary guard were all
  inactive. The checkout now installs the peer locally and commits the lockfile, and the
  peer range is pinned to `^0.2.2-rc.5`, so the import resolves. Existing link installs:
  run `npm install` in the plugin checkout, `pnpm install` in the DSH profile, restart DSH.
- **Historical impact.** This bug affected every earlier release (0.6.0 through 1.0.3):
  in a linked profile those features were never actually active. No API or config changes.
- `@d86e/hive-panel` and `dsh-hive-panel` do not import `@deepseek-ai/dsh-tools` and
  were not affected.

### Published

- npm: `dsh-hive-runner@1.0.4` on 2026-12-05.

## [1.0.3] - 2026-12-05

### Fixed

- The queen tool boundary no longer depends on the panel having registered one
  `queenSessionId`. The guard now also recognizes an ordinary non-worker Session
  whose cwd contains `.hive/roles/queen.md` (a Hive-initialized repository),
  registers that Session as queen idempotently (so the panel can show it), and
  vetoes its direct `subagent`/`subagent_fork`/`subagent_claude_code` calls. An
  explicit `/queen off` command event suppresses the veto (`/queen on` re-enables
  it), uninitialized repositories and worker/child Sessions stay allowed, and the
  existing registered-queen path is kept as compatibility.

### Published

- npm: `dsh-hive-runner@1.0.3` on 2026-12-05.

## [1.0.2] - 2026-12-05

### Tests

- Integration test proving the queen tool guard is scoped to the queen's own tool calls:
  a direct `subagent` tool call from the queen Session is denied while the supervisor
  can still dispatch a worker from the same queen Session (`ctx.subagents.startActivation`
  is a service call, not a tool call) and that worker Session can delegate again; the
  guard invocation count proves the dispatch path bypasses the guard. 210 tests pass.

### Documentation

- README, SPEC and docs/DESIGN state the boundary explicitly: only the queen's own tool
  calls are vetoed, never the swarm dispatch or a worker's subagent capability.

### Published

- npm: `dsh-hive-runner@1.0.2` on 2026-12-05.

## [1.0.1] - 2026-12-05

### Added

- The queen Session can no longer delegate coding directly: a global DSH
  `ctx.tools.guard` vetoes `subagent`, `subagent_fork` and `subagent_claude_code`
  calls from the registered queen Session. The failed tool result says
  `女王不改代码，请用 hive_tasks 建任务`, the attempt is appended to
  `<repo>/.hive/events.jsonl` as `queen_boundary_violation`, pushed as a
  `queen-boundary-violation` anomaly digest, and counted in status
  (`queenBoundaryViolations` / `lastQueenBoundaryViolation`). The veto covers only
  the queen's own tool calls: supervisor dispatch via `ctx.subagents.startActivation`
  and a worker's own subagent calls are not tool calls and keep working.
### Published

- npm: `dsh-hive-runner@1.0.1` on 2026-12-05.

## [1.0.0] - 2026-12-04

### Stable

- The host-plugin surface is frozen for the 1.x line: the Hive tools (`hive_run_round`,
  `hive_tasks` with `add/edit/split/supersede/claim/done/fail/retry/rm`, `hive_board`,
  `hive_supervisor_status`), `hive_intervene`, the same-origin status / pause / resume /
  limits route and its JSON shapes, the `hiveSupervisor` service, and every config key
  (`repos`, `autoDiscover`, `discoverRoots`, `intervalMs`, `idleBackoffMs`,
  `maxConcurrentRepos`, `roleConcurrency`, `defaultRoleConcurrency`, `paused`,
  `agent`, `ttl`, `provider`, `parentSession`, `cwd`, `tasksBin`, `hiveBin`,
  `gitBin`, the timeouts and `debug`) keep their names and semantics during 1.x; new
  config keys and snapshot fields may be added, removals wait for a future major.
- The on-disk contracts stay stable: `<repo>/.hive/limits.json`, the `.hive/runs/`
  last-run records and the events written through hive-tasks.

### Compatibility

- DSH 0.2.2-rc.5, Node >=22, peer `@deepseek-ai/dsh-tools`. Upgrading from 0.8.x needs
  no config or repository change; persisted limits and run records are read as before, and
  the four 0.8 tools keep their names, arguments and JSON output.

### Published

- npm: `dsh-hive-runner@1.0.0` on 2026-12-04.

## [0.8.0] - 2026-12-04

### Added

- **Task-tree lifecycle tools.** `hive_tasks` gains `edit` (partial update of
  title/role/priority/acceptance/scope/after/tags/superseded on a pending or failed task;
  goal and draft are not editable), `split` (at least two fine-grained tasks atomically
  replace one, original superseded without a state change, replacedBy = first child) and
  `supersede` (reason required; mark without changing the four-state state, allowed on a
  claimed/running task). Backed by hive-tasks 1.9 `edit`/`split`/`supersede`; events
  `task_edit`, `task_split` and `task_supersede` are written by hive-tasks.
- **Abort a live worker.** `runner.abortCard()` + `hive_intervene action=abort` stop one
  card worker on request; that card is recorded `failed` with the queen's reason instead of
  turning the round into an error. `pause` remains the repository-level throttle and
  `supersede` the "let it finish but never dispatch again" path.
- **Goal evolution and autonomy** documented in README (en/zh) and SPEC §8.9: classify every
  human message as a goal change before acting, state the interpretation, adjust the tree
  live, evaluate the impact on running/claimed/done cards, record events and report
  what/why/affected. Inside a confirmed goal the queen decides autonomously (splitting,
  editing, ordering, pausing, retrying, arch reject, superseding); only a changed/ambiguous
  goal, conflicting requirements, irreversible/high-cost actions, or three failed
  interventions on one task go to the human.
- Superseded cards are excluded from gate phases exactly like drafts.

### Changed

- `hive_intervene split` now uses the native atomic split (the original is superseded, not
  reopened); `reassign`/`rebuild` keep their create-and-reopen/remove semantics.

## [Unreleased]

### Documentation

- Aligned `README.md`, `README.zh-CN.md`, `SPEC.md`, `docs/DESIGN.md`, `CONTRIBUTING.md`
  and `SECURITY.md` with the 0.7 code: task/agent terminology, queen-session parenting
  rules, the panel's agent-concurrency and resume controls, intervention/arch-review
  event shapes, the Node 22.19 floor and the current test count. No behaviour change.

### Published

- npm: `dsh-hive-runner@0.8.0` on 2026-12-04.

## [0.7.0] - 2026-12-04

The queen becomes a coordinator: the supervisor now feeds her the anomalies she has to
act on, and the plugin gives her the tools to order, triage, review and govern the swarm
without editing code or claiming cards.

### Added

- **Queen message injection.** Supervision events (`card-failed`, `card-timeout`,
  `heartbeat-warn`, `worker-aborted`, `round-failed`, `auto-paused`,
  `environment-error`) are coalesced into one digest and injected into the registered
  queen Session through DSH's public Agent inbox
  (`agent.followup({ id, role: 'user', content, source: { kind: 'hive-runner' } })`;
  `steer`/`inject` fallbacks). A healthy swarm delivers nothing; when no queen Session is
  live the digest stays in a pending list.
- **Queen patrol.** `patrolMs` (default 5 minutes) re-reads the supervisor status and
  reports auto-paused repositories, stalled heartbeats and workers past their deadline;
  it delivers only when something is pending. `anomalyDebounceMs`/`anomalyMax` bound the
  digest queue.
- **Queen tool surface.** `hive_tasks` (list/show/add/reopen/retry/rm, with the last-run
  record), `hive_arch_review`, `hive_events`, `hive_lesson_add`, `hive_recall`,
  `hive_roles`, `hive_supervisor_control` (pause/resume/limits), `hive_anomalies`
  (list/ack/patrol) and `hive_intervene`.
- **Gate pipeline.** Cards tagged `gate:group` dispatch only when every base card is
  done, `gate:overall` only when every group gate is done; status exposes
  `gate.phase`/`releaseReady` and reports `no-overall` when a repository does not
  declare a release gate. Manual `hive_run_round` obeys the same order.
- **Architecture-review audit.** A done card without an `arch_review` event older than
  `archReviewGraceMs` (default 10 minutes) becomes an `arch-review-missing` anomaly
  (warning + pending digest).
- **Interventions.** `hive_intervene` records `queen_intervention { card, action, reason }`
  for reopen/split/reassign/pause/fail/guide/remove/rebuild/escalate; a deletion stores
  the removed card's title/state/scope in the event, a rebuild is limited to two per card,
  and more than three interventions on one stuck card write `queen_escalation` and raise
  the red-flag anomaly.
- New tools are allowlisted through fixed argv templates: `hive-tasks
  list/add/reopen/retry/rm` (add supports an optional `--draft`), `hive lesson add`,
  `hive roles list/add/rm` (umbrella `@d86e/hive`, `rolesBin`).

### Changed

- Reopen reasons are rendered at the top of the retried worker prompt as
  `## Queen guidance for this attempt`.
- Status adds `pendingAnomalies` and the per-repository `gate` snapshot; the HTTP route
  adds `GET ?op=pending` and `POST ?op=ack`.
- Commands never forward `--force` for the queen's `rm`.

### Compatibility

- DSH 0.2.2-rc.5: `Agent.followup/steer/inject` and the session-log source-kind rule are
  the APIs used by the notifier. No DSH change is required.
- Existing configurations keep working: every new key is defaulted, and
  `notifyQueen: false` leaves delivery in the pending list.

### Published

- npm: `dsh-hive-runner@0.7.0` on 2026-12-04.

## [0.6.7] - 2026-12-04

### Fixed

- Card workers are now parented to the **queen conversation** — the Session where the
  panel was initialised and the queen took over. The panel registers that Session id
  with the supervisor (`POST /api/hive-runner?op=queen { sessionId }`, or the
  `hiveSupervisor.setQueenSession()` service), and every worker activation uses exactly
  that parent, so the subagents appear in the user's own queen session instead of a
  hidden session or an arbitrary live agent.
- Nothing is dispatched before that registration: the supervisor skips the round and
  status reports `waiting: no-queen-session` per repository (and at the top level),
  which is a startup-order hint, not an error. It never falls back to another Session.
- `status` exposes `queenSessionId` and the workers of each repository keep their
  `sessionId`/`parentSource: "queen"`; last-run records carry `parentSource: "queen"`
  as well.
- Requires `dsh-hive-panel` 0.2.3 or newer: its init/queen activation registers the
  queen Session and every panel snapshot re-registers it after a plugin restart.


### Published

- npm: `dsh-hive-runner@0.6.7` on 2026-12-04.

## [0.6.6] - 2026-12-04

### Changed

- Follows hive-consensus 1.5.0's announcement board: `hive claim` and `hive guard`
  never block, so the runner no longer fails a card when another agent already
  announced the same or a related path. `hive guard --json` overlaps are parsed,
  logged (`card <id> in <repo> overlaps: ...`), kept on the last-run record and
  treated as information: the worker keeps working and merge-on-commit three-way
  merges the concurrent edits at commit time (unresolved conflicts stay as markers).
- Worker prompt rewritten for announcements: announce every scope entry (including
  `resource:` keys) with `hive guard --task <card id>` before starting — the task id
  ties the worker's own announcement to the card, so a retry or a re-announcement never
  reports itself as an overlap — treat overlaps as information
  only, and keep the release/lesson/commit/finish rules. The old "guard exits 2" stop
  rule, the `HIVE_AGENT`-on-every-command rule and the "lease enforcement skipped"
  warning are gone; the repository hook is owned by merge-on-commit and needs no
  environment variable for a commit.
- Every per-card Hive command now runs with `HIVE_INSTANCE=<card id>` (claim, guard,
  done, fail, release, renew), and the worker activation injects the same value, so
  concurrent workers of one runner are distinct announcers and their overlaps surface
  instead of being mistaken for the announcer itself.
- Lessons are now a pair: before dispatch `hive recall` runs for every scope path plus
  the repository root and the deduplicated matches lead the worker prompt
  (`## Recalled experience (hive recall)`); after the work, workers write genuinely new
  knowledge with `hive lesson add`. A read error is logged and recorded on the run
  record, never a card failure.
- Last-run records carry the optional `overlaps` array (`{ key, agent, task,
  expiresAt }`, valid entries only, at most 100) on the opening `running` write and the
  terminal write, and the `lessons` summary (`{ count, scopes, error? }`) the panel
  reads to show how many lessons were read.

### Fixed

- The last-run record's `output` is now the worker's **final result message** only:
  the text blocks of the last assistant message. Reasoning/thinking blocks, tool calls
  and the narration around them are stripped, and the provider diagnostic is no longer
  appended (the card verdict already carries the failure reason). If a provider returns
  no typed text block, the last non-empty text is used as a fallback; a run with no
  text at all falls back to the card verdict. The 200-line/32-KiB cap is unchanged.

### Removed

- The consensus claim-expiry abort: the `leaseCheckMs` config key and
  `DEFAULT_LEASE_CHECK_MS` export, the claim-deadline interval and the lease-expiry
  failure branch. The hard `cardTimeoutMs` remains; the claim deadline stays as status
  observability only.
- The `hive/no-hive-agent-env` deferrable error and the hook-warning detection it fed
  (hive-consensus 1.5.0 emits no such warnings).

### Tests

- 124 `node:test` scenarios: announcement overlaps never block a card and are
  logged/recorded, guard CLI problems only warn, per-card `HIVE_INSTANCE` injection,
  lesson reads for every scope path and the repository root, run records with
  `overlaps`/`lessons`, and the unchanged freeze-mode skip.

## [0.6.5] - 2026-12-04

### Fixed

- Every card now has a hard wall-clock timeout (`cardTimeoutMs`, default 15 min).
  At the deadline the worker is aborted, the card is recorded failed, and its
  leases are released, so a stuck worker can no longer stay "running" forever.
- While a card is in flight its claim lease is checked every `leaseCheckMs`
  (default 1 s); an expired claim immediately aborts the worker, fails the card
  and releases the leases.
- The running last-run record is refreshed as soon as the worker activation is
  accepted: it carries `sessionId`/`agentName` while the card is still in progress,
  not only after the terminal write. Panels can therefore open the worker chat for a
  card that is currently running instead of waiting for done/failed.
- Status exposes the live `workers` of each repository with `cardId`, `sessionId`,
  `agentName`, `startedAt`, `lastOutputAt`, `heartbeat`, `claimDeadline` and
  `timeoutAt`, so the panel can jump to the worker session and show a stuck card.
- Heartbeat: while a worker runs, the repository HEAD is used as the observable
  output signal. No movement for `heartbeatWarnMs` (default 5 min) marks the
  worker `heartbeat: "warn"` in status and the last-run record and logs a warning.

### Added

- Config keys `cardTimeoutMs`, `heartbeatWarnMs`, `heartbeatIntervalMs` and
  `leaseCheckMs` (all defaulted; see `cordis.patch.yml`).

### Changed

- Default claim TTL raised from `5m` to `20m` so the new 15-minute card timeout fits
  inside a claim; set `ttl` ≥ `cardTimeoutMs` if you override either.

## [0.6.4] - 2026-12-04

### Added

- A card's last-run record now carries the worker activation's `sessionId` (the
  child Session id) and `agentName` (its model-facing name), so Hive UIs can
  open that worker's chat like one click in the header's subagent list.
- Both keys are omitted when the attempt never started a worker (a guard denial,
  a missing merge-on-commit hook, or an activation that threw); success and
  failure records keep them. Records without an activation stay byte-identical
  to the previous shape.

### Published

- npm: `dsh-hive-runner@0.6.4` on 2026-12-04.

## [0.6.3] - 2026-12-04

### Added

- Every card attempt now leaves a last-run record at
  `<repo>/.hive/runs/<cardId>.json` (`cardId`, `agent`, `startedAt`,
  `endedAt`, `status: running|done|failed`, optional `exitCode`/`commit`, and
  the worker `output`). The record is written as `running` when the attempt
  starts and overwritten with the terminal state for done, failed, guard-denied
  and exceptional endings; only the most recent attempt is kept.
- `output` stores the smaller of the worker's last 200 lines and its last
  32 KiB of UTF-8, so a chatty worker cannot grow the file without bound.
- Run records are observability only: an unwritable repository never fails a
  card (the write error is swallowed).

### Fixed

- A failed verification with no worker text now keeps the verdict as the run
  record's output instead of storing a blank line.

## [0.6.2] - 2026-12-04

### Fixed

- Every Hive/git command now runs with an explicit `HIVE_AGENT=<claim identity>`
  environment entry (including git commit), so the merge-on-commit pre-commit