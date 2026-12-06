/**
 * Queen action log: appends review decisions to `<repo>/.hive/events.jsonl`.
 *
 * The queen is a coordinator, not a worker: when it reviews an accepted card it
 * records a durable `arch_review` event `{ card, verdict, findings }` instead of
 * editing the card (the four card states stay untouched). The panel already
 * tails `.hive/events.jsonl`, so the review is visible there and to every later
 * patrol; `hive events` (read side) exposes the same file to the model.
 *
 * Append-only: records are never rewritten. A rejected review is a fact; the
 * remediation is one or more new cards plus a `reopen --reason`.
 *
 * @module dsh-hive-runner/events
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ID_RE } from './commands.js';

/** Repository-relative event log. */
export const EVENTS_FILE = path.join('.hive', 'events.jsonl');
/** Event kind written by the architecture-review gate. */
export const ARCH_REVIEW_KIND = 'arch_review';
/** Review verdicts. */
export const ARCH_VERDICTS = Object.freeze(['pass', 'reject']);
/** Maximum findings per review. */
export const FINDINGS_MAX = 20;
/** Maximum length of one finding. */
export const FINDING_MAX = 500;
/** Default read limit. */
export const EVENTS_READ_MAX = 200;

function text(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Resolve the event log path, rejecting a repo that is not a usable directory path. */
export function eventsPath(repo) {
  if (typeof repo !== 'string' || repo.trim() === '') throw new TypeError('eventsPath: repo is required');
  if (repo.includes('\u0000')) throw new TypeError('eventsPath: repo must not contain NUL bytes');
  if (!path.isAbsolute(repo.trim())) throw new TypeError('eventsPath: repo must be an absolute path');
  return path.resolve(repo, EVENTS_FILE);
}

/**
 * Normalize the review findings: an array of actionable strings.
 * Reject decisions must have at least one finding — "不符合架构" is not a review.
 * @param {unknown} value
 * @param {string} verdict
 * @returns {string[]}
 */
export function normalizeFindings(value, verdict) {
  if (!Array.isArray(value)) throw new TypeError('findings must be an array of strings');
  if (value.length > FINDINGS_MAX) throw new TypeError('findings must have at most ' + FINDINGS_MAX + ' entries');
  const findings = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new TypeError('every finding must be a string');
    if (entry.includes('\u0000')) throw new TypeError('a finding must not contain NUL bytes');
    const finding = text(entry, FINDING_MAX + 1);
    if (finding.length > FINDING_MAX) throw new TypeError('a finding must be at most ' + FINDING_MAX + ' characters');
    if (finding === '') continue;
    findings.push(finding);
  }
  if (verdict === 'reject' && findings.length === 0) {
    throw new TypeError('a reject review needs at least one actionable finding (file + what to change)');
  }
  return findings;
}

/** Append one validated event; returns the stored record. */
export function appendEvent(repo, event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    throw new TypeError('appendEvent: event must be an object');
  }
  const file = eventsPath(repo);
  // Resolve symlinks before writing: a `.hive` symlink must never redirect the
  // append outside the repository that owns the event log.
  const root = fs.realpathSync(repo);
  const dir = path.join(root, path.dirname(EVENTS_FILE));
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync(dir);
  if (realDir !== dir) throw new Error('event path escapes repository: ' + repo);
  fs.appendFileSync(path.join(realDir, path.basename(file)), JSON.stringify(event) + '\n');
  return event;
}

/**
 * Build and append one architecture-review event.
 * @param {string} repo
 * @param {{ card: string, verdict: string, findings?: string[], summary?: string, actor?: string, at?: number }} review
 * @returns {{ ts: string, actor: string, kind: string, task: string, verdict: string, findings: string[], summary?: string }}
 */
