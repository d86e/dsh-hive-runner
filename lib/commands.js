/**
 * Allowlisted Hive CLI commands.
 *
 * Every command is built from fixed argv templates; user/card-controlled values
 * are validated by regular expression and shell-quoted before they enter the
 * `bash -c` string the shell seam takes. The supervisor only ever runs
 * `hive-tasks ready|claim|show|done|fail`, the hive-consensus
 * `hive guard|release|renew|mode|recall` verbs (plus fixed `git rev-parse HEAD`
 * and a card's own acceptance command).
 *
 * No `node:child_process` here: execution goes through `lib/shell.js`.
 */
import { ROLE_RE } from './config.js';
import { createShellRunner } from './shell.js';

/** A coded failure from the Hive command layer. */
export class HiveCommandError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'HiveCommandError';
    this.code = code;
    this.details = details;
  }
}

/** Exact title rule shown to the model and used in the mechanical rejection. */
export const TASK_TITLE_MESSAGE = '标题只写结果本身：不要仓库/阶段前缀与编号（编号由 id 承载），例如用『实现背景音乐生成』而不是『ai/A5：实现背景音乐生成』';

const PREFIXED_TITLE_RE = /^[^\s:：/]+\/[^\s:：]*\d+\s*[：:]/u;
const NUMBERED_TITLE_RE = /^(?:[A-Za-z]+[-_]?)?\d+\s*[：:]/u;

/**
 * Reject repository/stage prefixes and numeric ids in task titles. The id
 * carries the number; the title must describe only the result.
 * @param {string} title
 * @returns {string} the trimmed title
 */
export function validateTaskTitle(title) {
  const value = typeof title === 'string' ? title.trim() : '';
  if (PREFIXED_TITLE_RE.test(value) || NUMBERED_TITLE_RE.test(value)) {
    throw new HiveCommandError('hive/invalid-argument', TASK_TITLE_MESSAGE);
  }
  return value;
}
export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const TTL_RE = /^\d{1,4}[smhd]$/;
export const SHA_RE = /^[0-9a-f]{7,64}$/;

/** npm package(s) behind each Hive bin; used only when the PATH name is missing. */
export const BIN_PACKAGES = Object.freeze({
  tasks: Object.freeze(['hive-tasks']),
  hive: Object.freeze(['hive-consensus']),
  // `hive roles ...` belongs to the umbrella router (@d86e/hive); the
  // consensus package only owns board/mode/lesson/recall.
  roles: Object.freeze(['@d86e/hive']),
});

/** The executable name inside each published package. */
const BIN_EXECUTABLES = Object.freeze({ tasks: 'hive-tasks', hive: 'hive', roles: 'hive' });

/** Which Hive bin a verb uses; null verbs (git, the card's own acceptance) cap no fallback. */
const VERB_BINS = Object.freeze({
  ready: 'tasks',
  claimMany: 'tasks',
  claim: 'tasks',
  show: 'tasks',
  done: 'tasks',
  fail: 'tasks',
  list: 'tasks',
  add: 'tasks',
  edit: 'tasks',
  split: 'tasks',
  supersede: 'tasks',
  reopen: 'tasks',
  retry: 'tasks',
  remove: 'tasks',
  board: 'hive',
  guard: 'hive',
  release: 'hive',
  renew: 'hive',
  mode: 'hive',
  recall: 'hive',
  lessonAdd: 'hive',
  rolesList: 'roles',
  rolesAdd: 'roles',
  rolesRemove: 'roles',
  syncOnce: 'hive',
  lessonRecord: 'hive',
  head: null,
  acceptance: null,
});

/** Card states accepted by `hive-tasks list --state`. */
export const TASK_STATES = Object.freeze(['pending', 'claimed', 'done', 'failed']);
/** Role names accepted by `hive roles add` / `--role`. */
export const CARD_ROLE_RE = /^[a-z][a-z0-9-]{1,31}$/;
/** Adapters accepted by `hive roles add --adapter`. */
export const ROLE_ADAPTERS = Object.freeze(['dsh', 'claude', 'codex']);
/** Model ids accepted by `hive roles add --model`. */
export const MODEL_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** Lesson statuses accepted by `hive lesson add --status`. */
export const LESSON_STATUSES = Object.freeze(['hypothesis', 'confirmed', 'superseded']);
/** Maximum length of a free-text argument (title, goal, acceptance, lesson text). */
export const TEXT_MAX = 4000;
/** Maximum length of one scope / evidence token. */
export const TOKEN_MAX = 512;
/** Upper bound on repeated flags (scope/after/tag). */
const LIST_MAX = 64;

/** POSIX single-quote one argv token. */
export function quote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

/** Last `max` characters of command output, collapsed to one line. */
export function tail(text, max = 300) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
  return normalized.length <= max ? normalized : '…' + normalized.slice(-max);
}

function needMatch(re, value, name) {
  if (typeof value !== 'string' || !re.test(value)) {
    throw new HiveCommandError('hive/invalid-argument', name + ' must match ' + re);
  }
  return value;
}

