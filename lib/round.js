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
 */
import { roleLimitForRepo } from './config.js';
import { HiveCommandError, tail } from './commands.js';
import { isCapacityError } from './queue.js';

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
 * @returns {string}
 */
export function renderPrompt(card) {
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
  lines.push('## How to finish');
  lines.push('1. Edit only the scope paths.');
  lines.push('2. Commit before you exit: the runner checks that HEAD moved.');
  lines.push('3. Do not run hive-tasks done; the runner records it.');
  return lines.join('\n');
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Bind the Hive round helpers to the DSH runtime and the Hive command layer.
 * @param {{ ctx: object, config: object, commands: object }} options
 */
export function createRoundRunner({ ctx, config, commands, limitFor }) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.get !== 'function') {
    throw new TypeError('createRoundRunner: ctx with ctx.get() is required');
  }
  if (commands === undefined || commands === null) throw new TypeError('createRoundRunner: commands are required');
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

  async function verify({ repo, before, card, signal, session }) {
    const head = await commands.head(repo, { signal, session });
    if (head === before) return { ok: false, reason: 'no commit produced' };
    if (card.acceptance) {
      const result = await commands.acceptance(repo, card.acceptance, { signal, session });
      if (result.exitCode !== 0) {
        const detail = result.stderr.trim() !== '' ? result.stderr : result.stdout;
        return { ok: false, reason: 'acceptance failed: ' + tail(detail) };
      }
    }
    return { ok: true, head };
  }

  /** Best-effort release of a claim when the worker could not run at all. */
  async function releaseClaim(repo, id, error, signal, session) {
    await commands.fail(repo, id, {
      reason: 'runner error: ' + tail(messageOf(error)),
      signal,
      session,
    }).catch(() => {});
  }

  async function executeCard({ repo, card, before, owner, signal, session }) {
    const id = card.id;
    const service = assertProvider(config.provider);
    let activation;
    try {
      activation = await service.startActivation({
        provider: config.provider,
        label: 'hive:' + id,
        prompt: [{ type: 'text', text: renderPrompt(card) }],
        cwd: repo,
        parent: owner,
        signal,
        delivery: 'caller',
      });
      const outcome = await activation.result;
      if (outcome.stopReason !== 'completed') {
        const detail = outcome.diagnostic ? ': ' + tail(outcome.diagnostic) : '';
        const reason = 'subagent stopped: ' + outcome.stopReason + detail;
        await commands.fail(repo, id, { reason, signal, session });
        return { id, state: 'failed', reason };
      }
      const verdict = await verify({ repo, before, card, signal, session });
      if (verdict.ok) {
        await commands.done(repo, id, { sha: verdict.head, verdict: 'pass', signal, session });
        return { id, state: 'done', sha: verdict.head };
      }
      await commands.fail(repo, id, { reason: verdict.reason, signal, session });
      return { id, state: 'failed', reason: verdict.reason };
    } catch (error) {
      if (isCapacityError(error)) {
        // Capacity is a scheduling concern, not this card's failure: keep the
        // claimed item and let the dispatcher retry it.
        const capacity = new RoundError('hive/capacity', messageOf(error), { capacity: true });
        capacity.item = { role: card.role, card, claimed: true };
        throw capacity;
      }
      await releaseClaim(repo, id, error, signal, session);
      throw error instanceof RoundError
        ? error
        : new RoundError('hive/round-failed', messageOf(error), { cause: error });
    } finally {
      if (activation !== undefined) {
        await Promise.resolve(activation.dispose?.()).catch(() => {});
      }
    }
  }

  return {
    resolveParent,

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
        const shown = await commands.show(repo, id, { signal, session });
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

      if (!alreadyClaimed) {
        const before = await commands.head(repo, { signal, session });
        const claim = await commands.claim(repo, id, { signal, session, agent, ttl });
        if (claim.exitCode !== 0) {
          return { id, state: 'skipped', reason: tail(claim.stderr || claim.stdout) || 'claim rejected' };
        }
        return await executeCard({ repo, card: fresh, before, owner, signal, session });
      }

      const before = await commands.head(repo, { signal, session });
      return await executeCard({ repo, card: fresh, before, owner, signal, session });
    },
  };
}

export { HiveCommandError };