export function appendArchReview(repo, review = {}) {
  const card = typeof review.card === 'string' ? review.card.trim() : '';
  if (!ID_RE.test(card)) throw new TypeError('card must be a task id matching ' + String(ID_RE));
  const verdict = typeof review.verdict === 'string' ? review.verdict.trim() : '';
  if (!ARCH_VERDICTS.includes(verdict)) throw new TypeError('verdict must be pass or reject');
  const findings = normalizeFindings(review.findings ?? [], verdict);
  const event = {
    ts: new Date(Number.isFinite(review.at) ? review.at : Date.now()).toISOString(),
    actor: text(review.actor ?? 'queen', 64) || 'queen',
    kind: ARCH_REVIEW_KIND,
    task: card,
    verdict,
    findings,
  };
  const summary = text(review.summary ?? '', 300);
  if (summary !== '') event.summary = summary;
  return appendEvent(repo, event);
}


/** Event kind written whenever the supervisor persists role limits. */
export const LIMITS_CHANGED_KIND = 'limits_changed';

/**
 * Append one limits_changed audit event with the persisted map before and after.
 * @param {string} repo
 * @param {{ before?: Record<string, number>, after?: Record<string, number>, at?: number }} change
 * @returns {object} the stored record
 */
export function appendLimitsChanged(repo, change = {}) {
  const event = {
    ts: new Date(Number.isFinite(change.at) ? change.at : Date.now()).toISOString(),
    actor: text(change.actor ?? 'supervisor', 64) || 'supervisor',
    kind: LIMITS_CHANGED_KIND,
    before: { ...(change.before ?? {}) },
    after: { ...(change.after ?? {}) },
    requested: { ...(change.requested ?? {}) },
  };
  if (typeof change.caller === 'string' && change.caller !== '') event.caller = text(change.caller, 200);
  if (typeof change.source === 'string' && change.source !== '') event.source = text(change.source, 64);
  if (change.args !== undefined && change.args !== null) event.args = change.args;
  return appendEvent(repo, event);
}



/** Event kind written when the queen changes the in-memory runtime concurrency. */
export const CONCURRENCY_CHANGED_KIND = 'concurrency_changed';

/**
 * Append a concurrency_changed event. The persistent cap is unchanged.
 * @param {string} repo
 * @param {{ before?: object, after?: object, cap?: object, runtime?: object, effective?: object, actor?: string, caller?: string, reason?: string, args?: object, at?: number }} change
 * @returns {object}
 */
export function appendConcurrencyChanged(repo, change = {}) {
  const event = {
    ts: new Date(Number.isFinite(change.at) ? change.at : Date.now()).toISOString(),
    actor: text(change.actor ?? 'queen', 64) || 'queen',
    kind: CONCURRENCY_CHANGED_KIND,
    before: change.before ?? null,
    after: change.after ?? null,
    cap: { ...(change.cap ?? {}) },
    runtime: { ...(change.runtime ?? {}) },
    effective: { ...(change.effective ?? {}) },
  };
  if (typeof change.caller === 'string' && change.caller !== '') event.caller = text(change.caller, 200);
  if (typeof change.reason === 'string' && change.reason !== '') event.reason = text(change.reason, 600);
  if (change.ok === false) event.ok = false;
  if (typeof change.error === 'string' && change.error !== '') event.error = text(change.error, 600);
  if (change.rejected !== undefined && change.rejected !== null) event.rejected = change.rejected;
  if (change.args !== undefined && change.args !== null) event.args = change.args;
  return appendEvent(repo, event);
}

/** Event kind written by every queen intervention. */
export const INTERVENTION_KIND = 'queen_intervention';
/** Event kind written when a card needs a human decision. */
export const ESCALATION_KIND = 'queen_escalation';
/** Event kind written when the queen tries to delegate coding directly. */
export const QUEEN_BOUNDARY_KIND = 'queen_boundary_violation';
/** Model-facing correction carried by a boundary violation. */
export const QUEEN_BOUNDARY_MESSAGE = '女王可以用 hive_* 与只读工具，实现请交给 worker';
/** Intervention actions the queen may record. */
export const INTERVENTION_ACTIONS = Object.freeze([
  'reopen', 'split', 'reassign', 'pause', 'fail', 'guide', 'remove', 'rebuild', 'escalate',
]);
/** A card is escalated after this many recorded interventions without progress. */
export const INTERVENTION_ESCALATE_AFTER = 3;
/** The same card may be rebuilt (deleted + recreated) at most this many times. */
export const REBUILD_LIMIT = 2;