/** One required free-text argument, trimmed and bounded; never empty, never NUL-containing. */
function textArg(value, name, max = TEXT_MAX) {
  if (typeof value !== 'string') {
    throw new HiveCommandError('hive/invalid-argument', name + ' must be a string');
  }
  if (value.includes('\u0000')) {
    throw new HiveCommandError('hive/invalid-argument', name + ' must not contain NUL bytes');
  }
  const text = value.trim();
  if (text === '') throw new HiveCommandError('hive/invalid-argument', name + ' must not be empty');
  if (text.length > max) {
    throw new HiveCommandError('hive/invalid-argument', name + ' must be at most ' + max + ' characters');
  }
  return text;
}

/** One optional free-text argument; undefined/null/empty -> null. */
function optionalText(value, name, max = TEXT_MAX) {
  if (value === undefined || value === null || value === '') return null;
  return textArg(value, name, max);
}

/** Repeated string flags (--scope/--after/--tag): trimmed, bounded, deduplicated. */
function listArg(value, name, { max = TOKEN_MAX, items = LIST_MAX } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new HiveCommandError('hive/invalid-argument', name + ' must be an array of strings');
  }
  if (value.length > items) {
    throw new HiveCommandError('hive/invalid-argument', name + ' must have at most ' + items + ' entries');
  }
  const out = [];
  for (const entry of value) {
    const token = textArg(entry, name + ' entry', max);
    if (!out.includes(token)) out.push(token);
  }
  return out;
}

/** One integer argument inside an inclusive range. */
function intArg(value, name, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new HiveCommandError('hive/invalid-argument', name + ' must be an integer in ' + min + '..' + max);
  }
  return value;
}

/** Non-empty, shell-quoted path / scope-key list for hive-consensus verbs. */
function scopeArgs(paths, name) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new HiveCommandError('hive/invalid-argument', name + ' needs at least one path/scope key');
  }
  const keys = paths
    .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
    .map((entry) => entry.trim());
  if (keys.length === 0) throw new HiveCommandError('hive/invalid-argument', name + ' needs a non-empty path/scope key');
  return keys.map(quote).join(' ');
}

/**
 * Build one allowlisted shell command string.
 * @param {'ready'|'claim'|'show'|'done'|'fail'|'board'|'head'|'acceptance'|'guard'|'release'|'renew'|'mode'|'recall'} verb
 * @param {Record<string, unknown>} [args]
 * @param {{ tasks?: string, hive?: string, git?: string }} [bins]
 * @returns {string}
 */
