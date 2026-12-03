/**
 * One Hive round for one repository: fetch every ready card and run one card
 * end to end.
 *
 * The default policy is one subagent per ready card (the number of workers
 * equals the current ready-task count). `roleConcurrency` is only an optional
 * operations cap; the real ceiling is DSH's `subagent.maxActiveSubagents` and
 * the model provider's rate limits. Capacity rejections are turned into
 * queueable work items by `lib/queue.js` instead of failing the round.
 *
 * All Hive/git commands go through the allowlisted `lib/commands.js` layer,
 * hence through `ctx.shell`. Card workers are DSH subagents, not processes.
 *
 * Merge-on-commit is mandatory: a drain preflights `<repo>/.git/hooks/pre-commit`
 * (missing hook = deferrable environment error, run `hive init`) and a card is
 * only recorded done when HEAD moved through that hook-equipped commit path.
 */
import { parseTtlMs, roleLimitForRepo } from './config.js';
import { HiveCommandError, tail } from './commands.js';
import { assertMergeOnCommitHook } from './hooks.js';
import { acquireHiveAgentEnv } from './host-env.js';
import { isCapacityError } from './queue.js';
import { writeRunRecord } from './runs.js';

/** A round-level failure. `hive/capacity` is retried from the queue. */
export class RoundError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'RoundError';
    this.code = code;
    this.deferrable = options.deferrable === true;
    if (options.capacity === true) this.capacity = true;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * Render the worker prompt for one card.
 * @param {object} card Hive task card
 * @param {Array<{ text: string, status?: string, scope?: string }>} [lessons] recalled hive lessons
 * @returns {string}
 */