/**
 * Append one `queen_intervention` event: `{ card, action, reason }` plus the
 * extra action-specific fields (for example `newCards` for a split).
 * @param {string} repo
 * @param {{ card: string, action: string, reason?: string, actor?: string, at?: number } & Record<string, unknown>} intervention
 * @returns {object} the stored event
 */
export function appendIntervention(repo, intervention = {}) {
  const card = typeof intervention.card === 'string' ? intervention.card.trim() : '';
  if (!ID_RE.test(card)) throw new TypeError('card must be a task id matching ' + String(ID_RE));
  const action = typeof intervention.action === 'string' ? intervention.action.trim() : '';
  if (!INTERVENTION_ACTIONS.includes(action)) {
    throw new TypeError('action must be one of ' + INTERVENTION_ACTIONS.join(', '));
  }
  const reason = typeof intervention.reason === 'string' ? intervention.reason.trim() : '';
  if (reason === '') throw new TypeError('a queen intervention must record a reason (the guidance for the next attempt)');
  const event = {
    ts: new Date(Number.isFinite(intervention.at) ? intervention.at : Date.now()).toISOString(),
    actor: text(intervention.actor ?? 'queen', 64) || 'queen',
    kind: INTERVENTION_KIND,
    task: card,
    action,
    reason: reason.slice(0, 2000),
  };
  if (Array.isArray(intervention.newCards) && intervention.newCards.length > 0) {
    event.newCards = intervention.newCards.filter((id) => typeof id === 'string' && ID_RE.test(id));
  }
  if (typeof intervention.sessionId === 'string' && intervention.sessionId !== '') {
    event.sessionId = intervention.sessionId;
  }
  // Deleting a card must never make it disappear silently: the event carries
  // the card's title, state and scope so the panel's event tail (and the queen's
  // later report) still show what was removed and why.
  const removed = intervention.removed;
  if (removed !== null && typeof removed === 'object' && !Array.isArray(removed)) {
    const snapshot = {};
    if (typeof removed.title === 'string') snapshot.title = text(removed.title, 300);
    if (typeof removed.state === 'string') snapshot.state = text(removed.state, 32);
    if (Array.isArray(removed.scope)) {
      snapshot.scope = removed.scope.filter((entry) => typeof entry === 'string').slice(0, 64).map((entry) => text(entry, 512));
    }
    if (typeof removed.reason === 'string' && removed.reason !== '') snapshot.reason = text(removed.reason, 600);
    if (Object.keys(snapshot).length > 0) event.removed = snapshot;
  }
  return appendEvent(repo, event);
}

/**
 * Append one `queen_escalation` event: the card needs a human decision.
 * @param {string} repo
 * @param {{ card: string, reason: string, interventions?: number, actor?: string, at?: number }} escalation
 * @returns {object}
 */
export function appendEscalation(repo, escalation = {}) {
  const card = typeof escalation.card === 'string' ? escalation.card.trim() : '';
  if (!ID_RE.test(card)) throw new TypeError('card must be a task id matching ' + String(ID_RE));
  const reason = text(escalation.reason ?? '', 2000);
  if (reason === '') throw new TypeError('an escalation must explain where the card is stuck');
  const event = {
    ts: new Date(Number.isFinite(escalation.at) ? escalation.at : Date.now()).toISOString(),
    actor: text(escalation.actor ?? 'queen', 64) || 'queen',
    kind: ESCALATION_KIND,
    task: card,
    reason,
  };
  if (Number.isInteger(escalation.interventions) && escalation.interventions > 0) {
    event.interventions = escalation.interventions;
  }
  return appendEvent(repo, event);
}

/**
 * Append one queen_boundary_violation event: the queen called a subagent tool
 * directly, the tool guard vetoed it, and the queen was told to create cards.
 * @param {string} repo
 * @param {{ tool: string, sessionId?: string, message?: string, actor?: string, at?: number }} violation
 * @returns {object} the stored event
 */
