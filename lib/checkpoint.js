import fs from 'node:fs';
import path from 'node:path';

/**
 * Queen checkpoint: a progress digest, not just an anomaly digest.
 *
 * The patrol reports problems (failed/timed-out/stalled workers). This module
 * reports *progress* so the queen reacts when work finishes: a drained queue,
 * all tasks done, a gate phase advancing, or a long idle period with no ready
 * work while goals remain. It injects one digest with task statistics, recent
 * completions, gate state, recent events, and an explicit next action.
 *
 * Spam control: the digest is keyed by a state signature (counts + gate +
 * release readiness + recent completed ids). The same state is delivered at most
 * once; a state change immediately re-arms it. When no queen Session is live the
 * digest is queued (pending) and flushed by the next patrol/queen registration.
 *
 * @module dsh-hive-runner/checkpoint
 */

/** Default minimum gap between queue-drained checkpoints. */
export const DEFAULT_CHECKPOINT_DRAIN_MS = 10 * 60_000;
/** First startup checkpoint after a drained queue needs only this long. */
export const DEFAULT_CHECKPOINT_FIRST_DRAIN_MS = 5_000;
/** A repeated checkpoint tick may reuse the board read for this long. */
export const DEFAULT_CHECKPOINT_CACHE_MS = 2_000;
/** After a shell failure, do not retry the board read for this long. */
export const DEFAULT_CHECKPOINT_ERROR_BACKOFF_MS = 15_000;
/** Default no-ready period before the idle checkpoint fires. */
export const DEFAULT_CHECKPOINT_IDLE_MS = 10 * 60_000;
/** Default event window shown in the digest. */
export const DEFAULT_CHECKPOINT_EVENT_WINDOW_MS = 10 * 60_000;

/** Exact model-facing decision request appended to every checkpoint. */
export const CHECKPOINT_INSTRUCTION = '评估目标是否达成，并做产品级审视：已完成功能是否真正可用（验证、无占位、边界完整）；是否存在功能冲突或过度设计；架构是否一致（分层、命名、依赖方向、既有模块契合）；还缺哪些必要任务（闭环、文档、测试、发布）。即使当前没有 ready 任务，也要提出下一批可执行的改进任务。未达成请继续拆解并说明依据；达成请汇总结果并请人类确认发布。';

const PHASE_ORDER = ['base', 'group', 'overall', 'released'];

function phaseRank(phase) {
  const index = PHASE_ORDER.indexOf(phase);
  return index === -1 ? 0 : index + 1;
}

