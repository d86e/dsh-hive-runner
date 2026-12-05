/**
 * Same-origin observability/control route for the supervisor.
 *
 * Registered through Connection's exact Fetch route, so it shares the DSH web
 * server's cookie authentication and needs no extra port or HTTP server
 * (RESEARCH.md §3.2). JSON in, JSON out.
 *
 *   GET  /api/hive-runner?op=status
 *   GET  /api/hive-runner?op=pending          undelivered queen anomalies
 *   POST /api/hive-runner?op=ack     { ids }  mark anomalies as delivered
 *   POST /api/hive-runner?op=pause   { repo }
 *   POST /api/hive-runner?op=resume  { repo }
 *   POST /api/hive-runner?op=limits  { repo, roleLimits: { role: number } }
 *   POST /api/hive-runner?op=queen   { sessionId, repo }
 */
import { normalizeRepoKey } from './config.js';
import { UnknownRepoError } from './supervisor.js';

/** Exact same-origin path owned by this plugin. */
export const HIVE_RUNNER_PATH = '/api/hive-runner';

function json(value, status = 200) {
  return Response.json(value, { status });
}

function failure(op, code, message, status) {
  return json({ ok: false, op, error: { code, message } }, status);
}

async function readPayload(request) {
  if (request.method !== 'POST' && request.method !== 'PUT' && request.method !== 'PATCH') return {};
  try {
    const text = await request.text();
    if (text.trim() === '') return {};
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * Handle one request against a supervisor instance.
 * @param {Request} request
 * @param {import('./supervisor.js').HiveSupervisor} supervisor
 * @param {{ list: Function, pendingCount: Function, markDelivered: Function }} [anomalies] anomaly feed (optional)
 * @returns {Promise<Response>}
 */
export async function handleHiveRunnerRequest(request, supervisor, anomalies) {
  const url = new URL(request.url);
  const payload = await readPayload(request);
  const op = url.searchParams.get('op')
    ?? (typeof payload.op === 'string' ? payload.op : null)
    ?? (typeof payload.action === 'string' ? payload.action : null);
  const repo = typeof payload.repo === 'string'
    ? payload.repo
    : (typeof payload.repoPath === 'string'
      ? payload.repoPath
      : (typeof payload.cwd === 'string' ? payload.cwd : url.searchParams.get('repo')));

  if (op === 'status') {
    return json({ ok: true, op: 'status', ...supervisor.status() });
  }
  if (op === 'pending') {
    const pendingOnly = url.searchParams.get('all') !== '1';
    let items = [];
    let count = 0;
    try {
      items = anomalies === undefined ? [] : anomalies.list({ pendingOnly });
      count = anomalies === undefined ? 0 : anomalies.pendingCount();
    } catch {
      items = [];
      count = 0;
    }
    return json({ ok: true, op: 'pending', count, items });
  }
  if (op === 'ack') {
    if (request.method !== 'POST') {
      return failure(op, 'hive/method-not-allowed', 'op=ack requires POST', 405);
    }
    const ids = Array.isArray(payload.ids) ? payload.ids.filter((id) => typeof id === 'string' && id !== '') : [];
    if (ids.length === 0) {
      return failure(op, 'hive/missing-ids', 'ids is required (JSON array of anomaly ids)', 400);
    }
    let changed = 0;
    try {
      changed = anomalies === undefined ? 0 : anomalies.markDelivered(ids);
    } catch {
      changed = 0;
    }
    return json({ ok: true, op: 'ack', changed });
  }
  if (op === 'pause' || op === 'resume' || op === 'freeze' || op === 'unfreeze') {
    const pause = op === 'pause' || op === 'freeze';
    if (typeof repo !== 'string' || repo.trim() === '') {
      return failure(op, 'hive/missing-repo', 'repo is required (query parameter or JSON body field)', 400);
    }
    let key;
    try {
      key = normalizeRepoKey(repo);
    } catch {
      return failure(op, 'hive/invalid-repo', 'repo must be a non-empty path', 400);
    }
    if (!supervisor.hasRepo(key)) {
      return failure(op, 'hive/unknown-repo', 'unknown repository ' + JSON.stringify(key), 404);
    }
    try {
      const snapshot = pause
        ? supervisor.pause(key, payload.reason, { by: typeof payload.actor === 'string' && payload.actor !== '' ? payload.actor : 'panel' })
        : supervisor.resume(key);
      return json({ ok: true, op, repo: snapshot });
    } catch (error) {
      if (error instanceof UnknownRepoError) {
        return failure(op, error.code, error.message, 404);
      }
      return failure(op, 'hive/internal', error instanceof Error ? error.message : String(error), 500);
    }
  }
  if (op === 'queen-off' || op === 'queenOff' || op === 'queen_off') {
    if (request.method !== 'POST') {
      return failure(op, 'hive/method-not-allowed', 'op=queen-off requires POST', 405);
    }
    if (typeof repo !== 'string' || repo.trim() === '') {
      return failure(op, 'hive/missing-repo', 'repo is required (JSON body field)', 400);
    }
    let key;
    try {
      key = normalizeRepoKey(repo);
    } catch (error) {
      return failure(op, 'hive/invalid-repo', error instanceof Error ? error.message : String(error), 400);
    }
    if (!supervisor.hasRepo(key)) {
      return failure(op, 'hive/unknown-repo', 'unknown repository ' + JSON.stringify(key), 404);
    }
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : null;
    return json({ ok: true, op: 'queen-off', ...supervisor.queenOff(key, sessionId) });
  }
  if (op === 'queen') {
    if (request.method !== 'POST') {
      return failure(op, 'hive/method-not-allowed', 'op=queen requires POST', 405);
    }
    const sessionId = typeof payload.sessionId === 'string'
      ? payload.sessionId
      : url.searchParams.get('sessionId');
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return failure(op, 'hive/missing-session-id', 'sessionId is required (JSON body field)', 400);
    }
    const explicitRepo = typeof payload.repo === 'string'
      ? payload.repo
      : url.searchParams.get('repo');
    let repo = typeof explicitRepo === 'string' && explicitRepo.trim() !== '' ? explicitRepo.trim() : null;
    if (repo === null) {
      // Single-repository deployments keep the old payload shape; multi-repo
      // callers must name the repository they are registering the queen for.
      try {
        const status = supervisor.status();
        if (Array.isArray(status?.repos) && status.repos.length === 1) repo = status.repos[0].repo;
      } catch {
        repo = null;
      }
    }
    if (repo === null) {
      return failure(op, 'hive/missing-repo', 'repo is required with sessionId when more than one repository is configured', 400);
    }
    try {
      return json({ ok: true, op: 'queen', ...supervisor.setQueenSession(sessionId, repo) });
    } catch (error) {
      return failure(op, 'hive/invalid-session-id', error instanceof Error ? error.message : String(error), 400);
    }
  }
  if (op === 'limits') {
    if (request.method !== 'POST') {
      return failure(op, 'hive/method-not-allowed', 'op=limits requires POST', 405);
    }
    if (typeof repo !== 'string' || repo.trim() === '') {
      return failure(op, 'hive/missing-repo', 'repo is required (JSON body field)', 400);
    }
    const roleLimits = payload.roleLimits;
    if (roleLimits === null || typeof roleLimits !== 'object' || Array.isArray(roleLimits)) {
      return failure(op, 'hive/invalid-role-limits', 'roleLimits must be an object of role -> integer in 0..999', 400);
    }
    let key;
    try {
      key = normalizeRepoKey(repo);
    } catch {
      return failure(op, 'hive/invalid-repo', 'repo must be a non-empty path', 400);
    }
    if (!supervisor.hasRepo(key)) {
      return failure(op, 'hive/unknown-repo', 'unknown repository ' + JSON.stringify(key), 404);
    }
    try {
      const snapshot = supervisor.setRoleLimits(key, roleLimits, {
        actor: typeof payload.actor === 'string' && payload.actor !== '' ? payload.actor : 'panel',
        caller: 'http:op=limits',
        source: 'panel',
        args: { roleLimits },
      });
      return json({ ok: true, op, repo: snapshot });
    } catch (error) {
      if (error instanceof UnknownRepoError) return failure(op, error.code, error.message, 404);
      if (error instanceof TypeError) return failure(op, 'hive/invalid-role-limits', error.message, 400);
      return failure(op, 'hive/internal', error instanceof Error ? error.message : String(error), 500);
    }
  }
  return failure(
    op,
    'hive/unknown-op',
    'unknown op ' + JSON.stringify(op) + '; use status, pending, ack, queen, pause, resume or limits',
    400,
  );
}

/**
 * Build the Connection Fetch route descriptor.
 * @param {import('./supervisor.js').HiveSupervisor} supervisor
 * @param {{ anomalies?: object }} [options]
 */
export function createHiveRunnerRoute(supervisor, options = {}) {
  return {
    path: HIVE_RUNNER_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: (request) => handleHiveRunnerRequest(request, supervisor, options.anomalies),
  };
}