export function appendQueenBoundaryViolation(repo, violation = {}) {
  const tool = text(violation.tool, 80);
  if (tool === '') throw new TypeError('a queen boundary violation must name the blocked tool');
  const event = {
    ts: new Date(Number.isFinite(violation.at) ? violation.at : Date.now()).toISOString(),
    actor: text(violation.actor ?? 'hive-runner', 64) || 'hive-runner',
    kind: QUEEN_BOUNDARY_KIND,
    tool,
    message: text(violation.message ?? QUEEN_BOUNDARY_MESSAGE, 600) || QUEEN_BOUNDARY_MESSAGE,
  };
  if (typeof violation.sessionId === 'string' && violation.sessionId !== '') {
    event.sessionId = text(violation.sessionId, 128);
  }
  return appendEvent(repo, event);
}

/** Count queen_intervention events per card id. */
export function interventionCounts(events) {
  const counts = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.kind !== INTERVENTION_KIND) continue;
    if (typeof event.task !== 'string') continue;
    counts.set(event.task, (counts.get(event.task) ?? 0) + 1);
  }
  return counts;
}

/** Count `rebuild` interventions per card id (the same-card rebuild budget). */
export function rebuildCounts(events) {
  const counts = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.kind !== INTERVENTION_KIND) continue;
    if (event.action !== 'rebuild' || typeof event.task !== 'string') continue;
    counts.set(event.task, (counts.get(event.task) ?? 0) + 1);
  }
  return counts;
}

/** Set of card ids that already have a queen_escalation event. */
export function escalatedCards(events) {
  const cards = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.kind !== ESCALATION_KIND) continue;
    if (typeof event.task === 'string') cards.add(event.task);
  }
  return cards;
}

/** Newest events retained in memory; cursor reads still read bytes directly. */
const EVENT_CACHE_MAX = 20_000;
const EVENT_CURSOR_VERSION = 1;
const EVENT_ANCHOR_BYTES = 64;
const EVENT_HEAD_BYTES = 256;
/** repo -> { ino, size, offset, anchor, headHash, events } */
const eventCaches = new Map();

function hashBytes(bytes) {
  return createHash('sha1').update(bytes).digest('hex');
}

function readRange(file, start, end) {
  const length = Math.max(0, end - start);
  if (length === 0) return Buffer.alloc(0);
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeCursor(value) {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== EVENT_CURSOR_VERSION) return null;
    if (!Number.isInteger(parsed.offset) || parsed.offset < 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseLines(text, baseOffset) {
  const events = [];
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset);
    if (newline < 0) break;
    const line = text.slice(offset, newline);
    offset = newline + 1;
    if (line === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push({ event: parsed, endOffset: baseOffset + offset });
      }
    } catch {
      // Keep the byte cursor moving past malformed lines.
    }
  }
  return { events, consumed: offset };
}

function fullRead(repo) {
  const file = eventsPath(repo);
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    eventCaches.delete(repo);
    return null;
  }
  const parsed = parseLines(buffer.toString('utf8'), 0);
  const offset = parsed.consumed;
  const stat = fs.statSync(file);
  const state = {
    ino: stat.ino,
    size: stat.size,
    offset,
    anchor: hashBytes(buffer.subarray(Math.max(0, offset - EVENT_ANCHOR_BYTES), offset)),
    headLength: Math.min(EVENT_HEAD_BYTES, buffer.length),
    headHash: hashBytes(buffer.subarray(0, Math.min(EVENT_HEAD_BYTES, buffer.length))),
    events: parsed.events.slice(-EVENT_CACHE_MAX),
  };
  eventCaches.set(repo, state);
  return state;
}

function incrementalRead(repo, state, stat) {
  const file = eventsPath(repo);
  const buffer = readRange(file, state.offset, stat.size);
  const parsed = parseLines(buffer.toString('utf8'), state.offset);
  const offset = state.offset + parsed.consumed;
  state.ino = stat.ino;
  state.size = stat.size;
  state.offset = offset;
  state.anchor = hashBytes(readRange(file, Math.max(0, offset - EVENT_ANCHOR_BYTES), offset));
  if (parsed.events.length > 0) {
    state.events.push(...parsed.events);
    if (state.events.length > EVENT_CACHE_MAX) state.events.splice(0, state.events.length - EVENT_CACHE_MAX);
  }
  return state;
}

function cursorForState(repo, state) {
  const stat = fs.statSync(eventsPath(repo));
  return encodeCursor({
    v: EVENT_CURSOR_VERSION,
    ino: stat.ino,
    size: stat.size,
    offset: state.offset,
    anchor: state.anchor,
    headHash: state.headHash,
    headLength: state.headLength,
  });
}

