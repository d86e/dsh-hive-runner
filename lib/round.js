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
import { randomUUID } from 'node:crypto';

import { parseTtlMs, roleLimitForRepo } from './config.js';
import { HiveCommandError, tail } from './commands.js';
import { resolveActivationHints } from './activation-hints.js';
import { resolveWorkerEffort } from './effort.js';
import { assertMergeOnCommitHook } from './hooks.js';
import { acquireHiveAgentEnv } from './host-env.js';
import { createMergeConflictFollowUp } from './merge-conflict.js';
import { isCapacityError } from './queue.js';
import { loadServiceDeclarations, serviceStartCommand } from './services.js';
import { appendEvent, readEventPage } from './events.js';
import { readRunRecord, writeRunRecord } from './runs.js';

/** Reopen reason used when the supervisor recovers a claim after a restart. */
export const ORPHAN_REOPEN_REASON = 'orphaned by supervisor restart';

/** Upper bound of one ready page; dispatch only needs enough rows for free slots. */
export const READY_PAGE_LIMIT = 200;

/** Attribution identity for a card worker (also the CLI HIVE_AGENT actor). */
export function workerActor(role) {
  return 'worker:' + (typeof role === 'string' && role.trim() !== '' ? role.trim() : 'worker');
}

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

/** Prompt budgets: keep a worker prompt small and bounded. */
export const PROMPT_LIMITS = Object.freeze({ lessons: 3, lessonBytes: 2048, descriptionBytes: 4096, announcementBytes: 1200, promptBytes: 16384 });

/** Truncate a UTF-8 string to a byte budget without splitting a code point. */
export function truncatePromptText(value, maxBytes = PROMPT_LIMITS.descriptionBytes) {
  const input = String(value ?? '');
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  const marker = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  let out = '';
  let bytes = 0;
  for (const char of input) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > budget) break;
    out += char;
    bytes += size;
  }
  return out + marker;
}

/**
 * Bound recalled lessons to five entries and 2 KiB of rendered text.
 * @param {Array<{ text?: string, status?: string }>} lessons
 * @returns {Array<{ text: string, status?: string }>}
 */
export function limitLessons(lessons = [], max = PROMPT_LIMITS.lessons) {
  const selected = [];
  let used = 0;
  for (const lesson of Array.isArray(lessons) ? lessons : []) {
    if (selected.length >= max) break;
    const text = String(lesson?.text ?? '').replace(/\s+/g, ' ').trim();
    if (text === '') continue;
    const status = typeof lesson.status === 'string' ? '[' + lesson.status + '] ' : '';
    const prefix = '- ' + status;
    const remaining = PROMPT_LIMITS.lessonBytes - used - Buffer.byteLength(prefix + '\n', 'utf8');
    if (remaining <= 0) break;
    const body = truncatePromptText(text, remaining);
    if (body === '') break;
    const selectedLesson = status === '' ? { text: body } : { text: body, status: lesson.status };
    if (typeof lesson.id === 'string' && lesson.id !== '') selectedLesson.id = lesson.id;
    selected.push(selectedLesson);
    used += Buffer.byteLength(prefix + body + '\n', 'utf8');
  }
  return selected;
}
/**
 * Build the previous-attempt context for a retried task. A task is a retry
 * when its attempt counter is >1 or it carries a reopen/retry reason.
 * @param {object} card current task
 * @param {object|null} record previous run record
 * @param {string} [head] current HEAD when the attempt starts
 * @returns {{attempt: number, status: string, endedAt: string|null, reason: string|null, outputTail: string, commit: string|null, head: string|null}|null}
 */
export function retryContext(card, record, head = null) {
  const attempt = Number.isInteger(card?.attempt) ? card.attempt : 0;
  const cardReason = typeof card?.reason === 'string' ? card.reason.trim() : '';
  if (attempt <= 1 && cardReason === '') return null;
  const output = typeof record?.output === 'string' ? record.output.trim() : '';
  const commit = typeof record?.commit === 'string' && record.commit !== '' ? record.commit : (typeof head === 'string' ? head : null);
  return {
    attempt,
    status: typeof record?.status === 'string' ? record.status : 'unknown',
    endedAt: typeof record?.endedAt === 'string' ? record.endedAt : null,
    reason: (typeof record?.reason === 'string' && record.reason.trim() !== '' ? record.reason.trim() : (cardReason !== '' ? cardReason : null)),
    outputTail: output.length > 1200 ? output.slice(-1200) : output,
    commit: commit === null ? null : commit.slice(0, 12),
    head: typeof head === 'string' && head !== '' ? head.slice(0, 12) : null,
  };
}
/** Scope match for one recalled lesson (root/no scope matches everything). */
function lessonScopeMatches(lesson, scope) {
  const lessonScope = lesson?.scope;
  if (typeof lessonScope !== 'string' || lessonScope === '' || lessonScope === '.') return true;
  const entries = Array.isArray(scope) ? scope : [];
  return entries.some((entry) => entry === lessonScope
    || entry.startsWith(lessonScope.replace(/\*+$/, ''))
    || lessonScope.startsWith(entry));
}

/** Top-k scope-matched lessons, weighted first then scope relevance. */
export function selectPromptLessons(lessons, scope = [], limit = PROMPT_LIMITS.lessons) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : PROMPT_LIMITS.lessons;
  return (Array.isArray(lessons) ? lessons : [])
    .filter((lesson) => lesson !== null && typeof lesson === 'object' && typeof lesson.text === 'string' && lesson.text.trim() !== '')
    .map((lesson, index) => {
      const weight = Number(lesson.weight ?? lesson.score ?? lesson.confidence ?? 0);
      return { lesson, index, weight: Number.isFinite(weight) ? weight : 0, scopeMatched: lessonScopeMatches(lesson, scope) };
    })
    .sort((left, right) => (right.scopeMatched - left.scopeMatched) || (right.weight - left.weight) || (left.index - right.index))
    .slice(0, max)
    .map((entry) => entry.lesson);
}

/**
 * Render the worker prompt for one card.
 * @param {object} card Hive task card
 * @param {Array<{ text: string, status?: string, scope?: string }>} [lessons] recalled hive lessons
 * @returns {string}
 */