export function buildCommand(verb, args = {}, bins = {}) {
  const tasks = bins.tasks ?? 'hive-tasks';
  const hive = bins.hive ?? 'hive';
  // The umbrella router owns `hive roles`; fall back to the board bin so an
  // operator who configured only one `hive` path still gets the right binary.
  const roles = bins.roles ?? hive;
  const git = bins.git ?? 'git';
  switch (verb) {
    case 'ready': {
      const limit = args.limit;
      if (limit !== undefined && limit !== null && (!Number.isInteger(limit) || limit <= 0 || limit > 10_000)) {
        throw new HiveCommandError('hive/invalid-argument', 'ready.limit must be an integer in 1..10000');
      }
      const role = args.role === undefined || args.role === null ? null : needMatch(ROLE_RE, args.role, 'ready.role');
      const limitFlag = limit === undefined || limit === null ? '' : ' --limit ' + String(limit);
      return tasks + ' ready --json' + limitFlag + (role === null ? '' : ' --role ' + quote(role));
    }
    case 'claimMany': {
      const ids = Array.isArray(args.ids) ? args.ids : [];
      if (ids.length === 0 || ids.length > 1000) throw new HiveCommandError('hive/invalid-argument', 'claimMany.ids must contain 1..1000 task ids');
      for (const id of ids) needMatch(ID_RE, id, 'claimMany.ids entry');
      const agent = needMatch(AGENT_RE, args.agent, 'claimMany.agent');
      const ttl = args.ttl === undefined || args.ttl === null ? '' : ' --ttl ' + quote(needMatch(TTL_RE, args.ttl, 'claimMany.ttl'));
      return tasks + ' claim-many --agent ' + quote(agent) + ' --ids ' + quote(ids.join(',')) + ttl + ' --json';
    }
    case 'claim': {
      const id = needMatch(ID_RE, args.id, 'claim.id');
      const agent = needMatch(AGENT_RE, args.agent, 'claim.agent');
      const ttl = needMatch(TTL_RE, args.ttl, 'claim.ttl');
      return tasks + ' claim ' + quote(id) + ' --agent ' + quote(agent) + ' --ttl ' + quote(ttl);
    }
    case 'show': {
      const id = needMatch(ID_RE, args.id, 'show.id');
      return tasks + ' show ' + quote(id) + ' --json';
    }
    case 'done': {
      const id = needMatch(ID_RE, args.id, 'done.id');
      const sha = needMatch(SHA_RE, args.sha, 'done.sha');
      const verdict = args.verdict ?? 'pass';
      if (verdict !== 'pass' && verdict !== 'fail') {
        throw new HiveCommandError('hive/invalid-argument', 'done.verdict must be pass or fail');
      }
      return tasks + ' done ' + quote(id) + ' --sha ' + quote(sha) + ' --verdict ' + quote(verdict);
    }
    case 'fail': {
      const id = needMatch(ID_RE, args.id, 'fail.id');
      const reason = args.reason === undefined || args.reason === null ? 'runner failure' : String(args.reason);
      return tasks + ' fail ' + quote(id) + ' --reason ' + quote(reason.slice(0, 1000));
    }
    case 'list': {
      const state = args.state === undefined || args.state === null
        ? null
        : needMatch(new RegExp('^(?:' + TASK_STATES.join('|') + ')$'), args.state, 'list.state');
      const role = args.role === undefined || args.role === null ? null : needMatch(CARD_ROLE_RE, args.role, 'list.role');
      return tasks + ' list --json'
        + (state === null ? '' : ' --state ' + quote(state))
        + (role === null ? '' : ' --role ' + quote(role));
    }
    case 'add': {
      const title = validateTaskTitle(textArg(args.title, 'add.title', 300));
      const parts = [tasks, 'add', '--json', '--title', quote(title)];
      const role = args.role === undefined || args.role === null || args.role === ''
        ? null
        : needMatch(CARD_ROLE_RE, args.role, 'add.role');
      if (role !== null) parts.push('--role', quote(role));
      for (const path of listArg(args.scope, 'add.scope')) parts.push('--scope', quote(path));
      for (const dep of listArg(args.after, 'add.after', { max: 128 })) {
        parts.push('--after', quote(needMatch(ID_RE, dep, 'add.after entry')));
      }
      if (args.priority !== undefined && args.priority !== null) {
        parts.push('--priority', String(intArg(args.priority, 'add.priority', -1000, 1000)));
      }
      const goal = optionalText(args.goal, 'add.goal');
      if (goal !== null) parts.push('--goal', quote(goal));
      const acceptance = optionalText(args.acceptance, 'add.acceptance');
      if (acceptance !== null) parts.push('--acceptance', quote(acceptance));
      for (const tag of listArg(args.tags, 'add.tags', { max: 64 })) parts.push('--tag', quote(tag));
      const reviewOf = args.reviewOf === undefined || args.reviewOf === null || args.reviewOf === ''
        ? null
        : needMatch(ID_RE, args.reviewOf, 'add.reviewOf');
      if (reviewOf !== null) parts.push('--review-of', quote(reviewOf));
      // A draft card is a note, not dispatchable work: hive-tasks excludes it
      // from ready/next and it carries no acceptance requirement yet.
      if (args.draft === true) parts.push('--draft');
      return parts.join(' ');
    }
    case 'edit': {
      // hive-tasks 1.9 edit flags: --title/--role/--priority/--acceptance,
      // incremental scope (--scope-add/--scope-remove), --after-set (comma list),
      // --tag +name/-name, --superseded/--no-superseded, optional --reason.
      const id = needMatch(ID_RE, args.id, 'edit.id');
      const parts = [tasks, 'edit', quote(id), '--json'];
      let changes = 0;
      const title = optionalText(args.title, 'edit.title', 300);
      if (title !== null) { parts.push('--title', quote(validateTaskTitle(title))); changes += 1; }
      if (args.role !== undefined && args.role !== null && args.role !== '') {
        parts.push('--role', quote(needMatch(CARD_ROLE_RE, args.role, 'edit.role')));
        changes += 1;
      }
      for (const path of listArg(args.scopeAdd, 'edit.scopeAdd')) { parts.push('--scope-add', quote(path)); changes += 1; }
      for (const path of listArg(args.scopeRemove, 'edit.scopeRemove')) { parts.push('--scope-remove', quote(path)); changes += 1; }
      if (args.afterSet !== undefined && args.afterSet !== null) {
        const deps = Array.isArray(args.afterSet) ? args.afterSet : [];
        const ids = deps.map((dep) => needMatch(ID_RE, dep, 'edit.afterSet entry'));
        parts.push('--after-set', quote(ids.join(',')));
        changes += 1;
      }
      if (args.priority !== undefined && args.priority !== null) {
        parts.push('--priority', String(intArg(args.priority, 'edit.priority', -1000, 1000)));
        changes += 1;
      }
      const acceptance = optionalText(args.acceptance, 'edit.acceptance');
      if (acceptance !== null) { parts.push('--acceptance', quote(acceptance)); changes += 1; }
      for (const mutation of listArg(args.tagMutations, 'edit.tagMutations', { max: 64 })) {
        if (!/^[+-][A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(mutation)) {
          throw new HiveCommandError('hive/invalid-argument', 'edit.tagMutations entries must look like +tag or -tag');
        }
        parts.push('--tag', quote(mutation));
        changes += 1;
      }
      if (args.superseded === true) { parts.push('--superseded'); changes += 1; }
      else if (args.superseded === false) { parts.push('--no-superseded'); changes += 1; }
      if (changes === 0) {
        throw new HiveCommandError('hive/invalid-argument', 'edit needs at least one field to change');
      }
      if (args.superseded === true) {
        const reason = optionalText(args.reason, 'edit.reason', 1000);
        if (reason !== null) parts.push('--reason', quote(reason));
      }
      return parts.join(' ');
    }
    case 'split': {
      // hive-tasks 1.9 split: --into '<json array>' (at least two entries),
      // entries { title, role?, scope?, acceptance?, after? }; the parent is
      // superseded with replacedBy = first child unless --keep is passed.
      const id = needMatch(ID_RE, args.id, 'split.id');
      const into = args.cards;
      if (!Array.isArray(into) || into.length < 2) {
        throw new HiveCommandError('hive/invalid-argument', 'split.cards must be an array of at least two fine-grained cards');
      }
      if (into.length > 32) {
        throw new HiveCommandError('hive/invalid-argument', 'split.cards must have at most 32 entries; split in rounds');
      }
      const allowed = new Set(['title', 'role', 'scope', 'acceptance', 'after']);
      const cards = into.map((entry, index) => {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new HiveCommandError('hive/invalid-argument', 'split.cards[' + index + '] must be an object');
        }
        for (const key of Object.keys(entry)) {
          if (!allowed.has(key)) {
            throw new HiveCommandError(
              'hive/invalid-argument',
              'split.cards[' + index + '].' + key + ' is not supported by hive-tasks 1.9 (title/role/scope/acceptance/after only)',
            );
          }
        }
        const card = { title: validateTaskTitle(textArg(entry.title, 'split.cards[' + index + '].title', 300)) };
        if (entry.role !== undefined) card.role = needMatch(CARD_ROLE_RE, entry.role, 'split.cards[' + index + '].role');
        if (entry.scope !== undefined) card.scope = listArg(entry.scope, 'split.cards[' + index + '].scope');
        if (entry.acceptance !== undefined) card.acceptance = textArg(entry.acceptance, 'split.cards[' + index + '].acceptance');
        if (entry.after !== undefined) {
          card.after = listArg(entry.after, 'split.cards[' + index + '].after', { max: 128 })
            .map((dep) => needMatch(ID_RE, dep, 'split.cards[' + index + '].after entry'));
        }
        return card;
      });
      const json = JSON.stringify(cards);
      if (json.length > 24_000) {
        throw new HiveCommandError('hive/invalid-argument', 'split.cards JSON is too large (limit 24000 characters)');
      }
      const reason = optionalText(args.reason, 'split.reason', 1000);
      return tasks + ' split ' + quote(id) + ' --into ' + quote(json) + ' --json'
        + (reason === null ? '' : ' --reason ' + quote(reason));
    }
    case 'supersede': {
      const id = needMatch(ID_RE, args.id, 'supersede.id');
      const reason = textArg(args.reason, 'supersede.reason', 1000);
      const parts = [tasks, 'supersede', quote(id), '--json', '--reason', quote(reason)];
      if (args.replacedBy !== undefined && args.replacedBy !== null && args.replacedBy !== '') {
        parts.push('--replaced-by', quote(needMatch(ID_RE, args.replacedBy, 'supersede.replacedBy')));
      }
      return parts.join(' ');
    }
    case 'reopen': {
      const id = needMatch(ID_RE, args.id, 'reopen.id');
      const reason = args.reason === undefined || args.reason === null || args.reason === ''
        ? null
        : textArg(args.reason, 'reopen.reason', 1000);
      return tasks + ' reopen ' + quote(id) + ' --json' + (reason === null ? '' : ' --reason ' + quote(reason));
    }
    case 'retry': {
      const id = needMatch(ID_RE, args.id, 'retry.id');
      return tasks + ' retry ' + quote(id) + ' --json';
    }
    case 'remove': {
      const id = needMatch(ID_RE, args.id, 'remove.id');
      // No --force: a claimed card must be released by its owner (or expire)
      // before the queen may delete it; the CLI refuses instead of destroying work.
      return tasks + ' rm ' + quote(id);
    }
    case 'board':
      return hive + ' board --json';
    case 'guard': {
      const keys = scopeArgs(args.paths, 'guard.paths');
      const agent = ' --agent ' + quote(needMatch(AGENT_RE, args.agent, 'guard.agent'));
      const task = args.id === undefined || args.id === null ? '' : ' --task ' + quote(needMatch(ID_RE, args.id, 'guard.id'));
      const ttl = args.ttl === undefined || args.ttl === null ? '' : ' --ttl ' + quote(needMatch(TTL_RE, args.ttl, 'guard.ttl'));
      return hive + ' guard ' + keys + agent + task + ttl + ' --json';
    }
    case 'release':
      return hive + ' release ' + scopeArgs(args.paths, 'release.paths')
        + (args.agent === undefined || args.agent === null ? '' : ' --agent ' + quote(needMatch(AGENT_RE, args.agent, 'release.agent')));
    case 'renew':
      return hive + ' renew ' + scopeArgs(args.paths, 'renew.paths')
        + ' --agent ' + quote(needMatch(AGENT_RE, args.agent, 'renew.agent'))
        + ' --ttl ' + quote(needMatch(TTL_RE, args.ttl, 'renew.ttl'));
    case 'mode':
      return hive + ' mode';
    case 'recall': {
      if (typeof args.query !== 'string' || args.query.trim() === '') {
        throw new HiveCommandError('hive/invalid-argument', 'recall.query must be a non-empty string');
      }
      return hive + ' recall ' + quote(args.query.trim()) + ' --json';
    }
    case 'lessonAdd': {
      const text = textArg(args.text, 'lessonAdd.text');
      const scope = args.scope === undefined || args.scope === null || args.scope === ''
        ? null
        : textArg(args.scope, 'lessonAdd.scope', TOKEN_MAX);
      const evidence = args.evidence === undefined || args.evidence === null || args.evidence === ''
        ? null
        : textArg(args.evidence, 'lessonAdd.evidence', TOKEN_MAX);
      const status = args.status === undefined || args.status === null || args.status === ''
        ? null
        : needMatch(new RegExp('^(?:' + LESSON_STATUSES.join('|') + ')$'), args.status, 'lessonAdd.status');
      const parts = [hive, 'lesson', 'add'];
      if (scope !== null) parts.push('--scope', quote(scope));
      if (evidence !== null) parts.push('--evidence', quote(evidence));
      if (status !== null) parts.push('--status', quote(status));
      parts.push(quote(text));
      return parts.join(' ');
    }
    case 'rolesList':
      return roles + ' roles list --json';
    case 'rolesAdd': {
      const name = needMatch(CARD_ROLE_RE, args.name, 'rolesAdd.name');
      const parts = [roles, 'roles', 'add', quote(name)];
      const adapter = args.adapter === undefined || args.adapter === null || args.adapter === ''
        ? null
        : needMatch(new RegExp('^(?:' + ROLE_ADAPTERS.join('|') + ')$'), args.adapter, 'rolesAdd.adapter');
      if (adapter !== null) parts.push('--adapter', quote(adapter));
      const model = args.model === undefined || args.model === null || args.model === ''
        ? null
        : needMatch(MODEL_RE, args.model, 'rolesAdd.model');
      if (model !== null) parts.push('--model', quote(model));
      const prompt = args.prompt === undefined || args.prompt === null || args.prompt === ''
        ? null
        : textArg(args.prompt, 'rolesAdd.prompt', TOKEN_MAX);
      if (prompt !== null) parts.push('--prompt', quote(prompt));
      const description = optionalText(args.description, 'rolesAdd.description', 2000);
      if (description !== null) parts.push('--description', quote(description));
      if (args.force === true) parts.push('--force');
      return parts.join(' ');
    }
    case 'rolesRemove': {
      const name = needMatch(CARD_ROLE_RE, args.name, 'rolesRemove.name');
      return roles + ' roles rm ' + quote(name);
    }
    case 'head':
      return git + ' rev-parse HEAD';
    case 'syncOnce':
      return hive + ' sync once';
    case 'lessonRecord': {
      const ids = Array.isArray(args.lessons) ? args.lessons : [];
      if (ids.length === 0 || ids.length > 100) throw new HiveCommandError('hive/invalid-argument', 'lessonRecord.lessons must contain 1..100 ids');
      for (const id of ids) {
        if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) throw new HiveCommandError('hive/invalid-argument', 'lessonRecord.lessons has an invalid id');
      }
      const outcome = args.outcome === 'pass' ? 'pass' : args.outcome === 'fail' ? 'fail' : null;
      if (outcome === null) throw new HiveCommandError('hive/invalid-argument', 'lessonRecord.outcome must be pass or fail');
      if (typeof args.task !== 'string' || !ID_RE.test(args.task)) throw new HiveCommandError('hive/invalid-argument', 'lessonRecord.task must be a task id');
      return hive + ' lesson record --lessons ' + quote(ids.join(',')) + ' --outcome ' + outcome + ' --task ' + quote(args.task);
    }
    case 'commitMessage': {
      if (typeof args.sha !== 'string' || !SHA_RE.test(args.sha)) {
        throw new HiveCommandError('hive/invalid-argument', 'commitMessage.sha must be a full git SHA');
      }
      return git + ' log -1 --format=%B ' + quote(args.sha);
    }
    case 'acceptance': {
      if (typeof args.command !== 'string' || args.command.trim() === '') {
        throw new HiveCommandError('hive/invalid-argument', 'acceptance.command must be a non-empty string');
      }
      return 'sh -c ' + quote(args.command);
    }
    default:
      throw new HiveCommandError('hive/unknown-command', 'unknown Hive command ' + JSON.stringify(verb));
  }
}

