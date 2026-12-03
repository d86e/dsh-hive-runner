/**
 * Same-origin observability/control route for the supervisor.
 *
 * Registered through Connection's exact Fetch route, so it shares the DSH web
 * server's cookie authentication and needs no extra port or HTTP server
 * (RESEARCH.md §3.2). JSON in, JSON out.
 *
 *   GET  /api/hive-runner?op=status
 *   POST /api/hive-runner?op=pause   { repo }
 *   POST /api/hive-runner?op=resume  { repo }
 *   POST /api/hive-runner?op=limits  { repo, roleLimits: { role: number } }
 *   POST /api/hive-runner?op=queen   { sessionId }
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
 * @returns {Promise<Response>}
 */
export async function handleHiveRunnerRequest(request, supervisor) {
  const url = new URL(request.url);
  const payload = await readPayload(request);
  const op = url.searchParams.get('op') ?? (typeof payload.op === 'string' ? payload.op : null);
  const repo = typeof payload.repo === 'string' ? payload.repo : url.searchParams.get('repo');

  if (op === 'status') {
    return json({ ok: true, op: 'status', ...supervisor.status() });
  }
  if (op === 'pause' || op === 'resume') {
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
      const snapshot = op === 'pause' ? supervisor.pause(key) : supervisor.resume(key);
      return json({ ok: true, op, repo: snapshot });
    } catch (error) {
      if (error instanceof UnknownRepoError) {
        return failure(op, error.code, error.message, 404);
      }
      return failure(op, 'hive/internal', error instanceof Error ? error.message : String(error), 500);
    }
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
    try {
      return json({ ok: true, op: 'queen', ...supervisor.setQueenSession(sessionId) });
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
      const snapshot = supervisor.setRoleLimits(key, roleLimits);
      return json({ ok: true, op, repo: snapshot });
    } catch (error) {
      if (error instanceof UnknownRepoError) return failure(op, error.code, error.message, 404);
      if (error instanceof TypeError) return failure(op, 'hive/invalid-role-limits', error.message, 400);
      return failure(op, 'hive/internal', error instanceof Error ? error.message : String(error), 500);
    }
  }
  return failure(op, 'hive/unknown-op', 'unknown op ' + JSON.stringify(op) + '; use status, queen, pause, resume or limits', 400);
}

/**
 * Build the Connection Fetch route descriptor.
 * @param {import('./supervisor.js').HiveSupervisor} supervisor
 */
export function createHiveRunnerRoute(supervisor) {
  return {
    path: HIVE_RUNNER_PATH,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: (request) => handleHiveRunnerRequest(request, supervisor),
  };
}
