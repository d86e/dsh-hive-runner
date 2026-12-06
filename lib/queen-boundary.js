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
 * A queen Session is recognized in two ways, so the veto does not depend on the
 * panel having registered a Session first:
 *   1. the registered `queenSessionId` (legacy/explicit registration), or
 *   2. an ordinary (non-worker) Session whose cwd carries
 *      `.hive/roles/queen.md` and that has not run `/queen off`.
 * The second path also registers the Session as queen (idempotent) so the panel
 * can show it. Card workers are subagent-origin Sessions and keep their normal
 * subagent tools.
 *
 * @module dsh-hive-runner/queen-boundary
 */
import fs from 'node:fs';
import path from 'node:path';

import { ANOMALY_KINDS } from './anomalies.js';

/** Repository-relative queen role file: its presence marks a Hive-initialised repo. */
export const QUEEN_ROLE_FILE = path.join('.hive', 'roles', 'queen.md');

/** Delegation tools a queen Session may never call directly. */
export const QUEEN_FORBIDDEN_TOOLS = Object.freeze([
  'subagent',
  'subagent_fork',
  'subagent_claude_code',
]);

/**
 * Mutation tools a queen Session may never call directly. DSH does not expose a
 * mutability bit on a tool execution, so this is the explicit name list of the
 * shipped file/command/office/terminal tools (unknown read-only tools stay
 * allowed). Keep it in sync when a new mutation tool is composed.
 */
export const QUEEN_MUTATING_TOOLS = Object.freeze([
  'write',
  'write_file',
  'edit',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'str_replace_editor',
  'bash',
  'pwsh',
  // NOTE: run_code is intentionally NOT here. Under the PTC preset it is the
  // queen's only transport; its nested tool dispatches still run through the
  // shared tool pipeline with the queen's Agent, so write/edit/bash remain
  // vetoed inside the program (see docs/DESIGN.md).
  'create_worktree',
  'notebook',
  'notebook_edit',
  'notebook_write',
  'edit_notebook',
  'notebook_cell_edit',
  'office_convert',
  'office_recalculate',
  'office_render',
  'ralph',
  'ralph-loop',
  'terminal_open',
  'terminal_send',
  'terminal_signal',
  'terminal_close',
]);

/** Model-facing correction for a blocked queen tool call. */
export const QUEEN_BOUNDARY_MESSAGE = '女王可以用 hive_* 与只读工具，实现请交给 worker';

/**
 * Classify a tool name inside the queen boundary.
 * @param {string} name
 * @returns {'delegation' | 'mutation' | null}
 */
export function queenBoundaryToolClass(name) {
  if (typeof name !== 'string' || name === '') return null;
  if (QUEEN_FORBIDDEN_TOOLS.includes(name)) return 'delegation';
  if (QUEEN_MUTATING_TOOLS.includes(name)) return 'mutation';
  return null;
}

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
  const message = typeof violation?.message === 'string' && violation.message !== ''
    ? violation.message
    : QUEEN_BOUNDARY_MESSAGE;
  state.last = {
    tool: violation?.tool,
    ...(typeof violation?.toolClass === 'string' ? { toolClass: violation.toolClass } : {}),
    sessionId: violation?.sessionId,
    at: new Date(at).toISOString(),
    repo: typeof repo === 'string' && repo !== '' ? repo : null,
  };
  if (typeof appendEvent === 'function' && typeof repo === 'string' && repo !== '') {
    try {
      appendEvent(repo, { tool: violation?.tool, sessionId: violation?.sessionId, message, at });
    } catch (error) {
      log('warn', 'queen boundary event append failed', error);
    }
  }
  if (typeof recordAnomaly === 'function') {
    try {
      recordAnomaly({
        kind: ANOMALY_KINDS.QUEEN_BOUNDARY_VIOLATION,
        repo: state.last.repo ?? '',
        summary: message
          + '（已拦截 ' + String(violation?.tool) + ' 调用，请把工作写成任务）',
        detail: 'queen session ' + String(violation?.sessionId) + ' called ' + String(violation?.tool),
        at,
      });
    } catch (error) {
      log('warn', 'queen boundary anomaly push failed', error);
    }
  }
  return state.last;
}