/**
 * The npx fallback for one allowlisted command: the same argv, prefixed with
 * `npx -y -p <published package> ... <bin>`. Only a bare PATH name gets a
 * fallback; an explicitly configured absolute path is the operator's choice.
 * @param {'ready'|'claim'|'show'|'done'|'fail'|'board'|'head'|'acceptance'|'guard'|'release'|'renew'|'mode'|'recall'} verb
 * @param {Record<string, unknown>} [args]
 * @param {{ tasks?: string, hive?: string, git?: string }} [bins]
 * @returns {string | null} the fallback command string, or null when none applies.
 */
export function npxFallbackCommand(verb, args = {}, bins = {}) {
  const key = VERB_BINS[verb];
  if (key === undefined || key === null) return null;
  const executable = typeof bins[key] === 'string' && bins[key] !== '' ? bins[key] : BIN_EXECUTABLES[key];
  if (executable.includes('/') || executable.includes('\\')) return null;
  const packages = BIN_PACKAGES[key];
  if (packages === undefined) return null;
  const prefix = ['npx', '-y', ...packages.flatMap((pkg) => ['-p', pkg]), BIN_EXECUTABLES[key]].map(quote).join(' ');
  const command = buildCommand(verb, args, bins);
  return prefix + command.slice(executable.length);
}

