/**
 * Deliver a queen-facing message through the live DSH Agent.
 *
 * A host plugin may inject user-role messages into a live Session through the
 * public `Agent` API (`followup`, `steer`, `inject`). The message is an ordinary
 * identified UserMessage: `{ id, role: 'user', content, source }`. Its source
 * kind is this plugin's name — the session log only requires a non-empty string
 * kind and consumers fall through unknown producers, so no DSH change is needed.
 *
 * Delivery policy:
 *   - `followup` — queue an ordinary next-turn prompt and wake the driver. This
 *     is what an anomaly digest wants: the queen should act even when idle;
 *   - `steer` — only if a future Agent lacks `followup`; consumed at the next
 *     step boundary of the running turn;
 *   - `inject` — last resort; context without waking (the next patrol retries).
 *
 * No live Session (panel closed, agent disposed, DSH headless): delivery reports
 * `no-live-queen-session` and the caller keeps the digest in the pending list.
 *
 * @module dsh-hive-runner/notify
 */
import { randomUUID } from 'node:crypto';

/** Message source kind recorded in the Session log. */
export const QUEEN_NOTICE_SOURCE = 'hive-runner';

/**
 * One identified user-role message. Mirrors `createUserMessage` from
 * `@deepseek-ai/dsh-llm` without importing the package (the runner must stay a
 * one-peer-dependency plugin): identity is a fresh UUID, content is one text
 * block, and the source kind marks the producer.
 * @param {string} body
 * @param {string} [source]
 * @returns {{ id: string, role: 'user', content: Array<{ type: 'text', text: string }>, source: { kind: string } }}
 */
export function createQueenMessage(body, source = QUEEN_NOTICE_SOURCE) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(body) }],
    source: { kind: typeof source === 'string' && source !== '' ? source : QUEEN_NOTICE_SOURCE },
  };
}

/** Resolve the live Agent for the registered queen Session, if any. */
export function resolveQueenAgent(ctx, queenSession) {
  const sessionId = queenSession?.sessionId;
  if (typeof sessionId !== 'string' || sessionId === '') return undefined;
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined;
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
    return agent === null ? undefined : agent;
  } catch {
    return undefined;
  }
}

/** Resolve one live Agent by Session id (worker guidance uses this too). */
export function resolveAgent(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined;
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined;
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined;
    return agent === null ? undefined : agent;
  } catch {
    return undefined;
  }
}

/**
 * Deliver one user-role message to an arbitrary live Session (worker guidance).
 * A running agent gets `steer` (next step boundary); an idle agent gets
 * `followup` (starts a turn). Falls back through the available inbox methods.
 * @param {{ ctx: object }} options
 * @param {string} sessionId
 * @param {string} body
 * @param {{ prefer?: 'steer' | 'followup' | 'inject' }} [delivery]
 * @returns {{ delivered: boolean, via?: string, reason?: string, error?: string }}
 */
export function deliverToSession({ ctx } = {}, sessionId, body, delivery = {}) {
  if (typeof body !== 'string' || body.trim() === '') return { delivered: false, reason: 'empty-message' };
  const agent = resolveAgent(ctx, sessionId);
  if (agent === undefined) return { delivered: false, reason: 'no-live-session' };
  const message = createQueenMessage(body);
  const prefer = delivery.prefer;
  const order = prefer === 'followup'
    ? ['followup', 'steer', 'inject']
    : prefer === 'inject'
      ? ['inject', 'followup', 'steer']
      : ['steer', 'followup', 'inject'];
  for (const method of order) {
    if (typeof agent[method] !== 'function') continue;
    try {
      agent[method](message);
      return { delivered: true, via: method };
    } catch (error) {
      return { delivered: false, reason: 'delivery-failed', error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { delivered: false, reason: 'no-inbox-api' };
}

/**
 * Create the delivery facade.
 * @param {{ ctx: object, queenSession?: { sessionId: string|null }, resolveSessionId?: (repo: string|undefined) => string|null, log?: (level: string, ...args: unknown[]) => void }} options
 * @returns {{ deliver: (body: string, repo?: string) => { delivered: boolean, via?: string, reason?: string }, hasLiveQueen: (repo?: string) => boolean }}
 */
export function createQueenNotifier({ ctx, queenSession, resolveSessionId, log = () => {} } = {}) {
  function sessionFor(repo) {
    if (typeof resolveSessionId === 'function') {
      const resolved = resolveSessionId(repo);
      return typeof resolved === 'string' && resolved !== '' ? resolved : null;
    }
    const legacy = queenSession?.sessionId;
    return typeof legacy === 'string' && legacy !== '' ? legacy : null;
  }
  const target = (repo) => {
    const sessionId = sessionFor(repo);
    return sessionId === null ? undefined : resolveAgent(ctx, sessionId);
  };

  function deliver(body, repo) {
    if (typeof body !== 'string' || body.trim() === '') {
      return { delivered: false, reason: 'empty-digest' };
    }
    const agent = target(repo);
    if (agent === undefined) return { delivered: false, reason: 'no-live-queen-session' };
    const message = createQueenMessage(body);
    try {
      if (typeof agent.followup === 'function') {
        agent.followup(message);
        return { delivered: true, via: 'followup' };
      }
      if (typeof agent.steer === 'function') {
        agent.steer(message);
        return { delivered: true, via: 'steer' };
      }
      if (typeof agent.inject === 'function') {
        agent.inject(message);
        return { delivered: true, via: 'inject' };
      }
      return { delivered: false, reason: 'no-inbox-api' };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log('warn', 'queen message delivery failed: ' + reason);
      return { delivered: false, reason: 'delivery-failed', error: reason };
    }
  }

  return {
    deliver,
    hasLiveQueen: (repo) => target(repo) !== undefined,
  };
}

export default createQueenNotifier;