function filterEventEntries(entries, options) {
  return entries.filter(({ event }) => {
    if (typeof options.kind === 'string' && event.kind !== options.kind) return false;
    if (typeof options.task === 'string' && event.task !== options.task) return false;
    return true;
  });
}

/**
 * Incremental append-only event reader with an opaque afterKey cursor. It never
 * re-parses the whole JSONL file while the file only grows; truncation/rewrite
 * (prune) invalidates the byte anchor and forces a reset.
 * @param {string} repo
 * @param {{ limit?: number, kind?: string, task?: string, after?: string }} [options]
 * @returns {{ events: object[], afterKey: string|null, reset: boolean }}
 */
export function readEventPage(repo, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : EVENTS_READ_MAX;
  const file = eventsPath(repo);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    eventCaches.delete(repo);
    return { events: [], afterKey: null, reset: false };
  }
  const after = decodeCursor(options.after);
  if (after !== null) {
    let anchorOk = false;
    try {
      anchorOk = hashBytes(readRange(file, Math.max(0, after.offset - EVENT_ANCHOR_BYTES), after.offset)) === after.anchor;
    } catch {
      anchorOk = false;
    }
    const headLength = Number.isInteger(after.headLength) ? Math.min(after.headLength, stat.size) : 0;
    const headLower = headLength > 0 ? hashBytes(readRange(file, 0, headLength)) : '';
    if (stat.ino !== after.ino || stat.size < after.offset || !anchorOk || headLength !== after.headLength || headLower !== after.headHash) {
      const state = fullRead(repo);
      if (state === null) return { events: [], afterKey: null, reset: true };
      const filtered = filterEventEntries(state.events, options);
      return { events: filtered.slice(-limit).reverse().map((entry) => entry.event), afterKey: cursorForState(repo, state), reset: true };
    }
    const buffer = readRange(file, after.offset, stat.size);
    const parsed = parseLines(buffer.toString('utf8'), after.offset);
    const consumed = after.offset + parsed.consumed;
    const filtered = filterEventEntries(parsed.events, options);
    // Keep the cursor after the oldest event in this page, so a limit never
    // skips newer appended events; callers can continue from the returned key.
    const selected = filtered.length > limit ? filtered.slice(0, limit) : filtered;
    const offset = selected.length > 0 ? selected[selected.length - 1].endOffset : consumed;
    const nextHeadLength = Number.isInteger(after.headLength) ? after.headLength : Math.min(EVENT_HEAD_BYTES, stat.size);
    const next = encodeCursor({
      v: EVENT_CURSOR_VERSION,
      ino: stat.ino,
      size: stat.size,
      offset,
      anchor: hashBytes(readRange(file, Math.max(0, offset - EVENT_ANCHOR_BYTES), offset)),
      headHash: hashBytes(readRange(file, 0, Math.min(nextHeadLength, stat.size))),
      headLength: nextHeadLength,
    });
    return { events: selected.map((entry) => entry.event), afterKey: next, reset: false };
  }
  let state = eventCaches.get(repo);
  const headLength = state === undefined ? Math.min(EVENT_HEAD_BYTES, stat.size) : state.headLength;
  const headHash = hashBytes(readRange(file, 0, Math.min(headLength, stat.size)));
  if (state === undefined || state.ino !== stat.ino || stat.size < state.offset || state.headHash !== headHash) {
    state = fullRead(repo);
  } else if (stat.size > state.size) {
    state = incrementalRead(repo, state, stat);
  }
  if (state === null || state === undefined) return { events: [], afterKey: null, reset: true };
  const filtered = filterEventEntries(state.events, options);
  return { events: filtered.slice(-limit).reverse().map((entry) => entry.event), afterKey: cursorForState(repo, state), reset: false };
}

/**
 * Read the tail of the event log, newest first.
 * @param {string} repo
 * @param {{ limit?: number, kind?: string, task?: string }} [options]
 * @returns {object[]}
 */
export function readEvents(repo, options = {}) {
  return readEventPage(repo, options).events;
}

