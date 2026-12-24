/**
 * dsh-hive-runner — DSH host half for Hive.
 *
 * Owns:
 *   - `HiveSupervisor`: a resident, repository-scoped scheduler (Cordis service +
 *     effect-owned timer) that keeps taking Hive cards while the Web UI is closed;
 *   - the queen's tool surface: board, task cards (list/show/add/reopen/retry/rm),
 *     lessons, roles, supervisor pause/resume/limits, anomaly digest and the
 *     architecture-review gate;
 *   - the anomaly pipeline: supervisor/runner supervision events -> coalesced
 *     digest -> message injection into the registered queen Session, with a
 *     pending list for the periods without a live queen;
 *   - `GET|POST /api/hive-runner`: observability and manual control over the
 *     same-origin Connection Fetch route.
 *
 * Everything the supervisor/tool does with a shell goes through `ctx.shell`
 * (allowlisted hive/hive-tasks/git verbs and a card's own acceptance command).
 * This plugin never imports `node:child_process`: direct spawning would bypass
 * the sandbox, the session sandbox policy, credential scrubbing, output caps and
 * cancellation. Card workers are DSH subagents (`ctx.subagents`), not processes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineTool } from '@deepseek-ai/dsh-tools';

import { createCommands } from './lib/commands.js';
import { normalizeRepoKey, resolveConfig } from './lib/config.js';
import { discoverRepos } from './lib/discover.js';
import {
  appendArchReview,
  appendEvent,
  appendEscalation,
  appendIntervention,
  appendQueenBoundaryViolation,
  ESCALATION_KIND,
  escalatedCards,
  INTERVENTION_ESCALATE_AFTER,
  interventionCounts,
  readEventPage,
  readEvents,
  REBUILD_LIMIT,
  rebuildCounts,
} from './lib/events.js';
import { createArchReviewAudit } from './lib/audit.js';
import { createHiveRunnerRoute } from './lib/http.js';
import { RepoLimits } from './lib/limits.js';
import { createAnomalyFeed } from './lib/anomalies.js';
import { resolveBins } from './lib/bins.js';
import { createCheckpointController } from './lib/checkpoint.js';
import { createQueenNotifier, deliverToSession, resolveAgent } from './lib/notify.js';
import { createPatrol } from './lib/patrol.js';
import { drainQueue } from './lib/queue.js';
import {
  createQueenBoundaryGuard,
  hasQueenRole,
  isQueenSuppressed,
  recordQueenBoundaryViolation as recordQueenBoundaryAttempt,
} from './lib/queen-boundary.js';
import { createQueenHiveScopeEnforcer } from './lib/queen-scope.js';
import { loadOpsPolicy, OPS_ACTIONS, opsDeniedEvent, planOpsAction, runOpsCommand } from './lib/ops.js';
import { stablePage } from './lib/pagination.js';
import { selectQueenModel } from './lib/queen-model.js';
import { TaskIndexCache, readyCacheKey } from './lib/task-cache.js';
import { createWatchController, readTargetSnapshot } from './lib/watch.js';
import { createShellRunner } from './lib/shell.js';
import { auditServices, probePort, serviceStatus } from './lib/services.js';
import { createRoundRunner, workerOutput } from './lib/round.js';
import { createPlanner, plannerPrompt } from './lib/planner.js';
import { readRunRecord } from './lib/runs.js';
import { HiveSupervisor } from './lib/supervisor.js';

export const name = 'hive-runner';
/** Host services that must exist before the plugin loads. */
export const inject = ['tools', 'shell', 'subagents'];

/** Keep one tool result bounded; the run records on disk stay complete. */
const RUN_OUTPUT_TAIL = 4000;

/** A compact last-run view for failure triage (not the raw file). */
function summarizeRun(record) {
  if (record === null || typeof record !== 'object') return null;
  const summary = {
    status: record.status ?? null,
    startedAt: record.startedAt ?? null,
    endedAt: record.endedAt ?? null,
    heartbeat: record.heartbeat ?? null,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
  };
  const output = typeof record.output === 'string' ? record.output : '';
  if (output !== '') summary.output = output.length <= RUN_OUTPUT_TAIL ? output : output.slice(-RUN_OUTPUT_TAIL);
  if (Array.isArray(record.overlaps) && record.overlaps.length > 0) summary.overlaps = record.overlaps;
  if (record.lessons !== undefined) summary.lessons = record.lessons;
  return summary;
}

/** Attach the last-run summary to a card, keeping the raw record on disk. */
function withLastRun(repo, card) {
  if (card === null || typeof card !== 'object' || typeof card.id !== 'string') return card;
  return { ...card, lastRun: summarizeRun(readRunRecord(repo, card.id)) };
}