/**
 * Whether a cwd carries the Hive queen role file, i.e. the repository was
 * initialised with `hive init`.
 * @param {string} cwd
 * @returns {boolean}
 */
export function hasQueenRole(cwd) {
  if (typeof cwd !== 'string' || cwd === '') return false;
  try {
    return fs.existsSync(path.join(cwd, QUEEN_ROLE_FILE));
  } catch {
    return false;
  }
}

/**
 * Latest slash-command state for the queen controller: `on`, `off`, or null.
 * Command lifecycle events are log-only; scanning backward makes suppression
 * survive plugin restarts without a panel request.
 * @param {object} session DSH Session
 * @returns {'on' | 'off' | null}
 */
export function latestQueenCommand(session) {
  let events = [];
  try {
    if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents();
  } catch {
    return null;
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'command/run' || event.data?.name !== 'queen') continue;
    const verb = String(event.data.args ?? '').trim().toLowerCase();
    if (verb === 'off') return 'off';
    if (verb === 'on') return 'on';
  }
  return null;
}

/** Whether the user explicitly left queen mode in this Session. */
export function isQueenSuppressed(session) {
  return latestQueenCommand(session) === 'off';
}

/**
 * Session-header heuristic for a card worker / delegation child, never the
 * queen. The authoritative check is the supervisor's activeRuns registry; this
 * covers the window before a provider-reported child id reaches it and worker
 * Sessions that survive a plugin restart.
 * @param {object} session
 * @param {string | string[] | null} [queenSessionId]
 * @returns {boolean}
 */
export function isWorkerSession(session, queenSessionId) {
  const header = session?.header;
  if (header === null || typeof header !== 'object') return false;
  if (header.origin === 'subagent') return true;
  if (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0) return true;
  const ids = Array.isArray(queenSessionId) ? queenSessionId : [queenSessionId];
  return ids.some((id) => typeof id === 'string' && id !== '' && header.parentSession === id);
}


/** Human-only concurrency ceilings. */
export const HUMAN_ONLY_LIMITS_MESSAGE = '并发上限只能由人类设置';

/**
 * Mechanically reject a queen Session's attempt to change role concurrency.
 * Panel/host callers (queen=false) pass through untouched.
 * @param {{queen?: boolean, repo?: string, tool?: string, actor?: string, sessionId?: string, roleLimits?: object, record?: (event: object) => void, at?: number}} [options]
 * @returns {false} when the caller is allowed
 */
export function enforceHumanOnlyLimits({
  queen = false,
  repo = '',
  tool = '',
  actor = 'queen',
  sessionId,
  roleLimits = null,
  record,
  at = Date.now(),
} = {}) {
  if (queen !== true) return false;
  const event = {
    ts: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(),
    actor: typeof actor === 'string' && actor !== '' ? actor : 'queen',
    kind: 'limits_denied',
    action: 'limits',
    tool: typeof tool === 'string' && tool !== '' ? tool : 'hive_supervisor_control',
    message: HUMAN_ONLY_LIMITS_MESSAGE,
  };
  if (typeof repo === 'string' && repo !== '') event.repo = repo;
  if (typeof sessionId === 'string' && sessionId !== '') event.sessionId = sessionId;
  if (roleLimits !== null && typeof roleLimits === 'object' && !Array.isArray(roleLimits)) {
    event.roleLimits = { ...roleLimits };
  }
  try {
    if (typeof record === 'function') record(event);
  } catch {
    // The denial must still win if the audit append fails.
  }
  const error = new Error(HUMAN_ONLY_LIMITS_MESSAGE);
  error.code = 'HUMAN_ONLY_LIMITS';
  error.event = event;
  throw error;
}

/** Structured error identity recorded on the failed tool result. */
export const QUEEN_BOUNDARY_ERROR = Object.freeze({
  name: 'QueenBoundaryViolation',
  code: 'QUEEN_BOUNDARY_VIOLATION',
});

