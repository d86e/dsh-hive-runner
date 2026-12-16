import fs from 'node:fs';
import path from 'node:path';

export const PLANNER_ROLE_FILE = path.join('.hive', 'roles', 'planner.md');

const FALLBACK_ROLE = [
  'You are the Hive 军师 (planner). Turn the human goal into a fine-grained Hive task tree',
  'and write it to the board with hive_tasks add/edit/split. Never implement, never claim',
  'or finish a task, never talk to the human. Return one short summary for the queen.',
].join(' ');

/** Build the planner subagent prompt from the repository role contract + the goal. */
export function plannerPrompt(repo, goal) {
  let role = '';
  try {
    role = fs.readFileSync(path.join(repo, PLANNER_ROLE_FILE), 'utf8');
  } catch {
    role = '';
  }
  if (role.trim() === '') role = FALLBACK_ROLE;
  return [
    role.trim(),
    '',
    '## Goal from the human (verbatim)',
    '',
    String(goal).trim(),
    '',
    'Repository: ' + repo,
    '',
    'Read the board, relevant lessons and matching stack skills, then create the task tree',
    'with hive_tasks. Do not talk to the human. End with a 1-3 sentence summary for the queen.',
  ].join('\n');
}

function messageOf(error) {
  return error && error.message ? error.message : String(error);
}

/**
 * Background planner controller. A planner runs as an independent DSH subagent so the
 * queen's turn can end immediately with a human reply. One planner per repository.
 *
 * @param {{ spawn: function, deliver: (repo: string, body: string) => unknown,
 *   outputOf?: (outcome: object, fallback: string) => string, log?: Function,
 *   timeoutMs?: number, now?: () => number }} options
 */
export function createPlanner(options = {}) {
  const startPlanner = options.startPlanner;
  const deliver = options.deliver;
  const outputOf = typeof options.outputOf === 'function' ? options.outputOf : ((_o, f) => f);
  const log = typeof options.log === 'function' ? options.log : () => {};
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 20 * 60_000;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const active = new Map();

  async function plan({ repo, goal, parent }) {
    if (active.has(repo)) return { started: false, reason: 'planner-busy' };
    const controller = new AbortController();
    const entry = { startedAt: now(), controller };
    active.set(repo, entry);
    const timer = setTimeout(() => { try { controller.abort(); } catch { /* noop */ } }, timeoutMs);
    timer.unref?.();
    let activation;
    try {
      activation = await startPlanner({ repo, goal, parent, signal: controller.signal });
    } catch (error) {
      clearTimeout(timer);
      active.delete(repo);
      log('warn', 'planner spawn failed', error);
      return { started: false, reason: 'planner-spawn-failed', error: messageOf(error) };
    }
    entry.sessionId = typeof activation?.childId === 'string' ? activation.childId : null;
    Promise.resolve(activation?.result).then((outcome) => {
      const ok = outcome !== null && typeof outcome === 'object' && outcome.stopReason === 'completed';
      const text = ok ? String(outputOf(outcome, '') ?? '').trim() : '';
      const body = ok && text !== ''
        ? '[hive-planner] 军师已把任务写进任务板。请用一两句普通话向人类汇报结果（不要贴任务 id、JSON 或工具过程）。军师的汇报：' + text
        : '[hive-planner] 军师没有完成规划（' + String(outcome?.stopReason ?? 'unknown') + '）。请如实告诉人类，可重新调用 hive_plan。';
      try { deliver(repo, body); } catch (error) { log('warn', 'planner result delivery failed', error); }
    }).catch((error) => {
      try { deliver(repo, '[hive-planner] 军师规划失败：' + messageOf(error) + '。请如实告诉人类。'); } catch { /* noop */ }
    }).finally(() => {
      clearTimeout(timer);
      if (active.get(repo) === entry) active.delete(repo);
    });
    return { started: true };
  }

  return { plan, isActive: (repo) => active.has(repo) };
}