function jsonText(value) {
  return JSON.stringify(value, null, 2);
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config);
  // Probe PATH once at startup and cache the absolute paths; per-command PATH
  // lookups/npx fallbacks happen only when the binary is actually missing.
  const binStatus = resolveBins(resolved);
  const commands = createCommands({ ctx, config: resolved });
  const taskIndexCache = new TaskIndexCache({
    readSha: async (repo) => {
      const sha = (await commands.gitRead(repo, ['rev-parse', '--verify', 'refs/hive/v1/tasks'])).trim();
      return sha === '' ? null : sha;
    },
    load: (repo, options) => commands.list(repo, {}, options),
  });
  const readyCache = new TaskIndexCache({
    readSha: async (repo) => {
      const tasksSha = await taskIndexCache.readSha(repo);
      if (typeof tasksSha !== 'string' || tasksSha === '') return tasksSha;
      let modeSha = '';
      try {
        modeSha = String(await commands.gitRead(repo, ['rev-parse', '--verify', 'refs/hive/v1/mode'])).trim();
      } catch {
        modeSha = '';
      }
      let capSignature = '';
      try {
        capSignature = limits.rolesFor(repo).sort()
          .map((role) => role + '=' + String(limits.capFor(repo, role))).join(',');
      } catch {
        capSignature = '';
      }
      return readyCacheKey(tasksSha, modeSha, capSignature);
    },
    load: (repo, options) => runner.listReady(repo, options),
  });
  const limits = new RepoLimits({
    roleConcurrency: resolved.roleConcurrency,
    repoRoleConcurrency: resolved.repoRoleConcurrency,
    defaultRoleConcurrency: resolved.defaultRoleConcurrency,
  });
  const log = (level, ...args) => {
    const write = console[level];
    if (typeof write === 'function') write.call(console, '[hive-runner]', ...args);
    else console.warn('[hive-runner]', ...args);
  };
  // The panel registers one queen per repository (setQueenSession(sessionId, repo),
  // also via POST ?op=queen). Workers are parented only to that repo's queen; a
  // repository with no registered queen is unmanaged and never dispatches.
  // One-shot diagnostic: schema names visible to the queen agent (under PTC the
  // model sees only run_code, but tools.hive_* exist inside run_code).
  const queenTools = { names: [], sessionId: null, listedAt: null, error: null };
  /** Queen boundary violations observed by the tool guard (status observability). */
  const queenBoundary = { count: 0, last: null };
  /** Mechanical cross-repo rejections of queen hive_* calls. */
  const crossRepoBlocked = { count: 0, last: null };
  let parentProviderImpl;
  const runner = createRoundRunner({
    ctx,
    config: resolved,
    commands,
    limitFor: (repo, role) => limits.limitFor(repo, role),
    parentProvider: (explicit, repo) => parentProviderImpl(explicit, repo),
    modelCapability: (repo, card, parent, execOptions) => resolveWorkerModelCapability(repo, card, parent, execOptions),
    onAnomaly: (event) => recordAnomaly(event),
    // A finished worker or a settled card asks for a near-real-time checkpoint
    // check instead of waiting for the next patrol tick.
    onSettled: (event) => {
      if (checkpoint !== undefined) {
        void checkpoint.requestTick({ repo: event.repo }).catch((error) => log('warn', 'checkpoint event tick failed', error));
      }
    },
    log,
  });
  parentProviderImpl = async (explicit, repo) => {
    const sessionId = typeof repo === 'string' && repo !== ''
      ? supervisor.queenFor(repo)
      : (supervisor.queens()[0]?.sessionId ?? null);
    const agent = sessionId === null ? undefined : ctx.get('agents')?.get?.(sessionId);
    return { agent, source: 'queen', sessionId };
  };

  // Anomaly feed: supervision events for the queen, coalesced and delivered as
  // one digest. `patrol` is assigned after the supervisor exists.
  const anomalies = createAnomalyFeed({ max: resolved.anomalyMax });
  let anomalyRepoWarned = false;
  /** @type {ReturnType<typeof createPatrol> | undefined} */
  let patrol;
  /** @type {ReturnType<typeof createCheckpointController> | undefined} */
  let checkpoint;
  /** Per-repo set of currently-down services (patrol event/dedup state). */
  const serviceOutages = new Map();
  function recordAnomaly(event) {
    try {
      anomalies.push(event);
    } catch (error) {
      log('warn', 'anomaly push failed', error);
      return;
    }
    if (patrol !== undefined && resolved.notifyQueen) patrol.scheduleFlush();
  }

  /** Resolve the repository of the violating queen Session (header first). */
  function repoOfQueenViolation(violation) {
    if (typeof violation?.repo === 'string' && violation.repo !== '') return violation.repo;
    try {
      const agent = ctx.get('agents')?.get?.(violation?.sessionId);
      const headerCwd = agent?.session?.header?.cwd;
      if (typeof headerCwd === 'string' && headerCwd !== '') return headerCwd;
      const cwd = ctx.get('workingDirectory')?.get?.(agent?.session);
      if (typeof cwd === 'string' && cwd !== '') return cwd;
    } catch {
      // Observability must never affect the veto.
    }
    return null;
  }

  /** Record one blocked queen → subagent attempt: event + anomaly + counter. */
  function recordQueenBoundaryViolation(violation) {
    const last = recordQueenBoundaryAttempt(violation, {
      repo: repoOfQueenViolation(violation),
      state: queenBoundary,
      appendEvent: appendQueenBoundaryViolation,
      recordAnomaly,
      log,
    });
    if (last !== null) log('warn', 'queen boundary violation blocked:', violation.tool, 'session', violation.sessionId);
  }

  /** Resolve the effective cwd of a tool-calling Session for queen detection. */
  function resolveQueenBoundaryCwd(agent, session) {
    const headerCwd = session?.header?.cwd;
    if (typeof headerCwd === 'string' && headerCwd !== '') return headerCwd;
    try {
      const cwd = ctx.get('workingDirectory')?.get?.(session ?? agent?.session);
      if (typeof cwd === 'string' && cwd !== '') return cwd;
    } catch {
      // Fall through: without a cwd the Session cannot be recognized as queen.
    }
    return null;
  }

  /**
   * Event/CLI actor for one tool call: queen actions are `queen`, worker
   * completions `worker:<role>`, host-internal work `supervisor`.
   * @param {object} [exec]
   * @returns {string}
   */
  /** Whether a tool call comes from the registered/initialized queen Session. */
  function isQueenExec(exec) {
    const session = exec?.agent?.session;
    const sessionId = session?.id;
    try {
      if (typeof sessionId === 'string' && sessionId !== '' && supervisor.isQueenSession(sessionId)) return true;
    } catch {
      // Fall through to cwd-role detection.
    }
    try {
      const cwd = resolveQueenBoundaryCwd(exec?.agent, session);
      return typeof cwd === 'string' && cwd !== '' && hasQueenRole(cwd);
    } catch {
      return false;
    }
  }

  function actorFor(exec) {
    const session = exec?.agent?.session;
    const sessionId = session?.id;
    if (typeof sessionId === 'string' && sessionId !== '') {
      try {
        if (supervisor.isQueenSession(sessionId)) return 'queen';
      } catch {
        // Continue with cwd/worker detection.
      }
      const cwd = resolveQueenBoundaryCwd(exec?.agent, session);
      if (typeof cwd === 'string' && cwd !== '' && hasQueenRole(cwd)) return 'queen';
      try {
        const worker = supervisor.workerForSession(sessionId);
        if (worker !== null && typeof worker.role === 'string' && worker.role !== '') {
          return 'worker:' + worker.role;
        }
      } catch {
        // Fall through to the configured identity.
      }
    }
    return typeof resolved.agent === 'string' && resolved.agent !== '' ? resolved.agent : 'worker';
  }
  /** Idempotently register a cwd-recognized queen so the panel can show it. */
  function registerDetectedQueen(sessionId, cwd) {
    try {
      if (supervisor.queenFor(cwd) === sessionId) return;
      supervisor.setQueenSession(sessionId, cwd);
      log('info', 'auto-registered initialized queen session', sessionId, 'cwd', cwd);
    } catch (error) {
      log('warn', 'auto-registering detected queen failed', error);
    }
  }

  /**
   * One-shot diagnostic: list the tool schemas the queen agent actually sees.
   * Under the PTC preset the model-facing request only exposes run_code; this
   * listing proves whether hive_* definitions are bound inside run_code.
   * Logged once per registered queen Session and exposed in status.queenTools.
   * @param {string} sessionId
   */
  function inspectQueenTools(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    if (queenTools.sessionId === sessionId && queenTools.listedAt !== null) return;
    let agent;
    try {
      agent = ctx.get('agents')?.get?.(sessionId);
    } catch (error) {
      queenTools.error = 'queen-agent-lookup-failed';
      log('warn', 'queen tool listing: agent lookup failed', error);
      return;
    }
    if (agent === undefined) {
      queenTools.error = 'queen-agent-not-live';
      return;
    }
    try {
      const names = ctx.tools.schemas(agent).map((tool) => tool.name).sort();
      queenTools.names = names;
      queenTools.sessionId = sessionId;
      queenTools.listedAt = new Date().toISOString();
      queenTools.error = null;
      log('info', 'queen visible tools (' + names.length + '): ' + names.join(', '));
    } catch (error) {
      queenTools.error = 'schema-listing-failed: ' + (error instanceof Error ? error.message : String(error));
      log('warn', 'queen tool listing failed', error);
    }
  }
  // DSH tools.guard is evaluated after pre-execute policy/approval and before a
  // tool body; returning a denial makes the call fail without executing it.
  // Recognition is registration OR an ordinary initialized-repo Session; a
  // /queen off command event suppresses both paths.
  ctx.effect(() => ctx.tools.guard(createQueenBoundaryGuard({
    isRegisteredQueen: (sessionId) => supervisor.isQueenSession(sessionId),
    queenSessionIds: () => supervisor.queenSessionIds(),
    onViolation: recordQueenBoundaryViolation,
    onQueenDetected: registerDetectedQueen,
    resolveCwd: resolveQueenBoundaryCwd,
    // Authoritative worker registry (activeRuns, incl. reserved child ids).
    isWorkerSession: (sessionId) => supervisor.isWorkerSession(sessionId),
    log,
  })));

  const notifier = createQueenNotifier({
    ctx,
    resolveSessionId: (repo) => supervisor.queenFor(repo),
    log,
  });
  const planner = createPlanner({
    startPlanner: async ({ repo, goal, parent, signal }) => {
      const service = ctx.get('subagents');
      if (service === undefined || typeof service.startActivation !== 'function') {
        throw new Error('ctx.subagents is unavailable; the planner cannot start');
      }
      return service.startActivation({
        provider: resolved.provider,
        label: 'hive:planner',
        prompt: [{ type: 'text', text: plannerPrompt(repo, goal) }],
        cwd: repo,
        parent,
        delivery: 'caller',
        signal,
      });
    },
    deliver: (repo, body) => notifier.deliver(body, repo),
    outputOf: (outcome, fallback) => workerOutput(outcome, fallback),
    log,
  });
  // hive_ops uses the same sandboxed shell seam as the rest of the plugin.
  const opsRun = createShellRunner({ ctx, config: resolved });
  // Done cards must carry an arch_review event; the patrol audits the board and
  // turns a missing review into an arch-review-missing anomaly.
  const archReviewAudit = createArchReviewAudit({
    commands,
    feed: anomalies,
    graceMs: resolved.archReviewGraceMs,
    log,
  });

  /**
   * Host capability resolver for worker model/effort hints. The switch itself is
   * never hardcoded here: the session projection wins over the global setting,
   * and the host's authorized route list is enforced before anything is passed.
   */
  async function resolveWorkerModelCapability(repo, card, parent, execOptions = {}) {
    let allowedModels;
    let enabled = false;
    try {
      const session = parent?.session;
      const projections = ctx.get('sessionProjections');
      const policy = session !== undefined && typeof projections?.stateOf === 'function'
        ? projections.stateOf(session, 'subagentModelSelectionPolicy')
        : undefined;
      if (Array.isArray(policy)) {
        allowedModels = policy;
        enabled = policy.length > 0;
      } else {
        const service = ctx.get('subagentModelSelection');
        const current = typeof service?.current === 'function' ? service.current() : undefined;
        enabled = current?.enabled === true;
        if (enabled && Array.isArray(current.allowedModels)) allowedModels = current.allowedModels;
      }
    } catch (error) {
      return { enabled: false, gapReason: 'model-selection capability read failed: ' + String(error instanceof Error ? error.message : error) };
    }
    if (!enabled) return { enabled: false, gapReason: 'model-selection capability disabled' };
    if (!Array.isArray(allowedModels) || allowedModels.length === 0) {
      return { enabled: true, modelAllowed: false, gapReason: 'no authorized model routes for this session' };
    }
    const requestedModel = typeof card?.model === 'string' && card.model.trim() !== '' ? card.model.trim() : null;
    let route = null;
    if (requestedModel !== null) {
      const requestedProvider = typeof card?.provider === 'string' && card.provider.trim() !== '' ? card.provider.trim() : null;
      const candidates = allowedModels.filter((entry) => entry?.model === requestedModel
        && (requestedProvider === null || entry.provider === requestedProvider));
      if (candidates.length === 0) {
        return { enabled: true, modelAllowed: false, gapReason: 'model is not in the authorized model list' };
      }
      if (candidates.length > 1 && requestedProvider === null) {
        return { enabled: true, modelAllowed: false, gapReason: 'model is authorized by multiple providers; specify the task provider' };
      }
      route = { provider: candidates[0].provider, model: candidates[0].model };
    } else {
      try {
        const current = parent?.model?.current?.() ?? parent?.session?.requestHeader?.()?.config;
        if (current?.provider !== undefined && current?.model !== undefined) route = { provider: current.provider, model: current.model };
      } catch {
        route = null;
      }
    }
    const llm = ctx.get('llm');
    if (route === null) return { enabled: true, provider: null, model: null, allowedModels };
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') {
      return { enabled: false, gapReason: 'llm runtime is unavailable for effort validation' };
    }
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model, execOptions.signal);
      const supportedEfforts = Array.isArray(info?.reasoning?.efforts)
        ? info.reasoning.efforts.map((effort) => effort?.id).filter((id) => typeof id === 'string')
        : [];
      return {
        enabled: true,
        modelAllowed: true,
        provider: route.provider,
        model: requestedModel === null ? null : route.model,
        supportedEfforts,
        allowedModels,
      };
    } catch (error) {
      return { enabled: false, gapReason: 'model/effort resolution failed: ' + String(error instanceof Error ? error.message : error) };
    }
  }

  /** Cross-repo read-only subscriptions (created after the supervisor). */
  let watchController;
  const supervisor = new HiveSupervisor({
    repos: resolved.repos,
    paused: resolved.paused,
    intervalMs: resolved.intervalMs,
    idleBackoffMs: resolved.idleBackoffMs,
    maxConcurrentRepos: resolved.maxConcurrentRepos,
    maxConsecutiveFailures: resolved.maxConsecutiveFailures,
    roleConcurrency: resolved.roleConcurrency,
    repoRoleConcurrency: resolved.repoRoleConcurrency,
    defaultRoleConcurrency: resolved.defaultRoleConcurrency,
    limits,
    capacityRetryMs: resolved.capacityRetryMs,
    autoDiscover: resolved.autoDiscover,
    discoverIntervalMs: resolved.discoverIntervalMs,
    discover: resolved.autoDiscover
      ? () => discoverRepos({ roots: resolved.discoverRoots, depth: resolved.discoverDepth })
      : undefined,
    listReady: (repo, options = {}) => readyCache.get(repo, options),
    listAll: (repo, options = {}) => taskIndexCache.get(repo, options),
    recoverOrphans: runner.recoverOrphans,
    reconcileClaims: runner.reconcileClaims,
    runCard: runner.runCard,
    claimBatch: (repo, cards, options) => runner.claimCards(repo, cards, options),
    preflight: runner.preflight,
    activeRuns: (repo) => runner.activeRuns(repo),
    watches: (repo) => watchController?.status(repo) ?? [],
    // Distributed worker mode: each tick runs the configured `hive sync once`.
    syncOnce: (repo, options) => commands.syncOnce(repo, options),
    resolveQueenRepo: (sessionId) => {
      const agent = ctx.get('agents')?.get?.(sessionId);
      return resolveQueenBoundaryCwd(agent, agent?.session);
    },
    queenBoundary,
    queenTools: () => queenTools,
    bins: () => binStatus,
    digestStats: () => (typeof patrol?.stats === 'function' ? patrol.stats() : null),
    crossRepoBlocked: () => crossRepoBlocked,
    archReview: (repo, review) => recordArchReviewHost(repo, review),
    pauseWorkers: (repo, reason) => runner.pauseWorkers(repo, reason),
    abortWorker: (repo, cardId, reason) => runner.abortCard(repo, cardId, reason),
    claimAgent: resolved.agent,
    listClaimed: async (repo, options) => {
      const tasks = await taskIndexCache.get(repo, options);
      return tasks.filter((task) => task?.state === 'claimed');
    },
    readMode: (repo) => commands.mode(repo),
    onAnomaly: (event) => recordAnomaly(event),
    onGateChange: (event) => {
      if (checkpoint !== undefined) {
        void checkpoint.requestTick({ repo: event.repo }).catch((error) => log('warn', 'checkpoint gate tick failed', error));
      }
    },
    onQueenSession: (sessionId) => {
      inspectQueenTools(sessionId);
      if (patrol !== undefined) patrol.flushPending();
      if (checkpoint !== undefined) checkpoint.flushPending();
    },
    pendingAnomalies: () => anomalies.pendingCount(),
    pendingCheckpoints: () => (checkpoint === undefined ? 0 : checkpoint.pendingCount()),
    logger: console,
    debug: resolved.debug,
  });

  watchController = createWatchController({
    listRepos: () => supervisor.status().repos.map((entry) => entry.repo),
    readSnapshot: (targetRepo, ref, paths) => readTargetSnapshot(commands, targetRepo, ref, paths),
    appendEvent: (repo, event) => appendEvent(repo, event),
    addTask: (repo, task) => commands.add(repo, task, { agent: resolved.agent }),
    backoffMs: 5 * 60_000,
    log,
  });

  patrol = createPatrol({
    supervisor,
    feed: anomalies,
    notifier: resolved.notifyQueen ? notifier : undefined,
    intervalMs: resolved.patrolIntervalMs,
    debounceMs: resolved.anomalyDebounceMs,
    // Persist delivered digest signatures so a restart does not re-send the
    // same supervision digest; the file is host-level, not repository data.
    statePath: path.join(os.homedir(), '.dsh', 'hive-runner', 'supervision-state.json'),
    digestRateLimitMs: 10 * 60_000,
    isDormant: (repo) => checkpoint !== undefined && typeof checkpoint.isDormant === 'function' && checkpoint.isDormant(repo) === true,
    // Every patrol also audits done cards for a missing architecture review.
    watchTick: () => watchController.tick(),
    queenRepoFor: (repo) => {
      const sessionId = supervisor.queenFor(repo);
      return sessionId === null ? null : supervisor.queenRepoForSession(sessionId);
    },
    inspect: async () => {
      let repos = [];
      try {
        repos = supervisor.status().repos.map((entry) => entry.repo);
      } catch {
        return;
      }
      // Progress checkpoints first: an all-done board turns the repo dormant,
      // which silences the audits/digests below until a new task appears.
      try {
        await checkpoint.tick();
        checkpoint.flushPending();
      } catch (error) {
        log('warn', 'checkpoint tick failed', error);
      }
      for (const repo of repos) {
        if (typeof checkpoint.isDormant === 'function' && checkpoint.isDormant(repo) === true) continue;
        try {
          await archReviewAudit.audit(repo);
        } catch (error) {
          log('warn', 'arch review audit failed for ' + repo + ': ' + (error instanceof Error ? error.message : String(error)));
        }
        try {
          let outages = serviceOutages.get(repo);
          if (outages === undefined) {
            outages = new Set();
            serviceOutages.set(repo, outages);
          }
          await auditServices({ repo, commands, probe: probePort, state: outages, log });
        } catch (error) {
          log('warn', 'service audit failed for ' + repo + ': ' + (error instanceof Error ? error.message : String(error)));
        }
      }
      // Retry the one-shot tool listing if the panel registered before the agent
      // was live (status/queenTools then contains an error until this succeeds).
      for (const queen of supervisor.queens()) inspectQueenTools(queen.sessionId);
    },
    log,
  });

  checkpoint = createCheckpointController({
    supervisor,
    notifier: resolved.notifyQueen ? notifier : undefined,
    loadBoard: async (repo) => {
      const tasks = await commands.list(repo, {});
      let ready = null;
      try {
        ready = await commands.ready(repo, { limit: 500 });
      } catch {
        // Without a ready list only the idle-no-ready trigger is disabled; the
        // drained/all-done/gate triggers still work from the full board.
        ready = null;
      }
      return { tasks, ready };
    },
    loadEvents: (repo) => readEvents(repo, { limit: 100 }),
    queenForRepo: (repo) => supervisor.queenFor(repo),
    drainMs: resolved.checkpointDrainMs,
    idleMs: resolved.checkpointIdleMs,
    log,
  });

  // Cordis service + effect-owned timers: the supervisor and the queen patrol
  // follow the plugin's lifecycle (host composition), not any browser tab.
  ctx.provide('hiveSupervisor', supervisor);
  ctx.effect(() => {
    supervisor.start();
    patrol.start();
    return () => {
      patrol.stop();
      supervisor.stop();
    };
  });

  // Optional: the Web/desktop composition provides `connection`. In a headless
  // CLI composition without it the supervisor still runs and the tools work.
  ctx.inject(['connection'], (scope) => scope.connection.fetch.register(
    createHiveRunnerRoute(supervisor, { anomalies }),
  ));

  if (resolved.debug) {
    console.info('[hive-runner] repositories:', resolved.repos.length, 'autoDiscover:', resolved.autoDiscover);
  }

  /** Resolve the repository a tool call should act on. */
  function repoOf(args = {}) {
    if (args.repo === undefined || args.repo === null || args.repo === '') return resolved.cwd;
    const key = normalizeRepoKey(String(args.repo));
    if (supervisor.hasRepo(key) || key === resolved.cwd) return key;
    throw new Error(
      'repo ' + JSON.stringify(key) + ' is not a configured Hive repository; '
      + 'add it to config.repos or use the configured cwd ' + JSON.stringify(resolved.cwd),
    );
  }

  /**
   * Mechanical red line: a queen may call hive_* only for her own cwd repository.
   * Enforced before every tool body; an omitted repo defaults to the queen cwd.
   */
  const enforceQueenHiveScope = createQueenHiveScopeEnforcer({
    isQueenSession: (sessionId) => supervisor.isQueenSession(sessionId),
    resolveCwd: (agent, session) => resolveQueenBoundaryCwd(agent, session),
    hasQueenRole,
    isSuppressed: isQueenSuppressed,
    onBlocked: (info) => {
      crossRepoBlocked.count += 1;
      crossRepoBlocked.last = info;
    },
    log,
  });

  /** Register one model-facing tool whose result is rendered as one text block. */
  function registerTextTool({ name, description, parameters = {}, execute }) {
    ctx.tools.register(defineTool({
      name,
      description,
      parameters,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      execute: async (args = {}, exec = {}) => execute(enforceQueenHiveScope(name, parameters, args, exec), exec),
    }));
  }

  /** Run one manual round for a single repository (shared by hive_run_round/hive_ops). */
  async function runRoundForRepo(repo, args = {}, exec = {}) {
    const signal = exec?.signal;
    const session = exec?.agent?.session;
    if (supervisor.queenFor(repo) === null) {
      throw new Error('waiting: no-queen-session for ' + repo + ' — open the Hive panel and initialise that repository first');
    }
    runner.preflight(repo);
    const cards = await runner.listReady(repo, { signal, session });
    const gateResult = await supervisor.filterDispatchable(repo, cards, { signal });
    const dispatchable = gateResult.cards;
    const outcome = await drainQueue({
      queue: dispatchable.map((card) => ({ role: card.role, card, claimed: false })),
      roleNames: limits.rolesFor(repo, cards.map((card) => card.role)),
      limitFor: (role) => limits.limitFor(repo, role),
      runCard: (item) => runner.runCard({
        repo,
        card: item.card,
        claimed: item.claimed === true,
        signal,
        session,
        parent: exec?.agent,
        agent: args.agent,
        ttl: args.ttl,
      }),
      capacityRetryMs: resolved.capacityRetryMs,
      signal,
    });
    if (outcome.error !== undefined) throw outcome.error;
    return {
      repo,
      gate: gateResult.gate,
      results: outcome.results,
      state: outcome.state,
      queued: outcome.queue.length,
    };
  }
  const repoParameter = {
    type: 'string',
    description: 'Repository path. Default: the configured cwd.',
  };

  registerTextTool({
    name: 'hive_run_round',
    description:
      'Run one Hive round now in one repository: fetch every ready task and run task workers bounded by the '
      + 'effective per-role limits (config + <repo>/.hive/limits.json), verify the commit and the task acceptance, '
      + 'then record done or fail. DSH subagent capacity rejections stay queued and are retried, not dropped. '
      + 'Returns per-task results and per-role state as JSON. The resident supervisor runs these rounds on its own schedule.',
    parameters: {
      repo: repoParameter,
      ttl: { type: 'string', description: 'Claim TTL, for example 5m.' },
      agent: { type: 'string', description: 'Identity used for claims. Default: config.agent.' },
    },
    execute: async (args = {}, exec) => jsonText(await runRoundForRepo(repoOf(args), args, exec)),
  });

  registerTextTool({
    name: 'hive_tasks_ready',
    description: 'List the Hive tasks that are ready right now in one repository, best first.',
    parameters: {
      repo: repoParameter,
      role: { type: 'string', description: 'Filter by Hive role, for example coder or tester.' },
      limit: { type: 'number', description: 'Maximum number of tasks (default 200).' },
    },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const cards = await commands.ready(repo, {
        limit: args.limit ?? 200,
        role: args.role,
        signal: exec?.signal,
        session: exec?.agent?.session,
      });
      return jsonText(cards);
    },
  });

  registerTextTool({
    name: 'hive_plan',
    description:
      'Hand the human goal to the background 军师 (planner) and return immediately. Call it right after your one-sentence reply to the human. '
      + 'The planner reads the board/skills in its own subagent session, writes the task tree, then its summary comes back as a follow-up message you relay in plain language. '
      + 'Do not split tasks or wait for the planner yourself in the panel.',
    parameters: {
      repo: repoParameter,
      goal: { type: 'string', description: 'The human goal, verbatim.' },
    },
    execute: async (args = {}, exec = {}) => {
      const repo = repoOf(args);
      const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
      if (goal === '') throw new Error('hive_plan needs a goal');
      const session = exec?.agent?.session;
      const cwd = resolveQueenBoundaryCwd(exec?.agent, session);
      let queen = false;
      try {
        queen = supervisor.isQueenSession(session?.id)
          || (typeof cwd === 'string' && cwd !== '' && hasQueenRole(cwd));
      } catch {
        queen = false;
      }
      if (!queen) throw new Error('hive_plan 仅女王可用');
      if (exec?.agent === undefined) throw new Error('hive_plan needs the live queen agent');
      const result = await planner.plan({ repo, goal, parent: exec.agent });
      return jsonText(result);
    },
  });
  registerTextTool({
    name: 'hive_board',
    description: 'Show which agents are on the Hive board right now in one repository.',
    parameters: { repo: repoParameter },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const board = await commands.board(repo, { signal: exec?.signal, session: exec?.agent?.session });
      return jsonText(board);
    },
  });

  registerTextTool({
    name: 'hive_supervisor_status',
    description:
      'Show the resident Hive supervisor state: per-repository state (idle/running/backoff/paused), '
      + 'last round time, last error, in-flight workers, role limits, the pending queen anomaly count, '
      + 'and the gate pipeline (phase base|group|overall|released, releaseReady, reason). '
      + 'Same data as GET /api/hive-runner?op=status.',
    parameters: {},
    execute: async () => jsonText(supervisor.status()),
  });

  registerTextTool({
    name: 'hive_tasks',
    description:
      'Manage the Hive task tree without claiming tasks. action=list|show|add|edit|split|supersede|reopen|retry|rm. '
      + 'list/show return the task plus its last-run record (status, heartbeat, output tail, overlaps) for triage; '
      + 'add creates a task (title required; acceptance required unless draft=true; scope, after, priority, tags, reviewOf optional); '
      + 'edit partially updates a pending/failed task — title, role, priority, acceptance, scope, after, tags and the superseded flag (goal and draft cannot be edited; hive-tasks 1.9 requires pending/failed) — the queen adjusts the tree as the goal evolves; '
      + 'split atomically replaces a pending/failed task with at least two fine-grained tasks and marks the original superseded (replacedBy = first child); '
      + 'supersede marks a task (including a claimed/running one) as superseded without changing its state and requires a reason; '
      + 'reopen resets any task to pending with an attempt+1 and an optional reason; retry moves a failed task back to pending; '
      + 'rm deletes a task (the CLI refuses a claimed task — reopen or wait for the claim to expire first). '
      + 'TITLE RULE (enforced for add/edit/split tasks): write only the result itself — no repo/stage prefix and no number prefix; the id carries the number. Use 『实现背景音乐生成』, never 『ai/A5：实现背景音乐生成』. '
      + 'The queen uses these for ordering, splitting, goal evolution and remediation; workers alone claim and finish tasks.',
    parameters: {
      repo: repoParameter,
      action: {
        type: 'string',
        enum: ['list', 'show', 'add', 'edit', 'split', 'supersede', 'reopen', 'retry', 'rm'],
        description: 'What to do. list/show read; add/edit/split/supersede/reopen/retry/rm change the board.',
      },
      id: { type: 'string', description: 'Task id (show/edit/split/supersede/reopen/retry/rm).' },
      state: { type: 'string', enum: ['pending', 'claimed', 'done', 'failed'], description: 'list: state filter.' },
      limit: { type: 'number', description: 'list: page size (default 50, max 200).' },
      cursor: { type: 'string', description: 'list: opaque cursor from the previous list result; stable across board changes.' },
      role: { type: 'string', description: 'list/add/edit: role filter or new role for the task(s).' },
      title: { type: 'string', description: 'add/edit: task title — only the result itself; never a repo/stage prefix or number prefix (the id carries it), e.g. 实现背景音乐生成 not ai/A5：实现背景音乐生成.' },
      goal: { type: 'string', description: 'add: goal of the task (hive-tasks 1.9 edit cannot change it).' },
      scope: { type: 'array', items: { type: 'string' }, description: 'add/edit: paths or resource keys (edit replaces the list; the runner translates it to scope add/remove).' },
      after: { type: 'array', items: { type: 'string' }, description: 'add/edit: task ids that must be done first (edit replaces the list).' },
      priority: { type: 'number', description: 'add/edit: higher runs first (-1000..1000).' },
      tags: { type: 'array', items: { type: 'string' }, description: 'add: initial tags. edit: tags to add.' },
      removeTags: { type: 'array', items: { type: 'string' }, description: 'edit: tags to remove.' },
      clearScope: { type: 'boolean', description: 'edit: clear the scope list.' },
      clearAfter: { type: 'boolean', description: 'edit: clear the dependency list.' },
      acceptance: { type: 'string', description: 'add/edit: shell command/assertion that proves the task (required unless draft).' },
      reviewOf: { type: 'string', description: 'add: the task id this task reviews.' },
      draft: { type: 'boolean', description: 'add: create a draft (no acceptance needed, never dispatched). Not editable afterwards.' },
      superseded: { type: 'boolean', description: 'edit: mark/unmark superseded (superseded tasks are never dispatched).' },
      tasks: {
        type: 'array',
        items: { type: 'object', additionalProperties: true, description: 'New task: { title, role?, scope?, acceptance?, after? }' },
        description: 'split: at least two fine-grained replacement tasks; each inherits the parent scope/role/priority/tags/acceptance unless overridden.',
      },
      replacedBy: { type: 'string', description: 'supersede: the task id that replaces this one.' },
      reason: { type: 'string', description: 'reopen/split/supersede: why the task changes (supersede requires it).' },
    },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const options = { signal: exec?.signal, session: exec?.agent?.session, agent: actorFor(exec) };
      const action = String(args.action ?? '');
      if (action === 'list') {
        const cards = await commands.list(repo, { state: args.state, role: args.role }, options);
        if (args.limit !== undefined || args.cursor !== undefined) {
          const page = stablePage(cards, { limit: args.limit, cursor: args.cursor });
          return jsonText({
            items: page.items.map((card) => withLastRun(repo, card)),
            total: page.total,
            cursor: page.cursor,
            hasMore: page.hasMore,
          });
        }
        return jsonText(cards.map((card) => withLastRun(repo, card)));
      }
      if (action === 'show') {
        if (typeof args.id !== 'string') throw new Error('hive_tasks show needs an id');
        const card = await commands.show(repo, args.id, options);
        if (card === null || card === undefined) throw new Error('no such task: ' + args.id);
        return jsonText(withLastRun(repo, card));
      }
      if (action === 'add') {
        const card = await commands.add(repo, {
          title: args.title,
          role: args.role,
          scope: args.scope,
          after: args.after,
          priority: args.priority,
          goal: args.goal,
          acceptance: args.acceptance,
          tags: args.tags,
          reviewOf: args.reviewOf,
          draft: args.draft,
        }, options);
        supervisor.wake(repo);
        return jsonText({ ok: true, task: card });
      }
      if (action === 'edit') {
        if (typeof args.id !== 'string') throw new Error('hive_tasks edit needs an id');
        if (args.goal !== undefined && args.goal !== null && args.goal !== '') {
          throw new Error('hive-tasks 1.9 edit cannot change goal; split or recreate the task instead');
        }
        if (args.draft === true || args.draft === false) {
          throw new Error('hive-tasks 1.9 edit cannot change the draft flag; draft is set at creation');
        }
        const patch = {
          title: args.title,
          role: args.role,
          priority: args.priority,
          acceptance: args.acceptance,
          superseded: args.superseded,
          reason: args.reason,
        };
        // Scope is replace-style at the tool level: read the current card and
        // translate into the CLI's incremental --scope-add/--scope-remove.
        if (args.clearScope === true || Array.isArray(args.scope)) {
          const current = await commands.show(repo, args.id, options);
          if (current === null || current === undefined) throw new Error('no such task: ' + args.id);
          const before = Array.isArray(current.scope) ? current.scope : [];
          const desired = args.clearScope === true ? [] : args.scope;
          patch.scopeAdd = desired.filter((path) => !before.includes(path));
          patch.scopeRemove = before.filter((path) => !desired.includes(path));
        }
        if (args.clearAfter === true || Array.isArray(args.after)) {
          patch.afterSet = args.clearAfter === true ? [] : args.after;
        }
        const addTags = Array.isArray(args.tags) ? args.tags.map((tag) => '+' + String(tag).trim()) : [];
        const removeTags = Array.isArray(args.removeTags) ? args.removeTags.map((tag) => '-' + String(tag).trim()) : [];
        if (addTags.length > 0 || removeTags.length > 0) patch.tagMutations = [...addTags, ...removeTags];
        const card = await commands.edit(repo, args.id, patch, options);
        return jsonText({ ok: true, task: card });
      }
      if (action === 'split') {
        if (typeof args.id !== 'string') throw new Error('hive_tasks split needs an id');
        if (!Array.isArray(args.tasks ?? args.cards) || (args.tasks ?? args.cards).length < 2) {
          throw new Error('hive_tasks split needs tasks: at least two fine-grained task drafts');
        }
        const replacements = Array.isArray(args.tasks) ? args.tasks : args.cards;
        if (!Array.isArray(replacements) || replacements.length < 2) throw new Error('hive_tasks split needs tasks: at least two replacement tasks');
        return jsonText(await commands.split(repo, args.id, replacements, { reason: args.reason, ...options }));
      }
      if (action === 'supersede') {
        if (typeof args.id !== 'string') throw new Error('hive_tasks supersede needs an id');
        if (typeof args.reason !== 'string' || args.reason.trim() === '') {
          throw new Error('hive_tasks supersede needs a reason (the CLI requires it)');
        }
        if (runner.activeRuns(repo).some((run) => run.cardId === args.id)) {
          await runner.abortCardAndWait(repo, args.id, 'task superseded by queen');
        }
        return jsonText({
          ok: true,
          task: await commands.supersede(repo, args.id, { reason: args.reason, replacedBy: args.replacedBy }, options),
        });
      }
      if (action === 'reopen') {
        if (typeof args.id !== 'string') throw new Error('hive_tasks reopen needs an id');
        return jsonText({ ok: true, task: await commands.reopen(repo, args.id, { reason: args.reason }, options) });
      }
      if (action === 'retry') {
        if (typeof args.id !== 'string') throw new Error('hive_tasks retry needs an id');
        return jsonText({ ok: true, task: await commands.retry(repo, args.id, options) });
      }
      if (action === 'rm') {
        if (typeof args.id !== 'string') throw new Error('hive_tasks rm needs an id');
        if (runner.activeRuns(repo).some((run) => run.cardId === args.id)) {
          await runner.abortCardAndWait(repo, args.id, 'task removed by queen');
        }
        return jsonText({ ok: true, deleted: args.id, output: await commands.remove(repo, args.id, options) });
      }
      throw new Error('hive_tasks action must be one of list, show, add, edit, split, supersede, reopen, retry, rm');
    },
  });

  /**
   * Shared arch-review writer used by the hive_arch_review tool and the
   * host-side hiveSupervisor.recordArchReview() fallback. Appends the durable
   * event; never edits the task.
   * @param {string | undefined} repoArg
   * @param {{ card?: string, verdict?: string, findings?: string[], summary?: string }} review
   * @param {{ signal?: AbortSignal, agent?: object }} [exec]
   * @returns {Promise<object>} the appended event
   */
  async function recordArchReviewHost(repoArg, review = {}, exec = {}) {
    const repo = repoArg === undefined || repoArg === null || repoArg === ''
      ? resolved.cwd
      : normalizeRepoKey(String(repoArg));
    if (repo !== resolved.cwd && !supervisor.hasRepo(repo)) {
      throw new Error('repo ' + JSON.stringify(repo) + ' is not a configured Hive repository');
    }
    const cardId = typeof (review.task ?? review.card) === 'string' ? review.card.trim() : '';
    if (cardId === '') throw new Error('hive_arch_review needs task');
    const actor = typeof review.actor === 'string' && review.actor !== ''
      ? review.actor
      : (exec?.agent === undefined ? 'supervisor' : actorFor(exec));
    const card = await commands.show(repo, cardId, {
      signal: exec?.signal,
      session: exec?.agent?.session,
      agent: actor,
    });
    if (card === null || card === undefined) throw new Error('no such task: ' + cardId);
    if (card.state !== 'done') {
      throw new Error('architecture review runs after acceptance: task ' + card.id + ' is ' + card.state + ', not done');
    }
    return appendArchReview(repo, {
      card: card.id,
      verdict: review.verdict,
      findings: review.findings,
      summary: review.summary,
      actor,
    });
  }
  registerTextTool({
    name: 'hive_arch_review',
    description:
      'Record the queen architecture review of one accepted (done) task. Appends an arch_review event '
      + '{ task, verdict, findings } to .hive/events.jsonl — never edits the task. '
      + 'verdict=pass|reject; a reject needs at least one actionable finding naming the file and what to change. '
      + 'On reject, do not delete the task: reopen it with a reason and add one or more fine-grained fix tasks.',
    parameters: {
      repo: repoParameter,
      task: { type: 'string', description: 'Task id being reviewed (must be done).' },
      verdict: { type: 'string', enum: ['pass', 'reject'], description: 'Review verdict.' },
      findings: {
        type: 'array',
        items: { type: 'string' },
        description: 'Actionable findings: which file/module and what to change. Required for reject.',
      },
      summary: { type: 'string', description: 'One-line summary of the review.' },
    },
    execute: async (args = {}, exec) => {
      const event = await recordArchReviewHost(args.repo, { ...args, card: args.task ?? args.card }, exec);
      return jsonText({ ok: true, event });
    },
  });

  registerTextTool({
    name: 'hive_ops',
    description:
      'Queen-only operational actions inside one repository. action=status|pause|resume|limits|run-round|health|'
      + 'diagnose|test|typecheck|build|services. Only diagnose runs a command, restricted to git status/log/diff/show, ls, '
      + 'curl 127.0.0.1 and lsof (plus <repo>/.hive/ops.yaml extensions); test/typecheck/build run the fixed pnpm script. '
      + 'Source-changing commands and long-running dev/serve/watch are rejected. limits is human-only '
      + '(concurrency is set with hive_supervisor_control action=concurrency). Shell actions use a 120s timeout and '
      + '64 KiB output cap. Every action/denial appends a hive_ops event.',
    parameters: {
      repo: repoParameter,
      action: { type: 'string', enum: [...OPS_ACTIONS], description: 'Action to perform.' },
      args: { type: 'object', additionalProperties: true, description: 'diagnose: command/args; pause: {reason}; limits: human-only cap change; run-round: {agent,ttl}; services: none.' },
    },
    execute: async (args = {}, exec = {}) => {
      const session = exec?.agent?.session;
      const sessionId = session?.id;
      const cwd = resolveQueenBoundaryCwd(exec?.agent, session);
      let queen = false;
      try {
        queen = supervisor.isQueenSession(sessionId)
          || (typeof cwd === 'string' && cwd !== '' && hasQueenRole(cwd));
      } catch {
        queen = false;
      }
      if (!queen) throw new Error('hive_ops 仅女王可用');
      const actor = actorFor(exec);
      const repo = repoOf(args);
      const policy = loadOpsPolicy(repo);
      let plan;
      try {
        plan = planOpsAction(args.action, args.args, { repo, policy });
      } catch (error) {
        try { appendEvent(repo, opsDeniedEvent(repo, args.action, args.args, error, sessionId, actor)); } catch { /* primary error wins */ }
        throw error;
      }
      const appendHostEvent = (fields = {}) => {
        try {
          appendEvent(repo, {
            ts: new Date().toISOString(),
            actor,
            kind: 'hive_ops',
            action: plan.action,
            args: args.args ?? null,
            ok: true,
            ...fields,
          });
        } catch {
          // Audit failure must not mask the action result.
        }
      };
      try {
        if (plan.kind === 'shell') {
          const result = await runOpsCommand({
            repo,
            argv: plan.argv,
            action: plan.action,
            actor,
            validate: false,
            run: opsRun,
            session,
            signal: exec?.signal,
            policy,
          });
          return jsonText({ ok: true, action: plan.action, repo, ...result });
        }
        const data = plan.data ?? {};
        let result;
        if (plan.action === 'status') {
          const status = supervisor.status();
          result = { status: status.repos.find((entry) => entry.repo === repo) ?? null, queens: status.queens, waiting: status.waiting };
        } else if (plan.action === 'pause') {
          const reason = typeof data.reason === 'string' && data.reason !== '' ? data.reason : (plan.tokens.join(' ') || 'paused via hive_ops');
          result = supervisor.pause(repo, reason, { by: actor });
        } else if (plan.action === 'resume') {
          result = supervisor.resume(repo);
        } else if (plan.action === 'limits') {
          throw new Error('并发上限只能由人类设置；运行时并发请用 hive_supervisor_control action=concurrency');
        } else if (plan.action === 'health') {
          const status = supervisor.status();
          const entry = status.repos.find((item) => item.repo === repo) ?? null;
          result = {
            repo,
            state: entry?.state ?? null,
            gate: entry?.gate ?? null,
            mode: await commands.mode(repo),
            environmentError: entry?.environmentError ?? null,
            lastError: entry?.lastError ?? null,
            workers: Array.isArray(entry?.workers) ? entry.workers : [],
          };
        } else if (plan.action === 'run-round') {
          result = await runRoundForRepo(repo, data, exec);
        } else if (plan.action === 'services') {
          result = { services: await serviceStatus(repo, { probe: probePort }) };
        } else {
          throw new Error('unsupported hive_ops action: ' + String(plan.action));
        }
        appendHostEvent();
        return jsonText({ ok: true, action: plan.action, repo, ...result });
      } catch (error) {
        if (error?.opsEventRecorded !== true) {
          try { appendEvent(repo, opsDeniedEvent(repo, args.action, args.args, error, sessionId, actor)); } catch { /* primary error wins */ }
        }
        throw error;
      }
    },
  });
  registerTextTool({
    name: 'hive_events',
    description:
      'Read the tail of .hive/events.jsonl (newest first), optionally filtered by kind or task. '
      + 'Pass the returned afterKey as after on the next call to read only appended events; '
      + 'a reset=true result means the log was pruned/rewritten and the cursor was rebased. '
      + 'Use kind=arch_review to see which accepted tasks were reviewed and with what findings.',
    parameters: {
      repo: repoParameter,
      kind: { type: 'string', description: 'Filter by event kind, for example arch_review.' },
      task: { type: 'string', description: 'Filter by task id.' },
      after: { type: 'string', description: 'Opaque afterKey from a previous hive_events result; returns appended events only.' },
      limit: { type: 'number', description: 'Maximum number of events (default 50).' },
    },
    execute: async (args = {}) => {
      const repo = repoOf(args);
      return jsonText(readEventPage(repo, {
        kind: args.kind,
        task: args.task,
        limit: args.limit,
        after: args.after,
      }));
    },
  });

  registerTextTool({
    name: 'hive_lesson_add',
    description:
      'Record one Hive lesson in the shared consensus memory (hive lesson add). '
      + 'Write a lesson at the end of an episode; before planning, read them with hive_recall. '
      + 'status=hypothesis|confirmed|superseded; scope is a path glob or resource key.',
    parameters: {
      repo: repoParameter,
      text: { type: 'string', description: 'What was learned, in one or two sentences.' },
      scope: { type: 'string', description: 'Path glob or scope key the lesson applies to (default *).' },
      evidence: { type: 'string', description: 'A commit sha, task id, or command that proves it.' },
      status: { type: 'string', enum: ['hypothesis', 'confirmed', 'superseded'], description: 'Lesson confidence.' },
    },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const output = await commands.lessonAdd(repo, {
        text: args.text,
        scope: args.scope,
        evidence: args.evidence,
        status: args.status,
      }, { signal: exec?.signal, session: exec?.agent?.session, agent: actorFor(exec) });
      return jsonText({ ok: true, output });
    },
  });

  registerTextTool({
    name: 'hive_recall',
    description: 'Read the Hive lessons that apply to a path or query (hive recall --json).',
    parameters: {
      repo: repoParameter,
      query: { type: 'string', description: 'Path, glob or free-text query.' },
    },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      if (typeof args.query !== 'string' || args.query.trim() === '') throw new Error('hive_recall needs query');
      return jsonText(await commands.recall(repo, args.query, {
        signal: exec?.signal,
        session: exec?.agent?.session,
      }));
    },
  });

  registerTextTool({
    name: 'hive_roles',
    description:
      'Inspect or change Hive roles in .hive/roles.yaml: action=list|add|rm. '
      + 'add validates the name and writes .hive/roles/<name>.md; force=true updates an existing role. '
      + 'Role changes are configuration, not code — the queen may make them, but they are durable decisions worth a lesson.',
    parameters: {
      repo: repoParameter,
      action: { type: 'string', enum: ['list', 'add', 'rm'], description: 'list | add | rm.' },
      name: { type: 'string', description: 'Role name (add/rm), e.g. architect or reviewer.' },
      adapter: { type: 'string', enum: ['dsh', 'claude', 'codex'], description: 'add: coding host.' },
      model: { type: 'string', description: 'add: model id passed to the adapter.' },
      prompt: { type: 'string', description: 'add: contract file path.' },
      description: { type: 'string', description: 'add: replaces the ## Contract placeholder in the new role file.' },
      force: { type: 'boolean', description: 'add: update an existing role and rewrite its contract.' },
    },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const options = { signal: exec?.signal, session: exec?.agent?.session, agent: actorFor(exec) };
      const action = String(args.action ?? '');
      if (action === 'list') return jsonText(await commands.rolesList(repo, options));
      if (action === 'add') {
        return jsonText({
          ok: true,
          output: await commands.rolesAdd(repo, {
            name: args.name,
            adapter: args.adapter,
            model: args.model,
            prompt: args.prompt,
            description: args.description,
            force: args.force,
          }, options),
        });
      }
      if (action === 'rm') {
        if (typeof args.name !== 'string') throw new Error('hive_roles rm needs name');
        return jsonText({ ok: true, output: await commands.rolesRemove(repo, args.name, options) });
      }
      throw new Error('hive_roles action must be list, add or rm');
    },
  });

  registerTextTool({
    name: 'hive_supervisor_control',
    description:
      'Control the resident Hive supervisor in one repository: action=status|pause|resume|queen-off|limits|concurrency. '
      + 'queen-off idempotently clears the registered queen Session; the repository becomes unmanaged and stops delivering checkpoints/anomalies until it is registered again. '
      + 'pause/resume throttle dispatch for that repository; limits sets persistent per-role caps (human/panel only) '
      + '({ role: n }, 0 pauses the role) in <repo>/.hive/limits.json. Only explicitly passed roles are written; omitted roles keep their persisted values and defaults are never filled in. A queen Session sets runtime concurrency (1..cap, memory-only, no persistence) with action=concurrency; a queen limits/cap change is rejected. Panel/human limits write the persistent cap; a cap change resets that role runtime to the new cap. Status exposes cap/runtime/effective/difference. Every change appends limits_changed or concurrency_changed.',
    parameters: {
      repo: repoParameter,
      action: { type: 'string', enum: ['status', 'pause', 'resume', 'queen-off', 'limits', 'concurrency'], description: 'status | pause | resume | queen-off | limits | concurrency.' },
      reason: { type: 'string', description: 'pause: why dispatch is throttled.' },
      roleLimits: {
        type: 'object',
        // The host schema compiler only accepts a boolean here; values are
        // validated as integers in execute().
        additionalProperties: true,
        description: 'limits: cap role -> integer 0..999 (panel/human); concurrency: runtime role -> integer 1..cap (queen).',
      },
    },
    execute: async (args = {}, exec = {}) => {
      const action = String(args.action ?? '');
      if (action === 'status') return jsonText(supervisor.status());
      const repo = repoOf(args);
      const key = normalizeRepoKey(repo);
      if (!supervisor.hasRepo(key)) throw new Error('unknown repository ' + JSON.stringify(key));

      if (action === 'pause') return jsonText({ ok: true, repo: supervisor.pause(key, args.reason ?? 'paused by the queen', { by: 'queen' }) });
      if (action === 'resume') return jsonText({ ok: true, repo: supervisor.resume(key) });
      if (action === 'queen-off') return jsonText({ ok: true, ...supervisor.queenOff(key) });
      if (action === 'limits') {
        if (isQueenExec(exec)) throw new Error('并发上限只能由人类设置');
        const roleLimits = args.roleLimits;
        if (roleLimits === null || typeof roleLimits !== 'object' || Array.isArray(roleLimits)) {
          throw new Error('hive_supervisor_control limits needs roleLimits { role: n }');
        }
        return jsonText({ ok: true, repo: supervisor.setRoleLimits(key, roleLimits, {
          actor: actorFor(exec),
          caller: 'hive_supervisor_control',
          source: 'tool',
          args: { roleLimits },
        }) });
      }
      if (action === 'concurrency') {
        if (!isQueenExec(exec)) throw new Error('hive_supervisor_control concurrency 仅女王可用');
        const roleLimits = args.roleLimits;
        if (roleLimits === null || typeof roleLimits !== 'object' || Array.isArray(roleLimits)) {
          throw new Error('hive_supervisor_control concurrency needs roleLimits { role: n } with 1 <= n <= cap');
        }
        return jsonText({ ok: true, repo: supervisor.setRuntimeLimits(key, roleLimits, {
          actor: 'queen',
          caller: 'hive_supervisor_control',
          reason: typeof args.reason === 'string' ? args.reason : '',
          args: { roleLimits },
        }) });
      }
      throw new Error('hive_supervisor_control action must be status, pause, resume, queen-off, limits or concurrency');
    },
  });


  registerTextTool({
    name: 'hive_set_model',
    description:
      'Adjust the current queen session model selection: provider?, model?, reasoningEffort?. '
      + 'Only the calling queen session is affected; provider/model are required when changing routes. '
      + 'The live LLM runtime validates the route and its supported reasoning efforts. '
      + 'The selection is recorded for the next step (applies to new requests, not the current in-flight turn).',
    parameters: {
      provider: { type: 'string', description: 'LLM provider id when changing the route.' },
      model: { type: 'string', description: 'Model id within the provider; must be supplied with provider.' },
      reasoningEffort: { type: 'string', description: 'Reasoning effort id supported by the selected model.' },
    },
    execute: async (args = {}, exec = {}) => {
      if (!isQueenExec(exec)) throw new Error('hive_set_model 仅女王可用');
      const llm = ctx.get('llm');
      const result = await selectQueenModel({
        agent: exec?.agent,
        llm,
        provider: typeof args.provider === 'string' ? args.provider : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        reasoningEffort: typeof args.reasoningEffort === 'string' ? args.reasoningEffort : undefined,
        signal: exec?.signal,
      });
      return jsonText({ ok: true, ...result, note: '从下一步生效' });
    },
  });

  registerTextTool({
    name: 'hive_intervene',
    description:
      'Act on a stuck task and record the decision as a queen_intervention event { task, action, reason }. '
      + 'action=reopen|split|reassign|pause|abort|fail|guide|supersede|remove|rebuild|escalate. '
      + 'reopen writes the guidance into the task reason, which the next worker prompt carries verbatim — the main guidance channel. '
      + 'split atomically replaces a pending/failed task with at least two fine-grained tasks from the replacement tasks array and marks the original superseded; reassign creates tasks for another role and reopens the original. '
      + 'abort stops one live worker on request (the task is recorded failed with the reason); pause is the softer repository-level throttle. '
      + 'supersede marks a task — including a claimed/running one — as superseded without changing its state, so it is never dispatched again. '
      + 'remove deletes a task whose content has no value, recording its title/state/scope in the event first — a deleted task never disappears silently. '
      + 'rebuild deletes and recreates a task whose title/scope/acceptance/dependencies were wrong; the new tasks reference the old id in reason/after and the old id is recorded in the event. '
      + 'pause pauses dispatch for the repository (external dependency missing). fail only confirms a task a worker already failed (the queen never changes a task state). '
      + 'guide delivers a guidance message to a live worker Session (see hive_tasks show lastRun.sessionId). escalate records that a human decision is needed. '
      + 'A reason is mandatory. After more than ' + String(INTERVENTION_ESCALATE_AFTER) + ' interventions on one task the runner records a queen_escalation and raises the red-flag anomaly; a task may be rebuilt at most ' + String(REBUILD_LIMIT) + ' times.',
    parameters: {
      repo: repoParameter,
      action: {
        type: 'string',
        enum: ['reopen', 'split', 'reassign', 'pause', 'abort', 'fail', 'guide', 'supersede', 'remove', 'rebuild', 'escalate'],
        description: 'What the queen decides to do.',
      },
      task: { type: 'string', description: 'The stuck task id.' },
      reason: { type: 'string', description: 'Required: the diagnosis, the evidence, and the guidance for the next attempt or the decision.' },
      tasks: {
        type: 'array',
        items: { type: 'object', additionalProperties: true, description: 'New task: { title, acceptance, role?, scope?, after?, priority?, tags?, goal? }' },
        description: 'split/reassign/rebuild: fine-grained replacement tasks (acceptance required in each).',
      },
      role: { type: 'string', description: 'reassign: role for the replacement tasks when a task does not name one.' },
      sessionId: { type: 'string', description: 'guide: live worker Session id to deliver the guidance to.' },
    },
    execute: async (args = {}, exec) => {
      const repo = repoOf(args);
      const actor = actorFor(exec);
      const options = { signal: exec?.signal, session: exec?.agent?.session, agent: actor };
      const action = String(args.action ?? '');
      const cardId = typeof (args.task ?? args.card) === 'string' ? (args.task ?? args.card).trim() : '';
      if (cardId === '') throw new Error('hive_intervene needs task');
      if (typeof args.reason !== 'string' || args.reason.trim() === '') {
        throw new Error('hive_intervene needs reason: the diagnosis and the guidance');
      }
      const card = await commands.show(repo, cardId, options);
      if (card === null || card === undefined) throw new Error('no such task: ' + cardId);
      const eventsBefore = readEvents(repo, { limit: 500 });
      const newCards = [];
      let delivery;
      let removed = null;
      if (action === 'reopen') {
        await commands.reopen(repo, cardId, { reason: args.reason }, options);
      } else if (action === 'split') {
        if (!Array.isArray(args.tasks ?? args.cards) || (args.tasks ?? args.cards).length === 0) {
          throw new Error('split needs at least two fine-grained tasks: [{ title, acceptance, ... }, ...]');
        }
        const split = await commands.split(repo, cardId, args.tasks ?? args.cards, { reason: args.reason, ...options });
        const created = Array.isArray(split?.cards) ? split.cards : [];
        for (const entry of created) {
          const id = entry !== null && typeof entry === 'object' && typeof entry.id === 'string'
            ? entry.id
            : (typeof entry === 'string' ? entry : null);
          if (id !== null) newCards.push(id);
        }
      } else if (action === 'reassign' || action === 'rebuild') {
        if (action === 'rebuild' && (rebuildCounts(eventsBefore).get(cardId) ?? 0) >= REBUILD_LIMIT) {
          throw new Error('task ' + cardId + ' was already rebuilt ' + String(REBUILD_LIMIT) + ' times; escalate it to a human decision instead');
        }
        if (!Array.isArray(args.tasks ?? args.cards) || (args.tasks ?? args.cards).length === 0) {
          throw new Error(action + ' needs tasks: a non-empty array of { title, acceptance, ... }');
        }
        for (const draft of args.tasks ?? args.cards) {
          if (draft === null || typeof draft !== 'object') throw new Error(action + ' tasks must be objects');
          const created = await commands.add(repo, {
            title: draft.title,
            role: draft.role ?? (action === 'reassign' ? args.role : undefined),
            scope: draft.scope,
            after: draft.after,
            priority: draft.priority,
            goal: draft.goal,
            acceptance: draft.acceptance,
            tags: draft.tags,
          }, options);
          if (created !== null && typeof created === 'object' && typeof created.id === 'string') newCards.push(created.id);
        }
        removed = { title: card.title, state: card.state, scope: card.scope };
        if (action === 'rebuild') {
          await commands.remove(repo, cardId, options);
        } else {
          await commands.reopen(repo, cardId, {
            reason: args.reason + ' | replacement tasks: ' + newCards.join(', '),
          }, options);
        }
      } else if (action === 'remove') {
        removed = { title: card.title, state: card.state, scope: card.scope };
        // A claimed/live card must be aborted (and its worker gone) before the
        // delete, so no ownerless worker survives the removal.
        if (runner.activeRuns(repo).some((run) => run.cardId === cardId)) {
          await runner.abortCardAndWait(repo, cardId, args.reason ?? 'task removed by queen');
        }
        await commands.remove(repo, cardId, options);
      } else if (action === 'pause') {
        const key = normalizeRepoKey(repo);
        if (!supervisor.hasRepo(key)) throw new Error('unknown repository ' + JSON.stringify(key));
        supervisor.pause(key, args.reason);
      } else if (action === 'abort') {
        const result = runner.abortCard(repo, cardId, args.reason);
        if (result.aborted !== true) {
          throw new Error('no live worker for task ' + cardId + ' (it may already have finished; use reopen/supersede)');
        }
      } else if (action === 'supersede') {
        if (runner.activeRuns(repo).some((run) => run.cardId === cardId)) {
          await runner.abortCardAndWait(repo, cardId, 'task superseded by queen');
        }
        await commands.supersede(repo, cardId, { reason: args.reason }, options);
      } else if (action === 'fail') {
        if (card.state !== 'failed') {
          throw new Error(
            'hive_intervene fail only confirms a task a worker already failed; task ' + cardId + ' is ' + card.state
            + ' (the queen never transitions task states)',
          );
        }
      } else if (action === 'guide') {
        if (typeof args.sessionId !== 'string' || args.sessionId === '') {
          throw new Error('hive_intervene guide needs sessionId (see hive_tasks show lastRun.sessionId)');
        }
        const targetAgent = resolveAgent(ctx, args.sessionId);
        const targetCwd = resolveQueenBoundaryCwd(targetAgent, targetAgent?.session);
        if (typeof targetCwd !== 'string' || normalizeRepoKey(targetCwd) !== normalizeRepoKey(repo)) {
          throw new Error('女王只能操作自己所在的仓库');
        }
        delivery = deliverToSession({ ctx }, args.sessionId, '[hive queen guidance]' + NL + NL + args.reason, { prefer: 'steer' });
        if (delivery.delivered !== true) {
          throw new Error('cannot deliver guidance: ' + String(delivery.reason ?? 'unknown'));
        }
      } else if (action !== 'escalate') {
        throw new Error('hive_intervene action must be reopen, split, reassign, pause, abort, fail, guide, supersede, remove, rebuild or escalate');
      }
      const event = appendIntervention(repo, {
        card: cardId,
        action,
        reason: args.reason,
        newCards,
        removed,
        sessionId: args.sessionId,
        actor,
      });
      if (newCards.length > 0) supervisor.wake(repo);
      const events = readEvents(repo, { limit: 500 });
      const count = interventionCounts(events).get(cardId) ?? 1;
      let escalated = false;
      if (count > INTERVENTION_ESCALATE_AFTER && card.state !== 'done' && !escalatedCards(events).has(cardId)) {
        try {
          appendEscalation(repo, {
            card: cardId,
            reason: 'queen intervened ' + count + ' times without progress; needs a human decision (state ' + card.state + ')',
            interventions: count,
          });
          escalated = true;
        } catch (error) {
          log('warn', 'escalation write failed: ' + (error instanceof Error ? error.message : String(error)));
        }
        if (escalated) {
          anomalies.push({
            kind: ESCALATION_KIND,
            repo,
            cardId,
            role: typeof card.role === 'string' ? card.role : null,
            summary: 'task needs a human decision',
            detail: 'intervened ' + count + ' times: ' + args.reason,
          });
          if (resolved.notifyQueen) patrol.scheduleFlush();
        }
      }
      return jsonText({
        ok: true,
        action,
        card: cardId,
        event,
        newCards,
        interventions: count,
        escalated,
        delivery: delivery ?? null,
        ...(escalated
          ? { message: 'This task needs a human decision: more than ' + String(INTERVENTION_ESCALATE_AFTER) + ' interventions without progress. Report it to the human.' }
          : {}),
      });
    },
  });
  registerTextTool({
    name: 'hive_anomalies',
    description:
      'Read or acknowledge the supervisor anomaly digest queue. A queen session only sees its own repository unless an explicit repo is passed. action=list returns the pending items '
      + '(kind, repo, task, detail, count, deliveredAt); action=ack marks ids delivered; '
      + 'action=patrol runs one audit tick now (reports auto-paused repositories, stalled heartbeats, '
      + 'workers past their deadline) and returns the delivery result. The supervisor injects the same digest '
      + 'into the registered queen Session; entries stay pending while no queen Session is live.',
    parameters: {
      action: { type: 'string', enum: ['list', 'ack', 'patrol'], description: 'list | ack | patrol.' },
      repo: { type: 'string', description: 'Filter to one repository (queen sessions default to their own repository).' },
      ids: { type: 'array', items: { type: 'string' }, description: 'ack: anomaly ids to mark delivered.' },
      all: { type: 'boolean', description: 'list: include already delivered items.' },
      limit: { type: 'number', description: 'list: maximum entries.' },
    },
    execute: async (args = {}, exec = {}) => {
      const action = String(args.action ?? 'list');
      let filterRepo = typeof args.repo === 'string' && args.repo.trim() !== '' ? args.repo.trim() : undefined;
      if (filterRepo === undefined && isQueenExec(exec)) {
        const sessionId = exec?.agent?.session?.id;
        const queenRepo = supervisor.queenRepoForSession(sessionId);
        if (queenRepo !== null) filterRepo = queenRepo;
        else if (!anomalyRepoWarned) {
          anomalyRepoWarned = true;
          log('warn', 'queen anomaly repository unknown; keeping legacy cross-repo visibility');
        }
      }
      if (action === 'list') {
        return jsonText({
          pending: anomalies.pendingCount(filterRepo),
          items: anomalies.list({ pendingOnly: args.all !== true, limit: args.limit, repo: filterRepo }),
        });
      }
      if (action === 'ack') {
        if (!Array.isArray(args.ids) || args.ids.length === 0) throw new Error('hive_anomalies ack needs ids');
        return jsonText({ ok: true, changed: anomalies.markDelivered(args.ids, undefined, { repo: filterRepo }) });
      }
      if (action === 'patrol') return jsonText({ ok: true, ...(await patrol.patrol()) });
      throw new Error('hive_anomalies action must be list, ack or patrol');
    },
  });
}