export function renderPrompt(card, lessons = [], claimAgent, serviceInfo = null, resumed = false, previous = null, announcements = []) {
  const lines = [
    '# Task ' + card.id + ': ' + card.title,
    '',
    'You are working as: ' + (card.role || 'worker') + '.',
    '',
  ];
  if (resumed === true) {
    lines.push('## Resumed after a supervisor pause');
    lines.push('Your claim is still held and the card is still claimed. The worker was interrupted; continue from the point where it stopped. Do not re-claim the card, do not redo work whose result is already on disk, and do not release the scope announcements.');
    lines.push('');
  }
  if (previous !== null && previous !== undefined) {
    lines.push('## Previous attempt (retry — continue, do not restart)');
    lines.push('- Task attempt: ' + String(previous.attempt || 'unknown'));
    lines.push('- Last run status: ' + previous.status);
    if (previous.endedAt !== null) lines.push('- Last run ended at: ' + previous.endedAt);
    if (previous.reason !== null) lines.push('- Last failure/reopen reason: ' + truncatePromptText(previous.reason));
    lines.push('- Last attempt commit: ' + (previous.commit === null ? '(no commit recorded)' : previous.commit));
    if (previous.head !== null && previous.head !== previous.commit) {
      lines.push('- Current HEAD before this attempt: ' + previous.head);
    }
    lines.push('- Previous output tail (truncated): ');
    if (previous.outputTail === '') lines.push('    (no worker output recorded)');
    else for (const line of previous.outputTail.split('\n')) lines.push('    ' + line);
    lines.push('');
    lines.push('## Continuation instructions (mandatory)');
    lines.push('1. First inspect the repository current state: git status, git log, the existing files, and the current HEAD. Verify what the previous attempt actually completed instead of assuming it failed completely.');
    lines.push('2. Do not redo work whose result is already present or committed. Preserve the current scope and acceptance from this task.');
    lines.push('3. Continue from the first unfinished part of the task. Finish the remaining acceptance items and commit the result.');
    lines.push('4. Do not reset, widen or replace the scope or acceptance; do not revert completed work from the previous attempt.');
    lines.push('');
  }
  const visibleAnnouncements = Array.isArray(announcements) ? announcements.slice(0, 8) : [];
  if (visibleAnnouncements.length > 0) {
    lines.push('## New announcements since the previous run');
    for (const announcement of visibleAnnouncements) {
      const compact = truncatePromptText(String(announcement ?? '').replace(/\s+/g, ' ').trim(), 200);
      if (compact !== '') lines.push('- ' + compact);
    }
    lines.push('');
  }
  // Recalled experience leads the prompt: the worker sees what earlier cards
  // learned before it reads the goal, so the lessons shape the whole attempt.
  const visibleLessons = limitLessons(lessons);
  if (visibleLessons.length > 0) {
    lines.push('## Recalled experience (hive recall)');
    for (const lesson of visibleLessons) {
      const status = lesson.status ? '[' + lesson.status + '] ' : '';
      lines.push('- ' + status + lesson.text);
    }
    const lessonIds = visibleLessons
      .map((lesson) => (typeof lesson.id === 'string' ? lesson.id.replace(/[^A-Za-z0-9._:-]/g, '') : ''))
      .filter((id) => id !== '');
    if (lessonIds.length > 0) lines.push('<!-- hive-lesson-ids: ' + lessonIds.join(',') + ' -->');
    lines.push('');
  }
  if (card.goal) lines.push('## Goal', truncatePromptText(card.goal), '');
  if (card.scope && card.scope.length) {
    lines.push('## Scope (edit only these paths)');
    for (const entry of card.scope) lines.push('- ' + entry);
    lines.push('');
  }
  if (card.acceptance) lines.push('## Acceptance (the runner will run this)', '    ' + card.acceptance, '');
  // Long-running services are started by a service-role worker, not by a human
  // and not through hive_ops. The prompt carries the exact detached-start and
  // metadata contract so the worker cannot invent a foreground process.
  if (card.role === 'service' || serviceInfo !== null) {
    const name = serviceInfo?.name ?? '<name>';
    const command = serviceInfo?.command ?? '<declared command>';
    const port = serviceInfo?.port ?? '<port>';
    const health = serviceInfo?.health ?? 'http://127.0.0.1:<port>';
    const start = serviceInfo?.startCommand ?? 'setsid nohup <command> >> .hive/services/<name>.log 2>&1 &';
    lines.push('## Long-running service contract (mandatory)');
    lines.push('1. Only the service declared in `.hive/services.yaml` may be started; never run an undeclared command and never start dev/serve/watch through `hive_ops`.');
    lines.push('2. Start it detached exactly like this: `' + start + '`');
    lines.push('3. Immediately write `.hive/services/' + name + '.json` with `{"name":"' + name + '","command":"' + command + '","port":' + port + ',"health":"' + health + '","pid":<PID>}` so the supervisor can find and restart it.');
    lines.push('4. Acceptance is the local health check: `curl -sf ' + health + ' >/dev/null` (the runner runs it). The process must outlive this worker session; do not stop it in the background or wait for it in the foreground.');
    lines.push('5. The supervisor patrol probes the declared port; when the process dies it creates or reopens a service card to restart it. Do not edit source files outside the declared service scope.');
    lines.push('');
  }

  // Reopen reasons are the queen's guidance channel: they lead the prompt so a
  // retried worker reads the diagnosis and the instruction before the goal.
  if (card.reason) lines.push('## Queen guidance for this attempt (previous outcome)', truncatePromptText(card.reason), '');
  // Skills carry the stack-specific playbooks (NocoBase in particular). A
  // worker that never opens them improvises generic code, so make consulting
  // them part of the contract rather than an optional idea.
  lines.push('## Skills (consult before writing)');
  lines.push('Your tool set includes the DSH skill tool. Before editing, decide whether this task matches an available skill and load it:');
  lines.push('- NocoBase project (package.json has @nocobase, or .nocobase/ or an nb project): load the matching nocobase-* skill first — nocobase-plugin-development for plugin/server work, nocobase-ui-builder for AI Portal pages, nocobase-env-manage for environment/runtime, nocobase-data-modeling / nocobase-acl-manage / nocobase-workflow-manage for their areas.');
  lines.push('- Other stacks: load the matching skill when one exists (browser extensions, office documents, NocoBase skills above).');
  lines.push('Follow the skill implementation steps, and run the verification commands it prescribes; the card acceptance is the minimum gate, not the whole contract. If a skill cannot run in this environment, do the best correct implementation and state the gap in your final message.');
  lines.push('');
  lines.push('## Role contract (summary)');
  lines.push('1. Announce every scope entry, including `resource:` entries, before writing: `hive guard <path...> --agent ' + (claimAgent ?? '<claim identity>') + ' --task ' + card.id + '`. It always succeeds.');
  lines.push('2. `hive guard` overlaps are information only: Keep working, do not stop; merge-on-commit reconciles the change.');
  lines.push('3. Keep the same claim identity and task while the card runs; before finishing `hive release` the scope.');
  lines.push('4. Read the lessons above; write genuinely new knowledge with `hive lesson add` (the `hive learn` path).');
  lines.push('5. Commit with plain `git commit` through merge-on-commit. Never use --no-verify, --amend, update-ref or git reset; resolve conflict markers and keep BOTH sides.');
  lines.push('6. Do not run hive-tasks done; the runner records it.');
  lines.push('');
  const prompt = lines.join('\n');
  return truncatePromptText(prompt, PROMPT_LIMITS.promptBytes);
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Advisory announcement overlaps parsed from `hive guard --json` stdout.
 *
 * hive-consensus 1.5.0 never blocks an announcement, so the guard document may
 * carry an `overlaps` array describing other agents on the same or a related
 * path. Parsing is tolerant by design: empty output, invalid JSON and a missing
 * array all mean "no overlaps", and none of them fail the card.
 * @param {string} stdout
 * @returns {object[]}
 */
export function parseOverlaps(stdout) {
  const text = String(stdout ?? '').trim();
  if (text === '') return [];
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return [];
  }
  return document !== null && typeof document === 'object' && Array.isArray(document.overlaps)
    ? document.overlaps
    : [];
}

