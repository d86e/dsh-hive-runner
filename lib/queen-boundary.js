/**
 * Queen boundary guard: the queen coordinates, it does not delegate coding.
 *
 * DSH exposes a monotonic tool guard (`ctx.tools.guard`) evaluated after the
 * pre-execute policy and approval seam, before a tool body runs. Registering one
 * global guard lets this plugin veto a queen Session's direct
 * `subagent`/`subagent_fork`/`subagent_claude_code` calls: the tool body never
 * runs, the model receives a failed tool result whose text names the violation
 * and tells the queen to create Hive cards instead, and the attempt is recorded
 * as a `queen_boundary_violation` event plus a supervision anomaly.
 *
 * Matching is by the registered queen Session id, so card workers (which are
 * child sessions) keep their normal subagent tools.
 *
 * @module dsh-hive-runner/queen-boundary
 */
import { ANOMALY_KINDS } from './anomalies.js';

/** Tools a queen Session may never call directly. */
export const QUEEN_FORBIDDEN_TOOLS = Object.freeze([
  'subagent',
  'subagent_fork',
  'subagent_claude_code',
]);

/** Model-facing correction. */
export const QUEEN_BOUNDARY_MESSAGE = '女王不改代码，请用 hive_tasks 建任务';

/**
 * Record one vetoed attempt: bump the shared counter, append the durable
 * `queen_boundary_violation` event and push the queen-facing anomaly.
 * Side effects are best-effort; a failure never changes the veto itself.
 * @param {{ tool: string, sessionId?: string, at?: number }} violation
 * @param {{ repo?: string | null, state: { count: number, last: object | null }, appendEvent?: Function, recordAnomaly?: Function, log?: Function }} options
 * @returns {object | null} the recorded `last` entry
 */
export function recordQueenBoundaryViolation(violation, {
  repo = null,
  state,
  appendEvent,
  recordAnomaly,
  log = () => {},
} = {}) {
  if (state === undefined || state === null) return null;
  const at = Number.isFinite(violation?.at) ? violation.at : Date.now();
  state.count = (Number.isInteger(state.count) ? state.count : 0) + 1;
  state.last = {
    tool: violation?.tool,
    sessionId: violation?.sessionId,
    at: new Date(at).toISOString(),
    repo: typeof repo === 'string' && repo !== '' ? repo : null,
  };
  if (typeof appendEvent === 'function' && typeof repo === 'string' && repo !== '') {
    try {
      appendEvent(repo, { tool: violation?.tool, sessionId: violation?.sessionId, at });
    } catch (error) {
      log('warn', 'queen boundary event append failed', error);
    }
  }
  if (typeof recordAnomaly === 'function') {
    try {
      recordAnomaly({
        kind: ANOMALY_KINDS.QUEEN_BOUNDARY_VIOLATION,
        repo: state.last.repo ?? '',
        summary: QUEEN_BOUNDARY_MESSAGE
          + '（已拦截 ' + String(violation?.tool) + ' 调用，请把工作写成任务卡）',
        detail: 'queen session ' + String(violation?.sessionId) + ' called ' + String(violation?.tool),
        at,
      });
    } catch (error) {
      log('warn', 'queen boundary anomaly push failed', error);
    }
  }
  return state.last;
}

/** Structured error identity recorded on the failed tool result. */
export const QUEEN_BOUNDARY_ERROR = Object.freeze({
  name: 'QueenBoundaryViolation',
  code: 'QUEEN_BOUNDARY_VIOLATION',
});

/**
 * Build the guard registered through `ctx.tools.guard`.
 * @param {{ queenSession: { sessionId: string | null }, onViolation?: (violation: object) => void, log?: (level: string, ...args: unknown[]) => void }} options
 * @returns {(exec: { name: string, agent?: { session?: { id?: string, header?: { cwd?: string } } } }) => object | undefined}
 */
export function createQueenBoundaryGuard({ queenSession, onViolation, log = () => {} } = {}) {
  return function queenBoundaryGuard(exec) {
    if (exec === null || typeof exec !== 'object') return undefined;
    if (!QUEEN_FORBIDDEN_TOOLS.includes(exec.name)) return undefined;
    const sessionId = exec.agent?.session?.id;
    const queenSessionId = queenSession?.sessionId;
    if (typeof queenSessionId !== 'string' || queenSessionId === '' || sessionId !== queenSessionId) return undefined;

    const violation = {
      sessionId,
      tool: exec.name,
      at: Date.now(),
      repo: typeof exec.agent?.session?.header?.cwd === 'string' ? exec.agent.session.header.cwd : null,
    };
    try {
      if (typeof onViolation === 'function') onViolation(violation);
    } catch (error) {
      log('warn', 'queen boundary violation recording failed', error);
    }
    return {
      reason: QUEEN_BOUNDARY_MESSAGE
        + '（检测到 ' + exec.name + ' 调用，已拦截；请不要自己派活或改代码，把工作拆成任务卡并交给 hive_tasks。）',
      info: { ...QUEEN_BOUNDARY_ERROR },
    };
  };
}