export function renderPrompt(card, lessons = [], claimAgent) {
  const lines = [
    '# Task ' + card.id + ': ' + card.title,
    '',
    'You are working as: ' + (card.role || 'worker') + '.',
    '',
  ];
  if (card.goal) lines.push('## Goal', card.goal, '');
  if (card.scope && card.scope.length) {
    lines.push('## Scope (edit only these paths)');
    for (const entry of card.scope) lines.push('- ' + entry);
    lines.push('');
  }
  if (card.acceptance) lines.push('## Acceptance (the runner will run this)', '    ' + card.acceptance, '');
  if (card.reason) lines.push('## Previous attempt failed with', card.reason, '');
  lines.push('## Hive consensus rules (mandatory)');
  lines.push('1. At the start, run `hive guard <path...>` for every entry in the card scope (including `resource:` entries, which are leases, not files). It co-signs your leases and marks the board working.'
    + (claimAgent ? ' Use the same claim identity, for example `hive guard <path...> --agent ' + claimAgent + '`; a different identity would collide with your own leases.' : ''));
  lines.push('2. If `hive guard` exits 2, stop immediately and report the holder information (stderr) as the failure reason. NEVER bypass it: do not edit files outside the scope, do not `git checkout` files owned by someone else, and do not delete lease refs.');
  lines.push('3. Your claim already marks the board working with this task id; guard keeps it current.');
  lines.push('4. Before finishing, release your own leases (`hive release <scope...>`); done/fail normally release them, but verify nothing is left behind.');
  if (lessons.length > 0) {
    lines.push('5. The runner already ran `hive recall <scope>` for this card; the relevant experience is injected below. Only if you discover genuinely new knowledge, record it with `hive lesson add` (the `hive learn` path); do not write a lesson just to write one.');
  } else {
    lines.push('5. The runner already ran `hive recall <scope>`; if you discover genuinely new knowledge, record it with `hive lesson add` (the `hive learn` path); do not write a lesson just to write one.');
  }
  lines.push('');
  lines.push('## Commit rules (mandatory)');
  lines.push('0. Every command you run, especially `git commit`, MUST carry `HIVE_AGENT` in its environment: use the claim identity, for example `HIVE_AGENT=' + (claimAgent || '<claim identity>') + ' git commit -m "..."` or export it first. Never rely on the host environment being set.');
  lines.push('0b. If the pre-commit hook prints "HIVE_AGENT is not set" or "lease enforcement skipped", the commit is NOT protected: stop, do not treat the work as done, and report that line as an environment error.');
  lines.push('1. Commit with a plain `git commit`. The repository pre-commit hook runs merge-on-commit (moc) and performs a three-way merge automatically.');
  lines.push('2. NEVER bypass the hook: do not use `git commit --no-verify`, do not use `git commit --amend` to skip it, and do not use `git update-ref` or `git reset` to rewrite history that others already committed.');
  lines.push('3. If the hook reports merge conflicts, resolve them in place using the conflict markers, then commit again. Never discard the other side\'s changes.');
  lines.push('');
  if (lessons.length > 0) {
    lines.push('## Recalled experience (hive recall)');
    for (const lesson of lessons) {
      const status = lesson.status ? '[' + lesson.status + '] ' : '';
      lines.push('- ' + status + String(lesson.text ?? '').trim());
    }
    lines.push('');
  }
  lines.push('## How to finish');
  lines.push('1. Edit only the scope paths.');
  lines.push('2. Commit before you exit: the runner checks that HEAD moved through the hook.');
  lines.push('3. Do not run hive-tasks done; the runner records it.');
  return lines.join('\n');
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Hook output that means the commit skipped lease enforcement. */
export function hasHookEnvWarning(text) {
  return /HIVE_AGENT is not set|lease enforcement skipped/i.test(String(text ?? ''));
}

/** Text the worker produced (final assistant output plus provider diagnostic). */
function workerText(outcome) {
  const blocks = Array.isArray(outcome?.output) ? outcome.output : [];
  const text = blocks
    .filter((block) => block !== null && typeof block === 'object' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  return text + '\n' + String(outcome?.diagnostic ?? '');
}

/** Worker output for the last-run record, falling back to the card verdict. */
export function workerOutput(outcome, fallback = '') {
  const text = workerText(outcome);
  return text.trim() === '' ? String(fallback) : text;
}

/**
 * Bind the Hive round helpers to the DSH runtime and the Hive command layer.
 * @param {{ ctx: object, config: object, commands: object }} options
 */
export function createRoundRunner({
  ctx,
  config,
  commands,
  limitFor,
  checkHook = assertMergeOnCommitHook,
  writeRun = writeRunRecord,
  now = () => Date.now(),
  log = () => {},
}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') {
    throw new TypeError('createRoundRunner: ctx with ctx.get() is required');
  }
  if (commands === undefined || commands === null) throw new TypeError('createRoundRunner: commands are required');
  if (typeof writeRun !== 'function') throw new TypeError('createRoundRunner: writeRun must be a function');

  /** Record one last-run snapshot; observability failures never fail the card. */
  function recordRun(repo, record) {
    try {
      writeRun(repo, record);
    } catch {
      // The record file is a convenience for the panel, not part of the verdict.
    }
  }
  /** repo -> Map(cardId, active run descriptor) for the status endpoint. */
  const active = new Map();
  function registerActive(repo, run) {
    let runs = active.get(repo);
    if (runs === undefined) {
      runs = new Map();
      active.set(repo, runs);
    }
    runs.set(run.cardId, run);
  }
  function unregisterActive(repo, cardId) {
    const runs = active.get(repo);
    if (runs === undefined) return;
    runs.delete(cardId);
    if (runs.size === 0) active.delete(repo);
  }
  /** Snapshot of the workers currently running in one repository. */
  function activeRuns(repo) {
    const runs = active.get(repo);
    if (runs === undefined) return [];
    return [...runs.values()].map((run) => ({
      cardId: run.cardId,
      role: run.role,
      agent: run.agent,
      sessionId: run.sessionId ?? null,
      agentName: run.agentName ?? null,
      startedAt: run.startedAt,
      lastOutputAt: run.lastOutputAt ?? null,
      heartbeat: run.heartbeat ?? 'ok',
      claimDeadline: run.claimDeadline ?? null,
      timeoutAt: run.timeoutAt ?? null,
    }));
  }

  /** Effective live-worker cap for (repo, role). The plugin passes the persisted-limits store. */
  const capFor = typeof limitFor === 'function'
    ? limitFor
    : (repo, role) => roleLimitForRepo(config, repo, role);

  function subagents() {
    const service = ctx.get('subagents');
    if (service === undefined || service === null) {
      throw new RoundError('hive/no-subagents', 'ctx.subagents is unavailable; the Hive supervisor cannot start card subagents');
    }
    return service;
  }

  /**
   * Resolve the Agent that owns subagent runs. Prefer the caller's agent (tool
   * calls); otherwise the explicitly pinned session, then any live agent.
   */
  function resolveParent(explicit) {
    if (explicit !== undefined && explicit !== null) return explicit;
    const agents = ctx.get('agents');
    if (config.parentSession) {
      const pinned = typeof agents?.get === 'function' ? agents.get(config.parentSession) : undefined;
      if (pinned !== undefined) return pinned;
      throw new RoundError(
        'hive/no-parent-agent',
        'parentSession ' + JSON.stringify(config.parentSession) + ' is not live; open that session or remove parentSession',
        { deferrable: true },
      );
    }
    const live = typeof agents?.list === 'function' ? agents.list() : [];
    if (live.length > 0) return live[0];
    throw new RoundError(
      'hive/no-parent-agent',
      'no live DSH agent to parent Hive subagent runs; open a session or set parentSession (deferred, not counted as a failure)',
      { deferrable: true },
    );
  }

  function assertProvider(providerName) {
    const service = subagents();
    const provider = typeof service.getProvider === 'function' ? service.getProvider(providerName) : undefined;
    if (provider === undefined) {
      throw new RoundError('hive/no-provider', 'no subagent provider named ' + JSON.stringify(providerName) + ' is registered');
    }
    return service;
  }

  async function verify({ repo, before, card, agent, signal, session }) {
    const head = await commands.head(repo, { agent, signal, session });
    if (head === before) return { ok: false, reason: 'no commit produced' };
    // The commit must have landed through the merge-on-commit path: if the hook
    // vanished the commit may have bypassed it, so this is an environment error.
    checkHook(repo);
    if (card.acceptance) {
      const result = await commands.acceptance(repo, card.acceptance, { agent, signal, session });
      if (result.exitCode !== 0) {
        const detail = result.stderr.trim() !== '' ? result.stderr : result.stdout;
        return { ok: false, reason: 'acceptance failed: ' + tail(detail) };
      }
    }
    return { ok: true, head };
  }

  /** Scope entries of one card (files and `resource:` lease keys alike). */
  function scopeOf(card) {
    return Array.isArray(card.scope)
      ? card.scope.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
      : [];
  }

  /**
   * Recall lessons for the card scope. Best effort: a recall failure never
   * blocks the card (the runner already has the environment churn signal).
   */
  async function recallLessons(repo, scope, { agent, signal, session }) {
    const seen = new Map();
    for (const query of scope.slice(0, 3)) {
      try {
        const items = await commands.recall(repo, query, { agent, signal, session });
        for (const item of items) {
          if (item === null || typeof item !== 'object' || typeof item.text !== 'string') continue;
          seen.set(item.id ?? item.text, item);
        }
      } catch {
        // Lessons are advisory; continue without them.
      }
      if (seen.size >= 5) break;
    }
    return [...seen.values()].slice(0, 5);
  }

  /** Best-effort release of the leases we own for this card scope. */
  async function releaseScope(repo, scope, { signal, session, agent }) {
    if (scope.length === 0) return;
    try {
      await commands.release(repo, scope, { signal, session, agent });
    } catch {
      // done/fail already release leases; this is only orphan cleanup.
    }
  }

  /** Holder agent names parsed from `hive guard` denial stderr. */
  function deniedHolders(stderr) {
    const holders = new Set();
    const pattern = /([^\s]+)\s+holds it/g;
    for (const match of String(stderr ?? '').matchAll(pattern)) holders.add(match[1]);
    return [...holders];
  }

  /** Best-effort release of a claim when the worker could not run at all. */
  async function releaseClaim(repo, id, error, signal, session) {
    await commands.fail(repo, id, {
      reason: 'runner error: ' + tail(messageOf(error)),
      signal,
      session,
    }).catch(() => {});
  }

  async function executeCard({ repo, card, before, owner, agent, claimDeadline, signal, session }) {
    const id = card.id;
    const service = assertProvider(config.provider);
    const scope = scopeOf(card);
    const claimAgent = agent ?? config.agent;
    const cardTimeoutMs = config.cardTimeoutMs ?? 15 * 60_000;
    const heartbeatWarnMs = config.heartbeatWarnMs ?? 5 * 60_000;
    const heartbeatIntervalMs = config.heartbeatIntervalMs ?? 30_000;
    const leaseCheckMs = config.leaseCheckMs ?? 1_000;
    const startedAt = new Date(now()).toISOString();
    // One last-run record per card: write `running` when the attempt starts and
    // overwrite it with the terminal state before returning/raising. The record
    // carries the worker Session id as soon as the activation is accepted.
    const run = {
      cardId: id,
      agent: claimAgent,
      role: card.role,
      startedAt,
      lastOutputAt: startedAt,
      heartbeat: 'ok',
      endedAt: null,
      status: 'running',
      output: '',
      timeoutAt: new Date(now() + cardTimeoutMs).toISOString(),
      ...(Number.isFinite(claimDeadline) ? { claimDeadline: new Date(claimDeadline).toISOString() } : {}),
    };
    let runFinished = false;
    recordRun(repo, run);
    registerActive(repo, run);
    const finishRun = (status, patch = {}) => {
      runFinished = true;
      const endedAt = new Date(now()).toISOString();
      recordRun(repo, { ...run, ...patch, status, endedAt });
      run.endedAt = endedAt;
      run.status = status;
      unregisterActive(repo, id);
    };
    let activation;
    let releaseEnv = () => {};
    let timedOut = false;
    let leaseExpired = false;
    let settled = false;
    const controller = new AbortController();
    const workerSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    const abortWait = new Promise((resolve) => {
      if (controller.signal.aborted) resolve();
      else controller.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    let timeoutTimer;
    let leaseTimer;
    let heartbeatTimer;
    const clearMonitors = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (leaseTimer !== undefined) clearInterval(leaseTimer);
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      timeoutTimer = undefined;
      leaseTimer = undefined;
      heartbeatTimer = undefined;
    };
    const abortReason = () => (timedOut
      ? 'card timeout after ' + cardTimeoutMs + 'ms'
      : 'claim lease expired while the worker was running'
        + (Number.isFinite(claimDeadline) ? ' at ' + new Date(claimDeadline).toISOString() : ''));
    const failCard = async (reason, output = reason) => {
      await commands.fail(repo, id, { agent: claimAgent, reason, signal, session }).catch(() => {});
      finishRun('failed', { exitCode: 1, output });
      await releaseScope(repo, scope, { signal, session, agent: claimAgent });
      return { id, state: 'failed', reason };
    };
    try {
      // hive-consensus: co-sign the card's leases (guard) with the SAME identity
      // used for the claim. A different identity would collide with the claim's
      // own leases and deny itself.
      if (scope.length > 0) {
        const guard = await commands.guard(repo, scope, {
          agent: claimAgent,
          taskId: id,
          ttl: config.ttl,
          signal,
          session,
        });
        if (guard.exitCode === 2) {
          const holders = deniedHolders(guard.stderr);
          const selfHeld = holders.length > 0 && holders.every((holder) => holder === claimAgent);
          if (selfHeld) {
            // Our own earlier lease (for example after a retry): allow the card
            // and extend the leases instead of failing it.
            await commands.renew(repo, scope, { agent: claimAgent, ttl: config.ttl, signal, session }).catch(() => {});
          } else {
            const reason = 'guard denied: ' + tail(guard.stderr || guard.stdout || 'scope held by another agent');
            await commands.fail(repo, id, { agent: claimAgent, reason, signal, session });
            finishRun('failed', { exitCode: guard.exitCode, output: guard.stderr || guard.stdout });
            await releaseScope(repo, scope, { signal, session, agent: claimAgent });
            return { id, state: 'failed', reason };
          }
        } else if (guard.exitCode !== 0) {
          throw new RoundError(
            'hive/guard-failed',
            'hive guard exited ' + String(guard.exitCode) + ': ' + tail(guard.stderr || guard.stdout),
          );
        }
      }
      const lessons = scope.length > 0 ? await recallLessons(repo, scope, { agent: claimAgent, signal, session }) : [];
      // Workers run in-process; DSH's bash tool inherits ambient env. Inject the
      // claim identity while this worker is alive so its git commit passes the
      // hive pre-commit lease check ("HIVE_AGENT is not set" must never happen).
      releaseEnv = acquireHiveAgentEnv(claimAgent);
      // Hard per-card timeout: abort the worker at the deadline.
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        controller.abort();
        log('warn', 'card ' + id + ' in ' + repo + ' timed out after ' + cardTimeoutMs + 'ms');
      }, cardTimeoutMs);
      // Claim lease expiry: abort as soon as the claim TTL passes while in flight.
      if (Number.isFinite(claimDeadline)) {
        leaseTimer = setInterval(() => {
          if (settled || timedOut || leaseExpired) return;
          if (now() >= claimDeadline) {
            leaseExpired = true;
            controller.abort();
            log('warn', 'card ' + id + ' in ' + repo + ' claim lease expired while running');
          }
        }, leaseCheckMs);
      }
      activation = await Promise.race([
        service.startActivation({
          provider: config.provider,
          label: 'hive:' + id,
          prompt: [{ type: 'text', text: renderPrompt(card, lessons, claimAgent) }],
          cwd: repo,
          parent: owner,
          signal: workerSignal,
          delivery: 'caller',
        }),
        abortWait.then(() => null),
      ]);
      if (activation === null) {
        settled = true;
        clearMonitors();
        return await failCard(abortReason());
      }
      // Keep the worker's Session identity on the run record: the panel opens
      // that conversation exactly like one click in the header's subagent list.
      // A provider without an accepted child (none in practice) leaves it out.
      if (typeof activation.childId === 'string' && activation.childId !== '') run.sessionId = activation.childId;
      if (typeof activation.name === 'string' && activation.name !== '') run.agentName = activation.name;
      // Persist the still-running record as soon as the child is accepted, not only
      // at the terminal write: the panel must be able to open the worker chat while
      // the card is still in progress.
      if (run.sessionId !== undefined || run.agentName !== undefined) recordRun(repo, run);

      // Heartbeat: during the run, watch the repository HEAD as the observable
      // "output" signal. If it does not move for heartbeatWarnMs, mark the
      // worker as heartbeat=warn in the run record and in supervisor status.
      let lastHead = before;
      let heartbeatWarned = false;
      const heartbeatEvery = Math.max(1, Math.min(heartbeatIntervalMs, Math.max(1, Math.floor(heartbeatWarnMs / 2))));
      const checkHeartbeat = async () => {
        if (settled) return;
        try {
          const head = await commands.head(repo, { agent: claimAgent, signal, session });
          if (head !== lastHead) {
            lastHead = head;
            run.lastOutputAt = new Date(now()).toISOString();
            run.heartbeat = 'ok';
            heartbeatWarned = false;
            recordRun(repo, { ...run });
          }
        } catch {
          // Heartbeat checks are advisory; a failed HEAD probe is not a verdict.
        }
        if (settled || heartbeatWarned) return;
        const idle = now() - Date.parse(run.lastOutputAt);
        if (idle >= heartbeatWarnMs) {
          heartbeatWarned = true;
          run.heartbeat = 'warn';
          recordRun(repo, { ...run });
          log('warn', 'card ' + id + ' in ' + repo + ' produced no output for ' + idle + 'ms (heartbeat warn)');
        }
      };
      heartbeatTimer = setInterval(() => {
        void checkHeartbeat();
      }, heartbeatEvery);

      const outcome = await Promise.race([activation.result, abortWait.then(() => null)]);
      settled = true;
      clearMonitors();
      if (timedOut || leaseExpired) return await failCard(abortReason());
      if (outcome === null) {
        // Aborted before the provider settled: report it as a round failure and
        // let the supervisor decide (external cancellation/teardown).
        throw new RoundError('hive/round-aborted', 'worker activation was aborted before it settled');
      }
      if (outcome.stopReason === 'completed' && hasHookEnvWarning(workerText(outcome))) {
        // The worker reported that the hook skipped lease enforcement: the
        // commit did not pass the consensus check. Defer, do not mark it done.
        throw new RoundError(
          'hive/no-hive-agent-env',
          'pre-commit reported "HIVE_AGENT is not set": lease enforcement skipped; '
          + 'the environment injection did not reach the worker commit',
          { deferrable: true },
        );
      }
      if (outcome.stopReason !== 'completed') {
        const detail = outcome.diagnostic ? ': ' + tail(outcome.diagnostic) : '';
        const reason = 'subagent stopped: ' + outcome.stopReason + detail;
        await commands.fail(repo, id, { agent: claimAgent, reason, signal, session });
        finishRun('failed', { exitCode: 1, output: workerOutput(outcome, reason) });
        await releaseScope(repo, scope, { signal, session, agent: claimAgent });
        return { id, state: 'failed', reason };
      }
      const verdict = await verify({ repo, before, card, agent: claimAgent, signal, session });
      if (verdict.ok) {
        await commands.done(repo, id, { agent: claimAgent, sha: verdict.head, verdict: 'pass', signal, session });
        finishRun('done', { exitCode: 0, commit: verdict.head, output: workerOutput(outcome) });
        await releaseScope(repo, scope, { signal, session, agent: claimAgent });
        return { id, state: 'done', sha: verdict.head };
      }
      await commands.fail(repo, id, { agent: claimAgent, reason: verdict.reason, signal, session });
      finishRun('failed', { exitCode: 1, output: workerOutput(outcome, verdict.reason) });
      await releaseScope(repo, scope, { signal, session, agent: claimAgent });
      return { id, state: 'failed', reason: verdict.reason };
    } catch (error) {
      settled = true;
      clearMonitors();
      if (timedOut || leaseExpired) {
        return await failCard(abortReason(), messageOf(error) || abortReason());
      }
      if (!runFinished) finishRun('failed', { exitCode: 1, output: messageOf(error) });
      if (isCapacityError(error)) {
        // Capacity is a scheduling concern, not this card's failure: keep the
        // claimed item and let the dispatcher retry it.
        const capacity = new RoundError('hive/capacity', messageOf(error), { capacity: true });
        capacity.item = { role: card.role, card, claimed: true };
        throw capacity;
      }
      // Deferrable environment errors (missing merge-on-commit hook, no live
      // parent agent) are not the card's failure: leave the claim to expire /
      // retry later instead of recording a card failure.
      const environment = error?.deferrable === true
        || (typeof error?.code === 'string' && error.code.startsWith('hive/no-'));
      if (!environment) await releaseClaim(repo, id, error, signal, session);
      await releaseScope(repo, scope, { signal, session, agent: claimAgent });
      throw error instanceof RoundError
        ? error
        : environment
          ? error
          : new RoundError('hive/round-failed', messageOf(error), { cause: error });
    } finally {
      settled = true;
      clearMonitors();
      unregisterActive(repo, id);
      try {
        if (activation !== undefined) {
          await Promise.resolve(activation.dispose?.()).catch(() => {});
        }
      } finally {
        releaseEnv();
      }
    }
  }

  return {
    resolveParent,
    activeRuns,

    /**
     * Round-start environment check: the repository must be Hive-initialised
     * with the merge-on-commit pre-commit hook. Throws a deferrable error.
     * @param {string} repo
     */
    preflight(repo) {
      checkHook(repo);
    },

    /**
     * All ready cards in one repository. Roles configured with a 0 cap are
     * filtered out; otherwise every card becomes one work item.
     * @returns {Promise<object[]>}
     */
    async listReady(repo, { signal, session } = {}) {
      const cards = await commands.ready(repo, { signal, session });
      return cards.filter((card) => capFor(repo, card?.role) > 0);
    },

    /**
     * Run one card end to end. Fresh items are claimed here; retried items
     * arrive with `claimed: true` and reuse the claim if it survived the wait.
     * @param {{ repo: string, card: object, claimed?: boolean, signal?: AbortSignal, parent?: object, session?: object, agent?: string, ttl?: string }} request
     * @returns {Promise<object>} card result
     */
    async runCard({ repo, card, claimed = false, signal, parent, session, agent, ttl }) {
      if (typeof repo !== 'string' || repo === '') throw new TypeError('runCard: repo is required');
      if (card === null || typeof card !== 'object' || typeof card.id !== 'string' || card.id === '') {
        return { id: String(card?.id), state: 'skipped', reason: 'card has no id' };
      }
      const id = card.id;
      const owner = resolveParent(parent);
      let fresh = card;
      try {
        const shown = await commands.show(repo, id, { agent: agent ?? config.agent, signal, session });
        if (shown !== null && typeof shown === 'object') fresh = shown;
      } catch {
        // The ready snapshot is enough to render the prompt.
      }
      const agentId = agent ?? config.agent;
      const claimedUntil = fresh.claimedUntil === undefined || fresh.claimedUntil === null
        ? Infinity
        : Date.parse(fresh.claimedUntil);
      const claimValid = fresh.state === 'claimed'
        && fresh.owner === agentId
        && (Number.isNaN(claimedUntil) || claimedUntil > Date.now());
      const alreadyClaimed = claimed === true && claimValid;
      if (claimed === true && !alreadyClaimed && fresh.state === 'claimed' && fresh.owner !== agentId) {
        return { id, state: 'skipped', reason: 'claim held by ' + String(fresh.owner) };
      }

      const ttlMs = parseTtlMs(ttl ?? config.ttl);
      if (!alreadyClaimed) {
        const before = await commands.head(repo, { agent: agentId, signal, session });
        const claim = await commands.claim(repo, id, { signal, session, agent, ttl });
        if (claim.exitCode !== 0) {
          return { id, state: 'skipped', reason: tail(claim.stderr || claim.stdout) || 'claim rejected' };
        }
        return await executeCard({
          repo,
          card: fresh,
          before,
          owner,
          agent: agentId,
          claimDeadline: now() + ttlMs,
          signal,
          session,
        });
      }

      const before = await commands.head(repo, { agent: agentId, signal, session });
      const claimDeadline = Number.isFinite(claimedUntil) ? claimedUntil : now() + ttlMs;
      return await executeCard({ repo, card: fresh, before, owner, agent: agentId, claimDeadline, signal, session });
    },
  };
}

export { HiveCommandError };