/** One content block's text, or null when it carries none. */
function blockText(block) {
  if (block === null || typeof block !== 'object') return null;
  return typeof block.text === 'string' ? block.text : null;
}

/**
 * The worker's final result message, and nothing else.
 *
 * DSH hands the runner the last non-empty assistant message as a list of content
 * blocks. Only `type: 'text'` blocks are the model's answer: reasoning/thinking,
 * tool calls and any other process block are dropped, so the last-run record never
 * carries the chain of thought or the narration around tool use. The provider
 * diagnostic is deliberately not appended either — it describes the deployment,
 * not the worker's result, and the card verdict already carries the failure reason.
 *
 * Fallback: a provider that returned blocks without a typed text block still gets
 * its last non-empty text stored, matching the previous transcription behaviour.
 */
function finalAssistantText(outcome) {
  const blocks = Array.isArray(outcome?.output) ? outcome.output : [];
  const answers = [];
  for (const block of blocks) {
    if (block === null || typeof block !== 'object' || block.type !== 'text') continue;
    const text = blockText(block);
    if (text !== null && text.trim() !== '') answers.push(text);
  }
  if (answers.length > 0) return answers.join('\n').trim();
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const text = blockText(blocks[index]);
    if (text !== null && text.trim() !== '') return text.trim();
  }
  return '';
}

/** Worker output for the last-run record, falling back to the card verdict. */
/** DSH subagent list label: the task title (like the panel), not the task id. */
export function subagentLabel(card, id = '') {
  const raw = typeof card?.title === 'string' ? card.title.trim() : '';
  const title = raw === '' ? String(id ?? '') : raw;
  const chars = [...title];
  const short = chars.length > 36 ? chars.slice(0, 35).join('') + '…' : title;
  return 'hive:' + short;
}

export function workerOutput(outcome, fallback = '') {
  const text = finalAssistantText(outcome);
  return text === '' ? String(fallback) : text;
}

/**
 * Bind the Hive round helpers to the DSH runtime and the Hive command layer.
 * @param {{ ctx: object, config: object, commands: object }} options
 */
/** Logged once per distinct host hint-rejection reason. */
const capabilityFallbackLogged = new Set();