function isoAt(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function titleOf(task) {
  return typeof task?.title === 'string' && task.title.trim() !== '' ? task.title.trim() : String(task?.id ?? '?');
}

/** Task counts and recent completions from one board snapshot. */
export function taskCheckpointStats(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const stats = { total: 0, done: 0, failed: 0, pending: 0, claimed: 0, superseded: 0 };
  const completed = [];
  for (const task of list) {
    if (task === null || typeof task !== 'object') continue;
    stats.total += 1;
    if (task.state === 'done') {
      stats.done += 1;
      completed.push({ id: String(task.id ?? ''), title: titleOf(task), at: isoAt(task.doneAt ?? task.updatedAt ?? task.finishedAt) });
    } else if (task.state === 'failed') stats.failed += 1;
    else if (task.state === 'claimed') stats.claimed += 1;
    else if (task.state === 'superseded') stats.superseded += 1;
    else stats.pending += 1;
  }
  completed.sort((a, b) => b.at - a.at);
  return { ...stats, recentCompleted: completed.slice(0, 5) };
}

/** Bounded event summary for the checkpoint's "recent events" line. */
export function summarizeCheckpointEvents(events, { since = 0, maxKinds = 6 } = {}) {
  const list = Array.isArray(events) ? events : [];
  const counts = new Map();
  let window = 0;
  for (const event of list) {
    if (event === null || typeof event !== 'object') continue;
    if (isoAt(event.ts ?? event.at) < since) continue;
    window += 1;
    const kind = typeof event.kind === 'string' && event.kind !== '' ? event.kind : 'event';
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  if (window === 0) return 'none in the last window';
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxKinds)
    .map(([kind, count]) => kind + '×' + String(count))
    .join(', ');
}

/**
 * Short checkpoint trigger for the queen Session (<=100 characters).
 * Details stay in `hive_supervisor_status` / the board.
 * @param {{repo: string, trigger?: string, startup?: boolean}} input
 * @returns {string}
 */
export function renderCheckpointTrigger({ repo, trigger, startup = false }) {
  const reason = typeof trigger === 'string' && trigger !== '' ? trigger : 'checkpoint';
  const prefix = startup ? 'supervisor 已启动，' : '';
  let body = '[hive-runner] ' + prefix + 'checkpoint（' + reason + '），调用 hive_supervisor_status 查看';
  if (typeof repo === 'string' && repo !== '') body += ' repo: ' + repo;
  if (body.length > 100) body = '[hive-runner] ' + prefix + 'checkpoint，调用 hive_supervisor_status 查看详情';
  return body.slice(0, 100);
}
/** Build the complete injected checkpoint body. */
export function renderCheckpoint({ repo, stats, gate, recentEvents, trigger, at, startup = false }) {
  const gatePhase = typeof gate?.phase === 'string' ? gate.phase : 'unknown';
  const releaseReady = gate?.releaseReady === true;
  const titles = stats.recentCompleted.length > 0
    ? stats.recentCompleted.map((task) => JSON.stringify(task.title)).join(', ')
    : '(none)';
  return [
    '[hive-runner] checkpoint — ' + String(repo),
    ...(startup ? ['Context: supervisor 刚启动（first checkpoint after restart）'] : []),
    'Trigger: ' + String(trigger),
    'Tasks: done=' + stats.done + ' failed=' + stats.failed + ' pending=' + stats.pending
      + ' claimed=' + stats.claimed + ' total=' + stats.total,
    'Recently completed: ' + titles,
    'Gate: phase=' + gatePhase + ' releaseReady=' + String(releaseReady)
      + (typeof gate?.reason === 'string' && gate.reason !== '' ? ' — ' + gate.reason : ''),
    'Events (last window): ' + recentEvents,
    'At: ' + new Date(at).toISOString(),
    '',
    CHECKPOINT_INSTRUCTION,
  ].join('\n');
}

/**
 * Create the checkpoint controller used by the patrol.
 * @param {{
 *   supervisor?: { status: () => object },
 *   loadBoard: (repo: string) => Promise<{ tasks?: object[], ready?: object[] | null }>,
 *   loadEvents?: (repo: string) => Promise<object[]> | object[],
 *   notifier?: { deliver: (body: string) => { delivered: boolean, via?: string, reason?: string } },
 *   now?: () => number,
 *   drainMs?: number,
 *   firstDrainMs?: number,
 *   startedAt?: number,
 *   idleMs?: number,
 *   eventWindowMs?: number,
 *   cacheMs?: number,
 *   errorBackoffMs?: number,
 *   queenForRepo?: (repo: string) => string | null,
 *   log?: (level: string, ...args: unknown[]) => void,
 * }} options
 */
const CHECKPOINT_STATE_FILE = path.join('.hive', 'checkpoint-state.json');

export function createCheckpointController({
  supervisor,
  loadBoard,
  loadEvents = () => [],
  notifier,
  now = () => Date.now(),
  drainMs = DEFAULT_CHECKPOINT_DRAIN_MS,
  firstDrainMs = DEFAULT_CHECKPOINT_FIRST_DRAIN_MS,
  startedAt,
  idleMs = DEFAULT_CHECKPOINT_IDLE_MS,
  eventWindowMs = DEFAULT_CHECKPOINT_EVENT_WINDOW_MS,
  cacheMs = DEFAULT_CHECKPOINT_CACHE_MS,
  errorBackoffMs = DEFAULT_CHECKPOINT_ERROR_BACKOFF_MS,
  queenForRepo,
  compact = true,
  log = () => {},
} = {}) {
  if (typeof loadBoard !== 'function') throw new TypeError('createCheckpointController: loadBoard is required');
  const controllerStartedAt = Number.isFinite(startedAt) ? startedAt : now();
  const states = new Map();
  const pending = [];
  const boardCache = new Map();
  let firstCheckpointCreated = false;

  function statePathFor(repo) {
    return path.join(repo, CHECKPOINT_STATE_FILE);
  }

  function persistState(repo, state) {
    try {
      const file = statePathFor(repo);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const payload = {
        signature: state.lastSignature ?? null,
        lastCheckpointAt: state.lastCheckpointAt,
        hasCheckpoint: state.hasCheckpoint === true,
        lastGatePhase: state.lastGatePhase,
        lastReleaseReady: state.lastReleaseReady,
        dormant: state.dormant === true,
        pending: pending.filter((entry) => entry.repo === repo),
      };
      const temporary = file + '.' + String(process.pid) + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(payload, null, 2) + '\n');
      fs.renameSync(temporary, file);
    } catch (error) {
      log('warn', 'checkpoint state write failed for ' + repo, error);
    }
  }

  function stateFor(repo) {
    let state = states.get(repo);
    if (state === undefined) {
      state = {
        lastCheckpointAt: 0,
        lastSignature: null,
        lastGatePhase: undefined,
        lastReleaseReady: undefined,
        dormant: false,
        noReadySince: null,
        drainedSince: null,
        hasCheckpoint: false,
        loaded: false,
      };
      // The checkpoint state is durable per repository: after a restart the
      // same all-done/queue-drained signature must not be delivered again, and
      // an undelivered checkpoint must survive the restart.
      try {
        const parsed = JSON.parse(fs.readFileSync(statePathFor(repo), 'utf8'));
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (typeof parsed.signature === 'string') state.lastSignature = parsed.signature;
          if (Number.isFinite(parsed.lastCheckpointAt)) state.lastCheckpointAt = parsed.lastCheckpointAt;
          state.hasCheckpoint = parsed.hasCheckpoint === true;
          if (parsed.lastGatePhase !== undefined) state.lastGatePhase = parsed.lastGatePhase;
          if (parsed.lastReleaseReady !== undefined) state.lastReleaseReady = parsed.lastReleaseReady;
          state.dormant = parsed.dormant === true;
          if (state.hasCheckpoint) firstCheckpointCreated = true;
          if (Array.isArray(parsed.pending)) {
            for (const entry of parsed.pending) {
              if (entry !== null && typeof entry === 'object' && typeof entry.repo === 'string') pending.push(entry);
            }
          }
        }
      } catch {
        // Missing/corrupt state means a fresh checkpoint history.
      }
      state.loaded = true;
      states.set(repo, state);
    }
    return state;
  }

  function deliver(entry) {
    if (notifier === undefined || typeof notifier.deliver !== 'function') {
      return { delivered: false, reason: 'no-notifier' };
    }
    try {
      const result = notifier.deliver(entry.body, entry.repo);
      if (result !== undefined && result.delivered === true) {
        return { delivered: true, via: result.via ?? null };
      }
      return { delivered: false, reason: result?.reason ?? 'not-delivered' };
    } catch (error) {
      log('warn', 'checkpoint delivery failed', error);
      return { delivered: false, reason: 'delivery-threw' };
    }
  }

  function signatureOf(stats, gate) {
    return JSON.stringify({
      done: stats.done,
      failed: stats.failed,
      pending: stats.pending,
      claimed: stats.claimed,
      phase: typeof gate?.phase === 'string' ? gate.phase : null,
      releaseReady: gate?.releaseReady === true,
      completed: stats.recentCompleted.map((task) => task.id),
    });
  }

  async function runTick(options = {}) {
    const results = [];
    const force = options.force === true;
    if (supervisor === undefined || typeof supervisor.status !== 'function') return results;
    let status;
    try {
      status = supervisor.status();
    } catch (error) {
      log('warn', 'checkpoint could not read supervisor status', error);
      return results;
    }
    if (status === null || typeof status !== 'object' || !Array.isArray(status.repos)) return results;
    const at = now();
    for (const repoStatus of status.repos) {
      if (repoStatus === null || typeof repoStatus !== 'object') continue;
      const repo = typeof repoStatus.repo === 'string' ? repoStatus.repo : '';
      if (repo === '') continue;
      if (force) boardCache.delete(repo);
      let board;
      let cacheEntry = boardCache.get(repo);
      if (cacheEntry !== undefined && Number.isFinite(cacheEntry.errorUntil) && cacheEntry.errorUntil > at) {
        // Shell failure backoff: do not hammer a broken hive-tasks CLI.
        continue;
      }
      const cacheFresh = cacheEntry !== undefined
        && cacheEntry.board !== undefined
        && cacheEntry.stale !== true
        && at - cacheEntry.at < cacheMs;
      if (cacheFresh) {
        board = cacheEntry.board;
      } else {
        try {
          board = await loadBoard(repo);
          boardCache.set(repo, { at, board, stale: false, errorUntil: 0 });
        } catch (error) {
          boardCache.set(repo, { at: 0, board: undefined, stale: true, errorUntil: at + errorBackoffMs });
          log('warn', 'checkpoint could not read board for ' + repo, error);
          continue;
        }
      }
      if (board === null || typeof board !== 'object') continue;
      const stats = taskCheckpointStats(board.tasks);
      const gate = repoStatus.gate ?? null;
      const phase = typeof gate?.phase === 'string' ? gate.phase : null;
      const releaseReady = gate?.releaseReady === true;
      const state = stateFor(repo);
      // A paused repository must not emit checkpoints (and pending ones wait for
      // resume). Keep trigger state frozen rather than accumulating idle timers.
      if (repoStatus.paused === true && repoStatus.pausedBy === 'manual') {
        state.noReadySince = null;
        state.drainedSince = null;
        continue;
      }

      // "No ready work while goals remain" needs the ready count; a loader may
      // not provide it (legacy/test), in which case this trigger is skipped.
      const readyCount = Array.isArray(board.ready) ? board.ready.length : null;
      const unfinished = stats.pending + stats.claimed > 0;
      if (readyCount !== null && unfinished && readyCount === 0) {
        if (state.noReadySince === null) state.noReadySince = at;
      } else {
        state.noReadySince = null;
      }

      const drained = stats.total > 0 && stats.pending === 0 && stats.claimed === 0;
      // A restart must not wait the normal 10-minute drain interval: if the
      // queue was already drained before this process started, the first
      // checkpoint needs only firstDrainMs (60s). Later drain checkpoints use
      // the normal drainMs gap.
      if (drained) {
        if (state.drainedSince === null) {
          state.drainedSince = state.hasCheckpoint ? at : controllerStartedAt;
        }
      } else {
        state.drainedSince = null;
      }
      const firstDrainReady = !state.hasCheckpoint
        && state.drainedSince !== null
        && at - state.drainedSince >= firstDrainMs;
      const laterDrainReady = state.hasCheckpoint && at - state.lastCheckpointAt >= drainMs;
      const allDone = stats.total > 0 && stats.done === stats.total;
      const gateAdvanced = state.lastGatePhase !== undefined
        && (phaseRank(phase) > phaseRank(state.lastGatePhase)
          || (state.lastReleaseReady === false && releaseReady === true));
      const signature = signatureOf(stats, gate);
      // Dormant: all tasks were done and the queen was told once (all-done
      // checkpoint). Stay silent until the board changes; only a new/reopened
      // task (a different signature) wakes the supervisor again.
      if (state.dormant === true && signature === state.lastSignature) {
        state.lastGatePhase = phase;
        state.lastReleaseReady = releaseReady;
        continue;
      }
      if (state.dormant === true && signature !== state.lastSignature) state.dormant = false;
      const reasons = [];
      if (allDone) reasons.push('all-done');
      else if (drained && (firstDrainReady || laterDrainReady)) reasons.push('queue-drained');
      if (gateAdvanced) reasons.push('gate-advanced');
      if (state.noReadySince !== null && at - state.noReadySince >= idleMs) reasons.push('no-ready');

      if (reasons.length > 0 && signature !== state.lastSignature) {
        let events = [];
        try {
          events = await loadEvents(repo);
        } catch (error) {
          log('warn', 'checkpoint could not read events for ' + repo, error);
        }
        const trigger = reasons.join('+');
        const startup = !firstCheckpointCreated;
        const body = compact
          ? renderCheckpointTrigger({ repo, trigger, startup })
          : renderCheckpoint({
          repo,
          stats,
          gate,
          recentEvents: summarizeCheckpointEvents(events, { since: at - eventWindowMs }),
          trigger,
          at,
          startup,
        });
        const entry = { repo, body, signature, at, trigger: reasons.join('+') };
        // Hard repo isolation: a checkpoint may only go to the queen registered
        // for this repository. No match -> pending, never another repo's queen.
        const targetQueen = typeof queenForRepo === 'function' ? queenForRepo(repo) : undefined;
        const unmatched = typeof queenForRepo === 'function'
          && (typeof targetQueen !== 'string' || targetQueen === '');
        const delivery = unmatched
          ? { delivered: false, reason: 'no-queen-for-repo' }
          : deliver(entry);
        state.lastSignature = signature;
        state.lastCheckpointAt = at;
        state.hasCheckpoint = true;
        firstCheckpointCreated = true;
        if (delivery.delivered) {
          log('info', 'checkpoint delivered to queen', repo, reasons.join('+'));
          results.push({ repo, trigger: entry.trigger, delivered: true, via: delivery.via ?? null });
        } else {
          pending.push(entry);
          log('info', 'checkpoint queued (no live queen)', repo, delivery.reason);
          results.push({ repo, trigger: entry.trigger, delivered: false, reason: delivery.reason ?? 'not-delivered' });
        }
        persistState(repo, state);
      }
      const nextDormant = allDone;
      if (state.dormant !== nextDormant) {
        state.dormant = nextDormant;
        persistState(repo, state);
      }
      state.lastGatePhase = phase;
      state.lastReleaseReady = releaseReady;
    }
    return results;
  }

  function flushPending() {
    let delivered = 0;
    let paused = new Set();
    try {
      const status = typeof supervisor?.status === 'function' ? supervisor.status() : null;
      if (Array.isArray(status?.repos)) {
        paused = new Set(status.repos.filter((repo) => repo?.paused === true && repo?.pausedBy === 'manual').map((repo) => repo.repo));
      }
    } catch {
      paused = new Set();
    }
    for (const entry of [...pending]) {
      if (paused.has(entry.repo)) continue;
      if (typeof queenForRepo === 'function') {
        const target = queenForRepo(entry.repo);
        if (typeof target !== 'string' || target === '') continue;
      }
      const result = deliver(entry);
      if (result.delivered) {
        pending.splice(pending.indexOf(entry), 1);
        delivered += 1;
        const state = states.get(entry.repo);
        if (state !== undefined) persistState(entry.repo, state);
        log('info', 'pending checkpoint delivered', entry.repo);
      }
    }
    return { delivered, pending: pending.length };
  }

  let tickChain = Promise.resolve();
  function enqueue(fn) {
    const run = tickChain.then(fn, fn);
    tickChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Serialize ticks; a board cache may serve repeated patrol ticks. */
  function tick(options = {}) {
    return enqueue(() => runTick(options));
  }

  /**
   * Immediate event-triggered check (card settled, gate advanced). Marks the
   * affected board cache stale and runs without waiting for the next patrol.
   * @param {{ repo?: string, force?: boolean }} [options]
   * @returns {Promise<object[]>}
   */
  function requestTick(options = {}) {
    const repo = typeof options.repo === 'string' && options.repo !== '' ? options.repo : null;
    if (repo === null) {
      for (const entry of boardCache.values()) entry.stale = true;
    } else {
      const entry = boardCache.get(repo);
      if (entry !== undefined) entry.stale = true;
    }
    return tick();
  }

  return {
    tick,
    requestTick,
    flushPending,
    pendingCount: () => pending.length,
    pending: () => pending.map((entry) => ({ ...entry })),
    isDormant: (repo) => stateFor(repo).dormant === true,
    size: () => states.size,
  };
}