/** True when a shell result means the executable itself was missing. */
export function missingBinary(result) {
  if (result === undefined || result === null) return false;
  if (result.exitCode === 127) return true;
  return /command not found|: not found|No such file or directory/i.test(String(result.stderr ?? ''));
}

/** Actionable install hint for a bin whose PATH name and npx fallback both failed. */
export function missingBinaryHint(verb, bins = {}) {
  const key = VERB_BINS[verb];
  if (key === undefined || key === null) return null;
  const configured = typeof bins[key] === 'string' && bins[key] !== '' ? bins[key] : BIN_EXECUTABLES[key];
  const packages = BIN_PACKAGES[key];
  const configKey = key === 'tasks' ? 'tasksBin' : key === 'roles' ? 'rolesBin' : 'hiveBin';
  return '[hive-runner] ' + configured + ' was not found on the shell PATH and the npx fallback did not run it; '
    + 'install it with "npm i -g ' + packages.join(' ') + '" or set ' + configKey + '.';
}

/** Append one diagnostic line to a result's stderr without dropping the CLI output. */
export function appendStderr(result, line) {
  const stderr = String(result.stderr ?? '');
  return { ...result, stderr: stderr === '' ? line : stderr.replace(/\s+$/, '') + '\n' + line };
}

function parseJson(text, label) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new HiveCommandError('hive/bad-json', label + ' did not return JSON: ' + tail(trimmed));
  }
}