export function createRoundRunner({
  ctx,
  config,
  commands,
  limitFor,
  checkHook = assertMergeOnCommitHook,
  writeRun = writeRunRecord,
  parentProvider,
  modelCapability,
  onAnomaly,
  onSettled,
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
  /**
   * Emit one supervision event for the queen digest. Advisory only: a failing
   * sink must never fail a card or a round.
   */
  function emitAnomaly(event) {
    if (typeof onAnomaly !== 'function') return;
    try {
      onAnomaly(event);
    } catch {
      // supervision is advisory
    }
  }
  /** repo -> Map(cardId, { run, abort }) for status and queen abort requests. */
  const active = new Map();
  function registerActive(repo, run) {
    let runs = active.get(repo);
    if (runs === undefined) {
      runs = new Map();
      active.set(repo, runs);
    }
    runs.set(run.cardId, { run, abort: null });
  }
  /** Attach the per-card abort handle once the worker controller exists. */
  function setActiveAbort(repo, cardId, abort) {
    const runs = active.get(repo);
    const entry = runs?.get(cardId);
    if (entry !== undefined) entry.abort = typeof abort === 'function' ? abort : null;
  }
  /**
   * Abort one live card worker on request (the queen's "stop it now" path).
   * The abort is delivered as a card failure carrying the reason; supervisor
   * pause is the softer action that only stops new dispatch.
   * @param {string} repo
   * @param {string} cardId
   * @param {string} [reason]
   * @returns {{ aborted: boolean, cardId: string }}
   */
  function abortCard(repo, cardId, reason = 'aborted by the queen', options = {}) {
    const entry = active.get(repo)?.get(cardId);
    if (entry === undefined || entry.abort === null) return { aborted: false, cardId };
    entry.abort(reason, options);
    return { aborted: true, cardId };
  }

  /** Abort every live worker in a repository (supervisor pause path). */
  function pauseWorkers(repo, reason = 'paused by the supervisor') {
    const cardIds = activeRuns(repo).map((run) => run.cardId);
    const aborted = [];
    for (const cardId of cardIds) {
      if (abortCard(repo, cardId, reason, { pause: true }).aborted) aborted.push(cardId);
    }
    return { aborted };
  }
  /** Abort one card worker and wait until its active run is gone (bounded). */
  async function abortCardAndWait(repo, cardId, reason = 'aborted by the queen', options = {}, timeoutMs = 5_000) {
    const result = abortCard(repo, cardId, reason, options);
    if (!result.aborted) return { ...result, exited: true };
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      if (!activeRuns(repo).some((run) => run.cardId === cardId)) return { ...result, exited: true };
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { ...result, exited: false };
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
    return [...runs.values()].map((entry) => entry.run).filter((run) => run !== undefined).map((run) => ({
      cardId: run.cardId,
      role: run.role,
      agent: run.agent,
      sessionId: run.sessionId ?? null,
      agentName: run.agentName ?? null,
      parentSource: run.parentSource ?? 'queen',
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

  /**
   * Resolve the parent for a worker: the plugin supplies the registered queen
   * Session; direct unit tests without a provider keep the legacy resolution.
   * @param {object} [explicit] caller agent (tool-triggered rounds)
   * @returns {Promise<{ agent: object, source: string, sessionId?: string }>}
   */
  async function parentFor(explicit, repo) {
    if (typeof parentProvider === 'function') {
      const provided = await parentProvider(explicit, repo);
      if (provided !== undefined && provided !== null && provided.agent !== undefined) return provided;
    }
    const agent = resolveParent(explicit);
    return { agent, source: 'fallback', sessionId: agent?.session?.id ?? agent?.id };
  }

  /** Detect the CLI's lost-claim response from a done call. */
function isDoneClaimConflict(error) {
  const detail = messageOf(error);
  return /not claimed|pending[^\n]*not claimed|claim[^\n]*(?:lost|expired|missing|gone)/i.test(detail);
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

  /** Scope entries of one card (files and `resource:` announcement keys alike). */
  function scopeOf(card) {
    return Array.isArray(card.scope)
      ? card.scope.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
      : [];
  }

  /**
   * Recall lessons for the whole card scope: one `hive recall <query>` per scope
   * entry plus one for the repository root (`.`), deduplicated by lesson.
   *
   * Every scope entry is queried (no sampling) so a lesson recorded against any
   * card path is recalled by the next card that touches it. A recall error does
   * not throw: the caller records it on the last-run record, logs a warning and
   * continues the card with no lessons.
   * @returns {Promise<{ lessons: object[], scopes: string[], error?: string }>}
   */
  async function recallLessons(repo, scope, { agent, signal, session }) {
    const scopes = [...new Set([...scope, '.'])];
    const seen = new Map();
    try {
      for (const query of scopes) {
        const items = await commands.recall(repo, query, { agent, signal, session });
        for (const item of items) {
          if (item === null || typeof item !== 'object' || typeof item.text !== 'string') continue;
          seen.set(item.id ?? item.text, item);
        }
      }
    } catch (error) {
      return { lessons: [], scopes, error: messageOf(error) };
    }
    return { lessons: [...seen.values()], scopes };
  }

  /** Best-effort release of the announcements we own for this card scope. */
  async function releaseScope(repo, scope, { signal, session, agent, eventActor, instance }) {
    if (scope.length === 0) return;
    try {
      await commands.release(repo, scope, { signal, session, agent, eventActor, instance });
    } catch {
      // done/fail already clear the announcements; this is only orphan cleanup.
    }
  }

  /**
   * Announce the card scope on the consensus board (`hive guard --json`).
   *
   * hive-consensus 1.5.0 announcements never block anything: the guard always
   * exits 0 and only reports advisory overlaps. A non-zero exit is therefore an
   * unexpected CLI problem, logged as a warning and otherwise ignored; an
   * exception is handled the same way. This function never fails a card.
   * @returns {Promise<object[]>} raw overlap entries from the guard document
   */
  async function announceScope(repo, id, scope, { agent, eventActor, instance, signal, session }) {
    if (scope.length === 0) return [];
    try {
      const guard = await commands.guard(repo, scope, {
        agent,
        eventActor,
        instance,
        taskId: id,
        ttl: config.ttl,
        signal,
        session,
      });
      if (guard.exitCode !== 0) {
        log('warn', 'card ' + id + ' in ' + repo + ' hive guard exited ' + String(guard.exitCode) + ' (continuing): ' + tail(guard.stderr || guard.stdout));
      }
      const overlaps = parseOverlaps(guard.stdout);
      if (overlaps.length > 0) {
        const agents = [];
        for (const entry of overlaps) {
          const name = entry !== null && typeof entry === 'object' && typeof entry.agent === 'string'
            ? entry.agent.trim()
            : '';
          if (name !== '' && !agents.includes(name)) agents.push(name);
        }
        log('info', 'card ' + id + ' in ' + repo + ' overlaps: ' + (agents.length > 0 ? agents.join(', ') : String(overlaps.length) + ' announcement(s)'));
      }
      return overlaps;
    } catch (error) {
      log('warn', 'card ' + id + ' in ' + repo + ' hive guard failed (continuing): ' + tail(messageOf(error)));
      return [];
    }
  }

  /** Best-effort release of a claim when the worker could not run at all. */
  async function releaseClaim(repo, id, error, signal, session) {
    await commands.fail(repo, id, {
      agent: 'supervisor',
      reason: 'runner error: ' + tail(messageOf(error)),
      instance: id,
      signal,
      session,
    }).catch(() => {});
  }

  async function executeCard({ repo, card, before, owner, agent, parentSource = 'queen', claimDeadline, resumed = false, signal, session }) {
    const id = card.id;
    const service = assertProvider(config.provider);
    const scope = scopeOf(card);
    let hints;
    try {
      const provider = typeof service.getProvider === 'function' ? service.getProvider(config.provider) : null;
      const capability = typeof modelCapability === 'function'
        ? await modelCapability(repo, card, owner, { signal })
        : undefined;
      hints = resolveActivationHints({ card, config, provider, capability, log });
    } catch (error) {
      hints = {
        provider: null,
        model: null,
        effort: { requested: 'low', effective: 'low', downgraded: false },
        reasoningEffort: null,
        capabilityGap: true,
        capabilityStatus: 'disabled',
        gapReason: 'activation hint resolution failed: ' + messageOf(error),
      };
      log('warn', 'card ' + String(card?.id) + ' activation hint resolution failed: ' + messageOf(error));
    }
    const effort = hints.effort;
    const claimAgent = agent ?? config.agent;
    // Completion events attribute the worker by role; the claim identity stays the
    // runner identity so restart claim recovery and guards remain consistent.
    const eventActor = workerActor(card.role);
    // Per-card consensus instance: several cards of one runner share the same
    // HIVE_AGENT, so the card id is what makes their announcements distinct and
    // lets `hive guard --json` report overlaps instead of treating every
    // announcement as its own.
    const instance = id;
    const cardTimeoutMs = config.cardTimeoutMs ?? 30 * 60_000;
    const heartbeatWarnMs = config.heartbeatWarnMs ?? 5 * 60_000;
    const heartbeatIntervalMs = config.heartbeatIntervalMs ?? 30_000;
    // Announce the card scope before anything starts. This never fails the
    // card: on hive-consensus 1.5.0 the guard always succeeds, overlaps are
    // advisory and an unexpected CLI error is only logged.
    const overlaps = await announceScope(repo, id, scope, {
      agent: claimAgent,
      eventActor,
      instance,
      signal,
      session,
    });
    const startedAt = new Date(now()).toISOString();
    // Read the previous attempt before this run record overwrites it; retries get
    // the last status/reason/output/commit so they continue instead of restarting.
    const priorRun = readRunRecord(repo, id);
    const previousAttempt = retryContext(card, priorRun, before ?? null);
    let announcements = [];
    let eventCursor = typeof priorRun?.eventCursor === 'string' ? priorRun.eventCursor : null;
    try {
      if (eventCursor === null) {
        // First run has no delta; only capture the current cursor for the next run.
        const baseline = readEventPage(repo, { limit: 1 });
        eventCursor = baseline.afterKey;
      } else {
        const page = readEventPage(repo, { after: eventCursor, limit: 8 });
        if (page.reset !== true) {
          announcements = page.events.map((event) => {
            const parts = [String(event.kind ?? 'event')];
            if (typeof event.task === 'string') parts.push('task=' + event.task);
            if (typeof event.path === 'string') parts.push('path=' + event.path);
            if (typeof event.reason === 'string') parts.push(String(event.reason));
            else if (typeof event.detail === 'string') parts.push(String(event.detail));
            return truncatePromptText(parts.join(' '), 200);
          });
        }
        eventCursor = page.afterKey ?? eventCursor;
      }
    } catch (error) {
      log('warn', 'card ' + id + ' reading announcement delta failed (continuing): ' + tail(messageOf(error)));
    }
    // One last-run record per card: write `running` when the attempt starts and
    // overwrite it with the terminal state before returning/raising. The record
    // carries the worker Session id as soon as the activation is accepted, and
    // the guard's advisory overlaps on both writes.
    const run = {
      cardId: id,
      agent: claimAgent,
      role: card.role,
      parentSource,
      startedAt,
      lastOutputAt: startedAt,
      heartbeat: 'ok',
      endedAt: null,
      status: 'running',
      output: '',
      timeoutAt: new Date(now() + cardTimeoutMs).toISOString(),
      effort: { ...effort },
      ...(hints.model !== null ? { model: hints.model } : {}),
      ...(hints.provider !== null ? { provider: hints.provider } : {}),
      ...(hints.reasoningEffort !== null ? { reasoningEffort: hints.reasoningEffort } : {}),
      capabilityGap: hints.capabilityGap === true,
      capabilityStatus: hints.capabilityStatus,
      ...(hints.gapReason !== null ? { capabilityGapReason: hints.gapReason } : {}),
      ...(Number.isFinite(claimDeadline) ? { claimDeadline: new Date(claimDeadline).toISOString() } : {}),
      ...(overlaps.length > 0 ? { overlaps } : {}),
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
      if (status === 'failed') {
        const detail = typeof patch.reason === 'string' && patch.reason !== ''
          ? patch.reason
          : String(patch.output ?? 'card failed');
        emitAnomaly({ kind: 'card-failed', repo, cardId: id, role: card.role, detail });
      }
      // Lesson decay feedback is best-effort: a CLI failure must never change the
      // task result or block release. Skip when recall injected no lessons.
      if ((status === 'done' || status === 'failed')
        && Array.isArray(run.lessons?.ids) && run.lessons.ids.length > 0
        && typeof commands.lessonRecord === 'function') {
        void commands.lessonRecord(repo, run.lessons.ids, status === 'done' ? 'pass' : 'fail', id, {
          agent: claimAgent, eventActor, instance, signal, session,
        }).catch((error) => log('warn', 'lesson outcome record failed for ' + id, messageOf(error)));
      }
      unregisterActive(repo, id);
      try {
        if (typeof onSettled === 'function') {
          onSettled({ repo, cardId: id, role: card.role, status, sha: patch.commit ?? null, reason: patch.reason ?? null });
        }
      } catch (error) {
        log('warn', 'onSettled hook failed', error);
      }
    };
    let activation;
    let releaseEnv = () => {};
    let timedOut = false;
    // Set when the queen aborts this worker on request; the card is recorded as
    // failed with her reason instead of turning into a round-level error.
    let queenAbort = null;
    let settled = false;
    const controller = new AbortController();
    const workerSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    const abortWait = new Promise((resolve) => {
      if (controller.signal.aborted) resolve();
      else controller.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    setActiveAbort(repo, id, (reason, options = {}) => {
      if (queenAbort !== null) return;
      queenAbort = {
        reason: typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'aborted by the queen',
        pause: options.pause === true,
      };
      controller.abort();
    });
    let timeoutTimer;
    let heartbeatTimer;
    const clearMonitors = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
      timeoutTimer = undefined;
      heartbeatTimer = undefined;
    };
    const abortReason = () => 'task timeout after ' + cardTimeoutMs + 'ms';
    const failCard = async (reason, output = reason) => {
      await commands.fail(repo, id, { agent: claimAgent, eventActor, instance, reason, signal, session }).catch(() => {});
      finishRun('failed', { exitCode: 1, output });
      await releaseScope(repo, scope, { signal, session, agent: claimAgent, eventActor, instance });
      return { id, state: 'failed', reason };
    };
    const pauseCard = async (reason) => {
      const detail = 'paused by supervisor: ' + reason;
      // Pause interrupts the session but keeps the claim and announcements: the
      // card stays claimed, and resume will continue from the interruption point.
      finishRun('paused', { exitCode: null, output: detail, reason: detail });
      return { id, state: 'claimed', reason: detail };
    };
    try {
      // Recall lessons for every scope path plus the repository root before the
      // worker starts. A recall error is recorded on the run record and logged,
      // never a card failure: the work continues without lessons.
      const recall = await recallLessons(repo, scope, { agent: claimAgent, signal, session });
      const recalledLessons = Array.isArray(recall.lessons) ? recall.lessons : [];
      const lessons = selectPromptLessons(recalledLessons, Array.isArray(card.scope) ? card.scope : [], config.lessonPromptLimit ?? PROMPT_LIMITS.lessons);
      if (recall.error !== undefined) {
        log('warn', 'card ' + id + ' in ' + repo + ' reading lessons failed (continuing): ' + tail(recall.error));
        run.lessons = { count: 0, scopes: recall.scopes, error: recall.error };
      } else {
        run.lessons = { count: lessons.length, scopes: recall.scopes };
        const injectedIds = lessons
          .map((lesson) => (typeof lesson.id === 'string' ? lesson.id : null))
          .filter((lessonId) => lessonId !== null);
        if (injectedIds.length > 0) run.lessons.ids = injectedIds;
        if (lessons.length < recalledLessons.length) run.lessons.omitted = recalledLessons.length - lessons.length;
      }
      if (typeof eventCursor === 'string' && eventCursor !== '') run.eventCursor = eventCursor;
      // Rewrite the opening running record now that recall finished, so the
      // panel can show "recalled N lessons / no lesson matched" while the card
      // is still running.
      recordRun(repo, run);
      // A service-role card gets the exact detached-start contract and the
      // declared command/port/health from .hive/services.yaml.
      let serviceInfo = null;
      const cardTags = Array.isArray(card.tags) ? card.tags : [];
      if (card.role === 'service' || cardTags.includes('service')) {
        try {
          const declarations = loadServiceDeclarations(repo);
          const tag = cardTags.find((entry) => typeof entry === 'string' && entry.startsWith('service:'));
          const name = tag === undefined ? null : tag.slice('service:'.length);
          const declaration = declarations.find((entry) => entry.name === name)
            ?? (declarations.length === 1 ? declarations[0] : null);
          if (declaration !== null) {
            serviceInfo = {
              ...declaration,
              startCommand: serviceStartCommand(declaration),
              recordPath: '.hive/services/' + declaration.name + '.json',
            };
          }
        } catch (error) {
          log('warn', 'card ' + id + ' could not read .hive/services.yaml: ' + messageOf(error));
        }
      }
      // Workers run in-process; DSH's bash tool inherits ambient env. Inject the
      // claim identity and this card's instance while the worker is alive, so
      // its own `hive guard` / `hive release` calls agree with the runner's.
      releaseEnv = acquireHiveAgentEnv(claimAgent, instance, eventActor, id, scope);
      // Local providers can reserve the child Session id before activation.
      // Recording it on the active run closes the window where a just-started
      // worker calls a tool before the provider-reported id reaches activeRuns
      // (the guard consults that registry to exempt worker Sessions).
      let reservedChildId;
      try {
        const provider = typeof service.getProvider === 'function' ? service.getProvider(config.provider) : undefined;
        if (provider !== undefined && typeof provider.prepareContinuable === 'function') reservedChildId = randomUUID();
      } catch {
        reservedChildId = undefined;
      }
      if (typeof reservedChildId === 'string') {
        run.sessionId = reservedChildId;
        recordRun(repo, run);
      }

      // Hard per-card timeout: abort the worker at the deadline.
      const promptText = renderPrompt(card, lessons, claimAgent, serviceInfo, resumed, previousAttempt, announcements);
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        controller.abort();
        emitAnomaly({
          kind: 'card-timeout',
          repo,
          cardId: id,
          role: card.role,
          detail: 'task timeout after ' + cardTimeoutMs + 'ms',
        });
        log('warn', 'task ' + id + ' in ' + repo + ' timed out after ' + cardTimeoutMs + 'ms');
      }, cardTimeoutMs);
      const activationBase = {
        provider: config.provider,
        label: subagentLabel(card, id),
        prompt: [{ type: 'text', text: promptText }],
        cwd: repo,
        parent: owner,
        signal: workerSignal,
        delivery: 'caller',
        ...(reservedChildId === undefined ? {} : { childId: reservedChildId }),
      };
      const agentOptions = hints.capabilityGap === true ? null : {
        ...(hints.provider !== null ? { provider: hints.provider } : {}),
        ...(hints.model !== null ? { model: hints.model } : {}),
        ...(hints.reasoningEffort !== null ? { reasoningEffort: hints.reasoningEffort } : {}),
      };
      const hintParams = agentOptions === null || Object.keys(agentOptions).length === 0 ? {} : { agentOptions };
      const startActivation = (extra) => Promise.race([
        service.startActivation({ ...activationBase, ...extra }),
        abortWait.then(() => null),
      ]);
      try {
        activation = await startActivation(hintParams);
      } catch (error) {
        if (Object.keys(hintParams).length === 0) throw error;
        // The host enforces its authorized model list. It rejected the task
        // hints: fall back to inheriting the parent once, never fail the task.
        const reason = 'host rejected model/effort hints; inherited parent: ' + messageOf(error);
        hints = { ...hints, provider: null, model: null, reasoningEffort: null, capabilityGap: true, capabilityStatus: 'fallback', gapReason: reason };
        delete run.model;
        delete run.provider;
        delete run.reasoningEffort;
        run.capabilityGap = true;
        run.capabilityStatus = 'fallback';
        run.capabilityGapReason = reason;
        delete run.model;
        recordRun(repo, run);
        if (!capabilityFallbackLogged.has(reason)) {
          capabilityFallbackLogged.add(reason);
          log('warn', reason);
        }
        activation = await startActivation({});
      }
      if (activation === null) {
        settled = true;
        clearMonitors();
        return await failCard(abortReason());
      }
      // Verify the host applied the requested route to the child session. A
      // mismatch/read failure is a capability gap, never a task failure.
      if (hints.capabilityGap !== true && hints.model !== null) {
        try {
          const agent = ctx.get('agents')?.get?.(activation.childId);
          const header = agent?.session?.requestHeader?.();
          const config = header?.config;
          if (config !== null && typeof config === 'object') {
            const modelOk = config.model === hints.model && (config.provider === undefined || hints.provider === null || config.provider === hints.provider);
            const effortOk = hints.reasoningEffort === null || config.reasoningEffort === hints.reasoningEffort;
            if (!modelOk || !effortOk) {
              const reason = 'dispatch header mismatch: requested '
                + [hints.provider, hints.model, hints.reasoningEffort].filter((value) => value !== null).join('/')
                + ' got ' + [config.provider, config.model, config.reasoningEffort].filter((value) => value !== undefined).join('/');
              run.capabilityGap = true;
              run.capabilityStatus = 'mismatch';
              run.capabilityGapReason = reason;
              recordRun(repo, run);
              if (!capabilityFallbackLogged.has(reason)) {
                capabilityFallbackLogged.add(reason);
                log('warn', reason);
              }
            }
          }
        } catch (error) {
          log('warn', 'could not verify worker model header: ' + messageOf(error));
        }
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
          emitAnomaly({
            kind: 'heartbeat-warn',
            repo,
            cardId: id,
            role: card.role,
            detail: 'no commit observed for ' + idle + 'ms (heartbeat warn)',
          });
          log('warn', 'card ' + id + ' in ' + repo + ' produced no output for ' + idle + 'ms (heartbeat warn)');
        }
      };
      heartbeatTimer = setInterval(() => {
        void checkHeartbeat();
      }, heartbeatEvery);

      const outcome = await Promise.race([activation.result, abortWait.then(() => null)]);
      settled = true;
      clearMonitors();
      if (timedOut) return await failCard(abortReason());
      // A queen abort wins over whatever the provider reports afterwards: the
      // card is failed with her reason, never a generic stopReason message.
      if (queenAbort !== null) {
        emitAnomaly({
          kind: 'worker-aborted',
          repo,
          cardId: id,
          role: card.role,
          detail: (queenAbort.pause ? 'aborted by supervisor pause: ' : 'aborted on queen request: ') + queenAbort.reason,
        });
        if (queenAbort.pause) return await pauseCard(queenAbort.reason);
        return await failCard('aborted on request: ' + queenAbort.reason);
      }
      if (outcome === null) {
        if (queenAbort !== null) {
          emitAnomaly({
            kind: 'worker-aborted',
            repo,
            cardId: id,
            role: card.role,
            detail: (queenAbort.pause ? 'aborted by supervisor pause: ' : 'aborted on queen request: ') + queenAbort.reason,
          });
          if (queenAbort.pause) return await pauseCard(queenAbort.reason);
          return await failCard('aborted on request: ' + queenAbort.reason);
        }
        // Aborted before the provider settled: report it as a round failure and
        // let the supervisor decide (external cancellation/teardown).
        emitAnomaly({
          kind: 'worker-aborted',
          repo,
          cardId: id,
          role: card.role,
          detail: 'worker activation was aborted before it settled',
        });
        throw new RoundError('hive/round-aborted', 'worker activation was aborted before it settled');
      }
      if (outcome.stopReason !== 'completed') {
        const detail = outcome.diagnostic ? ': ' + tail(outcome.diagnostic) : '';
        const reason = 'subagent stopped: ' + outcome.stopReason + detail;
        await commands.fail(repo, id, { agent: claimAgent, eventActor, instance, reason, signal, session });
        finishRun('failed', { exitCode: 1, output: workerOutput(outcome, reason), reason });
        await releaseScope(repo, scope, { signal, session, agent: claimAgent, eventActor, instance });
        return { id, state: 'failed', reason };
      }
      const verdict = await verify({ repo, before, card, agent: claimAgent, signal, session });
      if (verdict.ok) {
        try {
          await commands.done(repo, id, { agent: claimAgent, eventActor, instance, sha: verdict.head, verdict: 'pass', signal, session });
        } catch (error) {
          if (!isDoneClaimConflict(error)) throw error;
          const detail = tail(messageOf(error));
          emitAnomaly({ kind: 'done-claim-conflict', repo, cardId: id, role: card.role, detail });
          finishRun('failed', { exitCode: 1, output: detail, reason: detail, conflict: true });
          throw new RoundError(
            'hive/done-claim-conflict',
            'done claim conflict for task ' + id + ': ' + detail,
            { deferrable: true, cause: error },
          );
        }
        finishRun('done', { exitCode: 0, commit: verdict.head, output: workerOutput(outcome) });
        // Best-effort: a merge-conflict trailer must never block or fail the
        // original task's done record. Deduplication lives in the helper.
        try {
          if (typeof commands.commitMessage === 'function') {
            const commitMessage = await commands.commitMessage(repo, verdict.head, { signal, session, agent: claimAgent });
            await createMergeConflictFollowUp({
              repo,
              taskId: id,
              sha: verdict.head,
              message: commitMessage,
              commands,
              options: { signal, session, agent: claimAgent, eventActor: 'supervisor' },
              log,
            });
          }
        } catch (error) {
          log('warn', 'merge-conflict follow-up failed for ' + id, messageOf(error));
        }
        await releaseScope(repo, scope, { signal, session, agent: claimAgent, eventActor, instance });
        return { id, state: 'done', sha: verdict.head };
      }
      await commands.fail(repo, id, { agent: claimAgent, eventActor, instance, reason: verdict.reason, signal, session });
      finishRun('failed', { exitCode: 1, output: workerOutput(outcome, verdict.reason), reason: verdict.reason });
      await releaseScope(repo, scope, { signal, session, agent: claimAgent, eventActor, instance });
      return { id, state: 'failed', reason: verdict.reason };
    } catch (error) {
      settled = true;
      clearMonitors();
      if (timedOut) {
        return await failCard(abortReason(), messageOf(error) || abortReason());
      }
      if (queenAbort !== null) {
        const reason = queenAbort.pause ? queenAbort.reason : 'aborted on request: ' + queenAbort.reason;
        if (queenAbort.pause) return await pauseCard(reason);
        return await failCard(reason, messageOf(error) || reason);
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
      await releaseScope(repo, scope, { signal, session, agent: claimAgent, eventActor, instance });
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
    abortCard,
    abortCardAndWait,
    pauseWorkers,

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
    async listReady(repo, { signal, session, limit = READY_PAGE_LIMIT } = {}) {
      // Bound the page returned to the supervisor: a 100k board must not be
      // materialized in one tool result/drain just to find the free slots.
      const cards = await commands.ready(repo, { signal, session, limit });
      return cards.filter((card) => capFor(repo, card?.role) > 0);
    },

    /**
     * Recover claims left behind by a previous supervisor process. Only cards
     * claimed by this runner identity and not represented by a live worker are
     * touched: their scope announcements are released and the card is reopened
     * with an attempt+1 for normal dispatch. Claims of other agents are never
     * touched.
     * @param {string} repo
     * @param {{ signal?: AbortSignal, session?: object, activeCardIds?: Iterable<string> }} [options]
     * @returns {Promise<{ checked: number, orphans: string[], recovered: string[], failed: object[] }>}
     */
  /**
   * @param {string} repo
   * @param {{ activeCardIds?: Iterable<string>, paused?: boolean, resume?: boolean, signal?: AbortSignal, session?: object }} [options]
   * @returns {Promise<{ checked: number, done: string[], reopened: string[], leadReleased: string[], foreignReleased: string[], failed: object[] }>}
   */
  async reconcileClaims(repo, options = {}) {
    if (typeof repo !== 'string' || repo === '') throw new TypeError('reconcileClaims: repo is required');
    const agentId = config.agent;
    const active = new Set(options.activeCardIds instanceof Set ? options.activeCardIds : (options.activeCardIds ?? []));
    const signal = options.signal;
    const session = options.session;
    const paused = options.paused === true;
    const resume = options.resume === true;
    const claimed = await commands.list(repo, { state: 'claimed', signal, session });
    const cards = Array.isArray(claimed) ? claimed : [];
    const done = [];
    const reopened = [];
    const leadReleased = [];
    const foreignReleased = [];
    const failed = [];
    for (const card of cards) {
      if (card === null || typeof card !== 'object' || typeof card.id !== 'string') continue;
      if (active.has(card.id)) continue;
      const owner = typeof card.owner === 'string' ? card.owner : '';
      const until = typeof card.claimedUntil === 'string' ? Date.parse(card.claimedUntil) : Number.NaN;
      const expired = Number.isFinite(until) && until <= Date.now();
      const isForeign = owner !== agentId;
      const scope = scopeOf(card);
      // Paused repositories keep their own live claims for resume. Foreign
      // owners and expired claims are mechanical exceptions even while paused.
      if (paused && !expired && !isForeign) continue;
      if (isForeign) {
        const isLead = owner === 'lead';
        try {
          appendEvent(repo, {
            ts: new Date().toISOString(),
            actor: 'supervisor',
            kind: isLead ? 'lead_claim_released' : 'foreign_claim_released',
            task: card.id,
            owner: owner === '' ? '(unknown)' : owner,
            action: 'released',
            reason: isLead ? 'lead identity must not hold task claims' : 'claim owner is not the runner identity',
          });
        } catch (error) {
          log('warn', 'recording claim release failed for ' + card.id + ': ' + messageOf(error));
        }
        if (scope.length > 0) {
          await commands.release(repo, scope, { agent: owner === '' ? 'supervisor' : owner, signal, session }).catch(() => {});
        }
        try {
          await commands.reopen(repo, card.id, {
            agent: 'supervisor',
            reason: isLead ? 'released lead claim' : 'released non-runner claim owned by ' + (owner === '' ? '(unknown)' : owner),
            signal,
            session,
          });
          if (isLead) leadReleased.push(card.id);
          else foreignReleased.push(card.id);
        } catch (error) {
          failed.push({ id: card.id, action: 'release-foreign', error: messageOf(error) });
        }
        continue;
      }
      // A superseded task must never be completed/done through stale commit
      // evidence; release the claim so it cannot be dispatched either.
      if (card.superseded === true) {
        if (scope.length > 0) {
          await commands.release(repo, scope, { agent: agentId, signal, session }).catch(() => {});
        }
        try {
          await commands.reopen(repo, card.id, { agent: 'supervisor', reason: 'superseded claim released', signal, session });
          reopened.push(card.id);
        } catch (error) {
          failed.push({ id: card.id, action: 'superseded-reopen', error: messageOf(error) });
        }
        continue;
      }
      const runRecord = readRunRecord(repo, card.id);
      const terminalRun = runRecord !== null
        && ['done', 'failed', 'paused'].includes(runRecord.status);
      // A valid claim is the liveness lease: another runner process or a live
      // worker may own it even though this process's activeRuns does not know it.
      // Never steal it before the lease expires; only a terminal run record makes
      // it safe to reconcile early.
      if (!expired && !terminalRun && !isForeign) continue;
      // A pause keeps in-flight claims for a resume relaunch. Do not reopen them
      // here; the resume path queues them as claimed/resumed and continues.
      if (resume && !expired && !terminalRun && runRecord?.commit === undefined) continue;
      let acceptanceOk = true;
      if (runRecord?.commit && card.acceptance) {
        try {
          const result = await commands.acceptance(repo, card.acceptance, { agent: agentId, signal, session });
          acceptanceOk = result.exitCode === 0;
        } catch {
          acceptanceOk = false;
        }
      }
      if (scope.length > 0) {
        await commands.release(repo, scope, { agent: agentId, signal, session }).catch(() => {});
      }
      if (runRecord?.commit && acceptanceOk) {
        try {
          await commands.done(repo, card.id, { agent: agentId, sha: runRecord.commit, verdict: 'pass', signal, session });
          done.push(card.id);
          log('warn', 'completed orphaned committed task', card.id, 'in', repo);
        } catch (error) {
          failed.push({ id: card.id, action: 'done', error: messageOf(error) });
        }
      } else {
        try {
          const reason = expired ? 'expired claim recovered by supervisor' : 'worker session gone; task reopened by supervisor';
          await commands.reopen(repo, card.id, { agent: 'supervisor', reason, signal, session });
          reopened.push(card.id);
        } catch (error) {
          failed.push({ id: card.id, action: 'reopen', error: messageOf(error) });
        }
      }
    }
    return { checked: cards.length, done, reopened, leadReleased, foreignReleased, failed };
  },
    async recoverOrphans(repo, { signal, session, activeCardIds } = {}) {
      if (typeof repo !== 'string' || repo === '') throw new TypeError('recoverOrphans: repo is required');
      // Keep the legacy entry point consistent with the per-tick reconciler when
      // it is called as a method (the plugin host uses reconcileClaims).
      if (this !== undefined && this !== null && typeof this.reconcileClaims === 'function') {
        const result = await this.reconcileClaims(repo, { signal, session, activeCardIds });
        const orphans = [
          ...(Array.isArray(result.done) ? result.done : []),
          ...(Array.isArray(result.reopened) ? result.reopened : []),
          ...(Array.isArray(result.leadReleased) ? result.leadReleased : []),
          ...(Array.isArray(result.foreignReleased) ? result.foreignReleased : []),
        ];
        return {
          checked: result.checked,
          orphans,
          recovered: [...(Array.isArray(result.done) ? result.done : []), ...(Array.isArray(result.reopened) ? result.reopened : [])],
          failed: Array.isArray(result.failed) ? result.failed : [],
        };
      }
      const agentId = config.agent;
      const claimed = await commands.list(repo, { state: 'claimed', agent: agentId, signal, session });
      const active = new Set();
      if (activeCardIds !== undefined && activeCardIds !== null) {
        for (const id of activeCardIds) active.add(id);
      }
      const cards = Array.isArray(claimed) ? claimed : [];
      const orphans = cards.filter((card) => card !== null
        && typeof card === 'object'
        && card.state === 'claimed'
        && card.owner === agentId
        && typeof card.id === 'string'
        && !active.has(card.id));
      const recovered = [];
      const failed = [];
      for (const card of orphans) {
        const scope = scopeOf(card);
        if (scope.length > 0) {
          try {
            await commands.release(repo, scope, { agent: agentId, signal, session });
          } catch (error) {
            // Announcement release is best-effort; reopen still recovers the card.
            log('warn', 'orphan claim release failed for ' + card.id + ': ' + messageOf(error));
          }
        }
        try {
          await commands.reopen(repo, card.id, {
            reason: ORPHAN_REOPEN_REASON,
            agent: 'supervisor',
            signal,
            session,
          });
          recovered.push(card.id);
          log('warn', 'recovered orphaned claim', card.id, 'in', repo);
        } catch (error) {
          failed.push({ id: card.id, error: messageOf(error) });
          log('warn', 'orphan claim reopen failed for ' + card.id + ': ' + messageOf(error));
        }
      }
      return {
        checked: cards.length,
        orphans: orphans.map((card) => card.id),
        recovered,
        failed,
      };
    },
    /**
     * Claim all ready ids in one CAS call. Returns the successfully claimed ids;
     * a partial/failed batch leaves the rest for per-card fallback/retry.
     */
    async claimCards(repo, cards, options = {}) {
      const ids = (Array.isArray(cards) ? cards : [])
        .map((card) => (typeof card?.id === 'string' ? card.id : null))
        .filter((id) => id !== null);
      if (ids.length === 0) return new Set();
      if (typeof commands.claimMany !== 'function') return null;
      const result = await commands.claimMany(repo, ids, {
        ...options,
        agent: options.agent ?? config.agent,
        ttl: options.ttl ?? config.ttl,
      });
      const claimed = Array.isArray(result?.claimed) ? result.claimed : [];
      return new Set(claimed.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter((id) => typeof id === 'string'));
    },

    /**
     * Run one card end to end. Fresh items are claimed here; retried items
     * arrive with `claimed: true` and reuse the claim if it survived the wait.
     * @param {{ repo: string, card: object, claimed?: boolean, signal?: AbortSignal, parent?: object, session?: object, agent?: string, ttl?: string }} request
     * @returns {Promise<object>} card result
     */
    async runCard({ repo, card, claimed = false, resumed = false, signal, parent, session, agent, ttl }) {
      if (typeof repo !== 'string' || repo === '') throw new TypeError('runCard: repo is required');
      if (card === null || typeof card !== 'object' || typeof card.id !== 'string' || card.id === '') {
        return { id: String(card?.id), state: 'skipped', reason: 'card has no id' };
      }
      const id = card.id;
      const ownerInfo = await parentFor(parent, repo);
      const owner = ownerInfo.agent;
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
        const claim = await commands.claim(repo, id, {
          signal,
          session,
          agent: agentId,
          eventActor: workerActor(fresh.role || card.role),
          instance: id,
          ttl,
        });
        if (claim.exitCode !== 0) {
          return { id, state: 'skipped', reason: tail(claim.stderr || claim.stdout) || 'claim rejected' };
        }
        return await executeCard({
          repo,
          card: fresh,
          before,
          owner,
          agent: agentId,
          parentSource: ownerInfo.source,
          resumed,
          claimDeadline: now() + ttlMs,
          signal,
          session,
        });
      }

      const before = await commands.head(repo, { agent: agentId, signal, session });
      const claimDeadline = Number.isFinite(claimedUntil) ? claimedUntil : now() + ttlMs;
      return await executeCard({
        repo,
        card: fresh,
        before,
        owner,
        agent: agentId,
        parentSource: ownerInfo.source,
        resumed,
        claimDeadline,
        signal,
        session,
      });
    },
  };
}

export { HiveCommandError };
