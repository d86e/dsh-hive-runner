import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SupervisorSession, SUPERVISOR_SESSION_TITLE } from '../lib/supervisor-session.js';

function makeCtx({ create, agent = { id: 'sup-session', session: { id: 'sup-session' } }, sessionTitle } = {}) {
  const created = [];
  const disposed = [];
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          async create(options) {
            if (create === undefined) return { agent, dispose: async () => { disposed.push(options.sessionId); } };
            return create(options);
          },
          get(id) { return id === agent?.session?.id || id === agent?.id ? agent : undefined; },
        };
      }
      if (name === 'sessionTitle') return sessionTitle;
      return undefined;
    },
  };
  return { ctx, created, disposed };
}

test('creates a dedicated titled Hive supervisor session and reuses it', async () => {
  const renames = [];
  let handleDisposed = false;
  const agent = { id: 'sup-1', session: { id: 'sup-1' } };
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          async create(options) {
            assert.equal(typeof options.sessionId, 'string');
            assert.equal(options.meta.cwd, '/repo');
            return { agent, dispose: async () => { handleDisposed = true; } };
          },
          get(id) { return id === 'sup-1' ? agent : undefined; },
        };
      }
      if (name === 'sessionTitle') {
        return { rename(session, title) { renames.push([session, title]); } };
      }
      return undefined;
    },
  };
  const supervisorSession = new SupervisorSession({ ctx, config: { cwd: '/repo' } });
  const first = await supervisorSession.ensure();
  assert.equal(first, agent);
  assert.deepEqual(supervisorSession.status(), {
    source: 'dedicated',
    sessionId: 'sup-1',
    title: SUPERVISOR_SESSION_TITLE,
    alive: true,
    error: null,
  });
  assert.deepEqual(renames, [[agent.session, SUPERVISOR_SESSION_TITLE]]);

  const second = await supervisorSession.ensure();
  assert.equal(second, agent, 'subsequent calls reuse the same Agent');
  assert.equal(renames.length, 1, 'the title is set once');

  await supervisorSession.dispose();
  assert.equal(handleDisposed, true);
  assert.equal(supervisorSession.status().source, 'fallback');
});

test('falls back (and retries later) when host session creation fails', async () => {
  let attempts = 0;
  let clock = 1_000;
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return {
          async create() {
            attempts += 1;
            throw new Error('session persistence unavailable');
          },
          get() { return undefined; },
        };
      }
      return undefined;
    },
  };
  const supervisorSession = new SupervisorSession({ ctx, retryMs: 5_000, now: () => clock });
  assert.equal(await supervisorSession.ensure(), undefined);
  assert.equal(attempts, 1);
  let status = supervisorSession.status();
  assert.equal(status.source, 'fallback');
  assert.equal(status.sessionId, null);
  assert.match(status.error, /persistence unavailable/);

  // Inside the retry window: no hammering.
  assert.equal(await supervisorSession.ensure(), undefined);
  assert.equal(attempts, 1);
  clock += 5_000;
  assert.equal(await supervisorSession.ensure(), undefined);
  assert.equal(attempts, 2);
});

test('missing agents service is a fallback, not a throw', async () => {
  const ctx = { get() { return undefined; } };
  const supervisorSession = new SupervisorSession({ ctx });
  assert.equal(await supervisorSession.ensure(), undefined);
  const status = supervisorSession.status();
  assert.equal(status.source, 'fallback');
  assert.match(status.error, /agents\.create is unavailable/);
});
test('a disposed dedicated session is reported degraded and recreated on ensure', async () => {
  let created = 0;
  let liveAgent = { id: 'sup-1', session: { id: 'sup-1' } };
  const ctx = {
    get(name) {
      if (name !== 'agents') return undefined;
      return {
        async create() {
          created += 1;
          liveAgent = { id: 'sup-' + created, session: { id: 'sup-' + created } };
          return { agent: liveAgent, dispose: async () => {} };
        },
        get(id) { return liveAgent !== undefined && id === liveAgent.session.id ? liveAgent : undefined; },
      };
    },
  };
  const supervisorSession = new SupervisorSession({ ctx });
  await supervisorSession.ensure();
  assert.equal(supervisorSession.status().source, 'dedicated');

  // The host disposed the dedicated agent behind our back.
  liveAgent = undefined;
  const degraded = supervisorSession.status();
  assert.equal(degraded.source, 'degraded');
  assert.equal(degraded.alive, false);
  assert.match(degraded.error, /no longer live/);

  const recreated = await supervisorSession.ensure();
  assert.ok(recreated !== undefined);
  assert.equal(created, 2, 'a dead dedicated session is recreated');
  assert.equal(supervisorSession.status().source, 'dedicated');
  assert.equal(supervisorSession.status().alive, true);
});