function failure(result, label) {
  const detail = result.stderr.trim() !== '' ? result.stderr : result.stdout;
  return new HiveCommandError(
    'hive/exec-failed',
    label + ' exited ' + String(result.exitCode) + (result.timedOut ? ' (timed out)' : '') + ': ' + tail(detail),
    { command: result.command, exitCode: result.exitCode, timedOut: result.timedOut, stdout: result.stdout, stderr: result.stderr },
  );
}

/**
 * Bind the command allowlist to one shell runner and one config.
 * @param {{ ctx: object, config: object }} options
 */
export function createCommands({ ctx, config }) {
  const run = createShellRunner({ ctx, config });
  const bins = {
    tasks: config.tasksBin,
    hive: config.hiveBin,
    roles: config.rolesBin ?? config.hiveBin,
    git: config.gitBin,
  };

  /** Execute one allowlisted verb. @returns {Promise<object>} the raw shell result */
  async function execute(verb, args, options = {}) {
    const command = buildCommand(verb, args, bins);
    // Every Hive/git command carries the claim identity explicitly. Per-card
    // Hive calls also carry a per-card `HIVE_INSTANCE` (the card id), so
    // concurrent workers of one runner are distinct announcers on the consensus
    // board instead of looking like the same instance.
    const env = { HIVE_AGENT: options.agent ?? config.agent };
    if (typeof options.eventActor === 'string' && options.eventActor.trim() !== '') {
      env.HIVE_EVENT_ACTOR = options.eventActor.trim();
    }
    const instance = typeof options.instance === 'string' ? options.instance.trim() : '';
    if (instance !== '') env.HIVE_INSTANCE = instance;
    const shellOptions = {
      workdir: options.repo,
      signal: options.signal,
      session: options.session,
      timeoutMs: options.timeoutMs ?? config.cliTimeoutMs,
      env: { ...env, ...(options.env ?? {}) },
    };
    let result = await run(command, shellOptions);
    if (!missingBinary(result)) return result;
    const fallback = npxFallbackCommand(verb, args, bins);
    if (fallback === null) {
      const hint = missingBinaryHint(verb, bins);
      return hint === null ? result : appendStderr(result, hint);
    }
    result = await run(fallback, shellOptions);
    if (!missingBinary(result)) return result;
    const hint = missingBinaryHint(verb, bins);
    return hint === null ? result : appendStderr(result, hint);
  }

  return {
    /** Raw shell runner (used by tests and diagnostics). */
    run,
    /** Read-only git command in another repository (used by cross-repo watches). */
    async gitRead(repo, argv, options = {}) {
      const command = bins.git + ' ' + argv.map((arg) => quote(String(arg))).join(' ');
      const result = await run(command, {
        workdir: repo,
        signal: options.signal,
        session: options.session,
        timeoutMs: options.timeoutMs ?? config.cliTimeoutMs,
      });
      if (result.exitCode !== 0) {
        const detail = result.stderr.trim() !== '' ? result.stderr : result.stdout;
        throw new Error('git read failed (' + String(result.exitCode) + '): ' + tail(detail));
      }
      return result.stdout;
    },
    /** `hive-tasks ready --json [--limit N] [--role R]` -> parsed card array. */
    async ready(repo, options = {}) {
      const result = await execute('ready', { limit: options.limit, role: options.role }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks ready');
      const cards = parseJson(result.stdout, 'hive-tasks ready');
      if (cards === null) return [];
      if (!Array.isArray(cards)) throw new HiveCommandError('hive/bad-json', 'hive-tasks ready returned a non-array');
      return cards;
    },
    /** Raw claim result: a non-zero exit means the card is contended/stale, not a supervisor failure. */
    async claim(repo, id, options = {}) {
      return execute('claim', {
        id,
        agent: options.agent ?? config.agent,
        ttl: options.ttl ?? config.ttl,
      }, { ...options, repo });
    },
    /** Batch CAS claim: one CLI call for a round's ready ids. */
    async claimMany(repo, ids, options = {}) {
      const result = await execute('claimMany', {
        ids,
        agent: options.agent ?? config.agent,
        ttl: options.ttl ?? config.ttl,
      }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks claim-many');
      const value = parseJson(result.stdout, 'hive-tasks claim-many');
      if (Array.isArray(value)) return { claimed: value, failed: [] };
      if (value !== null && typeof value === 'object') {
        const claimed = Array.isArray(value.claimed) ? value.claimed : Array.isArray(value.claimedIds) ? value.claimedIds : [];
        const failed = Array.isArray(value.failed) ? value.failed : [];
        return { claimed, failed, raw: value };
      }
      return { claimed: [], failed: [] };
    },
    /** `hive-tasks show <id> --json` -> parsed card (null when the CLI prints nothing). */
    async show(repo, id, options = {}) {
      const result = await execute('show', { id }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks show ' + id);
      return parseJson(result.stdout, 'hive-tasks show');
    },
    async done(repo, id, options = {}) {
      const result = await execute('done', { id, sha: options.sha, verdict: options.verdict ?? 'pass' }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks done ' + id);
      return result;
    },
    async fail(repo, id, options = {}) {
      const result = await execute('fail', { id, reason: options.reason }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks fail ' + id);
      return result;
    },
    /** Current commit sha of the repository. */
    async head(repo, options = {}) {
      const result = await execute('head', {}, { ...options, repo, timeoutMs: options.timeoutMs ?? config.headTimeoutMs });
      if (result.exitCode !== 0) throw failure(result, 'git rev-parse HEAD');
      const sha = result.stdout.trim();
      if (!SHA_RE.test(sha)) throw new HiveCommandError('hive/bad-head', 'git rev-parse HEAD returned ' + JSON.stringify(sha));
      return sha;
    },
    /** Record injected lesson outcomes (best effort; the caller handles failures). */
    async lessonRecord(repo, lessons, outcome, task, options = {}) {
      const result = await execute('lessonRecord', { lessons, outcome, task }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive lesson record');
      return result;
    },
    /** \`hive sync once\` for a distributed worker; failure is a sync/round error. */
    async syncOnce(repo, options = {}) {
      const result = await execute('syncOnce', {}, { ...options, repo, timeoutMs: options.timeoutMs ?? config.cliTimeoutMs });
      if (result.exitCode !== 0) throw failure(result, 'hive sync once');
      return result;
    },
    /** Full commit message for a SHA (used for merge-conflict trailers). */
    async commitMessage(repo, sha, options = {}) {
      const result = await execute('commitMessage', { sha }, { ...options, repo, timeoutMs: options.timeoutMs ?? config.headTimeoutMs });
      if (result.exitCode !== 0) throw failure(result, 'git log -1 --format=%B ' + sha);
      return result.stdout;
    },
    /** Card acceptance command; returns the raw result because a non-zero exit is a card verdict, not an error. */
    async acceptance(repo, command, options = {}) {
      return execute('acceptance', { command }, { ...options, repo, timeoutMs: options.timeoutMs ?? config.acceptanceTimeoutMs });
    },
    /** `hive board --json` -> parsed array. */
    async board(repo, options = {}) {
      const result = await execute('board', {}, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive board');
      const value = parseJson(result.stdout, 'hive board');
      return value ?? [];
    },
    /**
     * `hive guard <scope...> --task <id> --ttl <ttl> --json`: announce the
     * card's scope and publish the board as working. hive-consensus 1.5.0 never
     * blocks on an announcement, so the raw result is returned as-is; the
     * `--json` document carries the advisory `overlaps` array the runner
     * records, and a non-zero exit is only an unexpected CLI problem.
     */
    async guard(repo, paths, options = {}) {
      return execute('guard', {
        paths,
        agent: options.agent ?? config.agent,
        id: options.taskId,
        ttl: options.ttl ?? config.ttl,
      }, { ...options, repo });
    },
    /** `hive release <scope...> --agent A`: clear our announcements (best effort). */
    async release(repo, paths, options = {}) {
      return execute('release', { paths, agent: options.agent ?? config.agent }, { ...options, repo });
    },
    /** `hive renew <scope...> --agent A --ttl T`: refresh announcements we already published. */
    async renew(repo, paths, options = {}) {
      return execute('renew', {
        paths,
        agent: options.agent ?? config.agent,
        ttl: options.ttl ?? config.ttl,
      }, { ...options, repo });
    },
    /** `hive mode` -> `{ mode: 'free' | 'freeze' | ..., reason }`. */
    async mode(repo, options = {}) {
      const result = await execute('mode', {}, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive mode');
      const text = result.stdout.trim();
      const match = /^([a-z_-]+)(?:\s*\((.*)\))?/i.exec(text);
      if (match === null) throw new HiveCommandError('hive/bad-mode', 'hive mode returned ' + JSON.stringify(text));
      return { mode: match[1].toLowerCase(), reason: match[2] ?? '' };
    },
    /** `hive recall <query> --json` -> parsed lesson array. */
    async recall(repo, query, options = {}) {
      const result = await execute('recall', { query }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive recall');
      const value = parseJson(result.stdout, 'hive recall');
      return Array.isArray(value) ? value : [];
    },
    /** `hive-tasks list --json [--state S] [--role R]` -> parsed card array. */
    async list(repo, options = {}) {
      const result = await execute('list', { state: options.state, role: options.role }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks list');
      const value = parseJson(result.stdout, 'hive-tasks list');
      return Array.isArray(value) ? value : [];
    },
    /** `hive-tasks add ...` -> the created card (parsed from --json output). */
    async add(repo, card, options = {}) {
      const args = {
        title: card.title,
        role: card.role,
        scope: card.scope,
        after: card.after,
        priority: card.priority,
        goal: card.goal,
        acceptance: card.acceptance,
        tags: card.tags,
        reviewOf: card.reviewOf,
        draft: card.draft,
      };
      const result = await execute('add', args, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks add');
      const value = parseJson(result.stdout, 'hive-tasks add');
      return value !== null && typeof value === 'object' ? value : null;
    },
    /** `hive-tasks edit <id> [flags]` -> the updated card (partial update). */
    async edit(repo, id, patch, options = {}) {
      const result = await execute('edit', { id, ...patch }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks edit ' + id);
      return parseJson(result.stdout, 'hive-tasks edit');
    },
    /** `hive-tasks split <id> --into '<json>'` -> { task, cards }. */
    async split(repo, id, cards, options = {}) {
      const result = await execute('split', { id, cards, reason: options.reason }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks split ' + id);
      return parseJson(result.stdout, 'hive-tasks split');
    },
    /** `hive-tasks supersede <id> --reason R [--replaced-by ID]` -> the marked card. */
    async supersede(repo, id, options = {}) {
      const result = await execute('supersede', {
        id,
        reason: options.reason,
        replacedBy: options.replacedBy,
      }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks supersede ' + id);
      return parseJson(result.stdout, 'hive-tasks supersede');
    },
    /** `hive-tasks reopen <id> [--reason R]` -> the reopened card. */
    async reopen(repo, id, options = {}) {
      const result = await execute('reopen', { id, reason: options.reason }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks reopen ' + id);
      return parseJson(result.stdout, 'hive-tasks reopen');
    },
    /** `hive-tasks retry <id>` -> the retried card. */
    async retry(repo, id, options = {}) {
      const result = await execute('retry', { id }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks retry ' + id);
      return parseJson(result.stdout, 'hive-tasks retry');
    },
    /** `hive-tasks rm <id>`: delete a card; the CLI refuses a claimed card. */
    async remove(repo, id, options = {}) {
      const result = await execute('remove', { id }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive-tasks rm ' + id);
      return result.stdout.trim();
    },
    /** `hive lesson add [--scope G] [--evidence E] [--status S] <text>`. */
    async lessonAdd(repo, lesson, options = {}) {
      const result = await execute('lessonAdd', {
        text: lesson.text,
        scope: lesson.scope,
        evidence: lesson.evidence,
        status: lesson.status,
      }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive lesson add');
      return result.stdout.trim();
    },
    /** `hive roles list --json` -> parsed role rows. */
    async rolesList(repo, options = {}) {
      const result = await execute('rolesList', {}, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive roles list');
      const value = parseJson(result.stdout, 'hive roles list');
      return Array.isArray(value) ? value : [];
    },
    /** `hive roles add <name> [...]`; returns the CLI output. */
    async rolesAdd(repo, role, options = {}) {
      const result = await execute('rolesAdd', {
        name: role.name,
        adapter: role.adapter,
        model: role.model,
        prompt: role.prompt,
        description: role.description,
        force: role.force,
      }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive roles add');
      return result.stdout.trim();
    },
    /** `hive roles rm <name>`; returns the CLI output. */
    async rolesRemove(repo, name, options = {}) {
      const result = await execute('rolesRemove', { name }, { ...options, repo });
      if (result.exitCode !== 0) throw failure(result, 'hive roles rm');
      return result.stdout.trim();
    },
  };
}

export { createShellRunner };