/**
 * Build the guard registered through `ctx.tools.guard`.
 * @param {{
 *   queenSession?: { sessionId: string | null },
 *   isRegisteredQueen?: (sessionId: string) => boolean,
 *   queenSessionIds?: () => string[],
 *   onViolation?: (violation: object) => void,
 *   onQueenDetected?: (sessionId: string, cwd: string) => void,
 *   resolveCwd?: (agent: object, session: object) => string | null,
 *   hasRole?: (cwd: string) => boolean,
 *   isSuppressed?: (session: object) => boolean,
 *   isWorkerSession?: (sessionId: string, session: object) => boolean,
 *   log?: (level: string, ...args: unknown[]) => void,
 * }} options
 * @returns {(exec: { name: string, agent?: { session?: object } }) => object | undefined}
 */
export function createQueenBoundaryGuard({
  queenSession,
  isRegisteredQueen,
  queenSessionIds,
  onViolation,
  onQueenDetected,
  resolveCwd,
  hasRole = hasQueenRole,
  isSuppressed = isQueenSuppressed,
  isWorkerSession: isKnownWorkerSession,
  log = () => {},
} = {}) {
  return function queenBoundaryGuard(exec) {
    if (exec === null || typeof exec !== 'object') return undefined;
    const session = exec.agent?.session;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;

    const queenSessionId = queenSession?.sessionId;
    let registered = typeof queenSessionId === 'string' && queenSessionId !== '' && sessionId === queenSessionId;
    if (!registered && typeof isRegisteredQueen === 'function') {
      try {
        registered = isRegisteredQueen(sessionId) === true;
      } catch {
        registered = false;
      }
    }
    let knownQueens = queenSessionId;
    if (typeof queenSessionIds === 'function') {
      try {
        const list = queenSessionIds();
        if (Array.isArray(list)) knownQueens = list;
      } catch {
        // Keep the legacy single id.
      }
    }
    // Workers are never the queen: the supervisor's activeRuns registry is
    // authoritative (including a child id reserved before activation), and
    // the Session header covers the provider/restart window. A worker gets
    // every tool back, before any queen recognition or log scan.
    let worker = false;
    try {
      worker = typeof isKnownWorkerSession === 'function'
        ? isKnownWorkerSession(sessionId, session) === true
        : false;
    } catch {
      worker = false;
    }
    if (!worker) worker = isWorkerSession(session, knownQueens);
    if (worker) return undefined;

    const toolClass = queenBoundaryToolClass(exec.name);
    if (toolClass === null) return undefined;

    // `/queen off` wins over both recognition paths.
    let suppressed = false;
    try {
      suppressed = typeof isSuppressed === 'function' ? isSuppressed(session) === true : false;
    } catch {
      suppressed = false;
    }
    if (suppressed) return undefined;

    let cwd = null;
    try {
      if (typeof resolveCwd === 'function') cwd = resolveCwd(exec.agent, session);
      else if (typeof session?.header?.cwd === 'string') cwd = session.header.cwd;
    } catch {
      cwd = null;
    }
    const initialised = hasRole(cwd);
    if (!registered && !initialised) return undefined;

    if (!registered && initialised && typeof onQueenDetected === 'function') {
      try {
        onQueenDetected(sessionId, cwd);
      } catch (error) {
        log('warn', 'queen session auto-registration failed', error);
      }
    }

    const message = toolClass === 'mutation'
      ? QUEEN_BOUNDARY_MESSAGE + '（检测到 ' + exec.name + ' 调用，已拦截）'
      : QUEEN_BOUNDARY_MESSAGE + '（检测到 ' + exec.name + ' 调用，已拦截；请不要自己派活或改代码，把工作拆成任务并交给 hive_tasks。）';
    const violation = {
      sessionId,
      tool: exec.name,
      toolClass,
      message,
      at: Date.now(),
      repo: typeof cwd === 'string' && cwd !== '' ? cwd : null,
      detectedBy: registered ? 'registration' : 'cwd-role',
    };
    try {
      if (typeof onViolation === 'function') onViolation(violation);
    } catch (error) {
      log('warn', 'queen boundary violation recording failed', error);
    }
    return {
      reason: message,
      info: { ...QUEEN_BOUNDARY_ERROR },
    };
  };
}
