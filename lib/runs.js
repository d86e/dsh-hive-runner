/**
 * Last-run records for Hive cards: `<repo>/.hive/runs/<cardId>.json`.
 *
 * One file per card, overwritten by every attempt, so the panel can show what
 * the worker produced the last time the card ran without parsing a log.
 *
 * The record is observability only: a failed write must never fail the card,
 * so `writeRunRecord` swallows every filesystem error and returns a boolean.
 * A record produced by a worker activation also carries the child Session id
 * (`sessionId`) and the model-facing child name (`agentName`), so the panel can
 * open that worker's conversation; both keys are omitted when the attempt never
 * reached an activation (for example an activation that threw before returning
 * a child). An attempt whose `hive guard` announcement found another agent on
 * the same or a related path carries an `overlaps` array (see
 * `normalizeOverlaps`) on the opening `running` write and on the terminal write.
 * The path is derived from the card id after `ID_RE` validation, which rejects
 * path separators, so a card id can never escape `.hive/runs`.
 *
 * `output` is the worker's final result message, not its process: the text blocks
 * of the last assistant message only (lib/round.js strips reasoning/thinking, tool
 * calls and narration; a provider without a typed text block falls back to the last
 * non-empty text). It keeps the *smaller* of the last 200 lines and the last 32 KiB
 * of UTF-8, which bounds the file on disk no matter how chatty the worker is.
 */
import fs from 'node:fs';
import path from 'node:path';

import { ID_RE } from './commands.js';

/** Directory (relative to the repository root) holding one file per card. */
export const RUNS_DIR = path.join('.hive', 'runs');
/** Hard cap on the stored `output` bytes. */
export const RUN_OUTPUT_MAX_BYTES = 32 * 1024;
/** Hard cap on the stored `output` lines. */
export const RUN_OUTPUT_MAX_LINES = 200;
/** Hard cap on the stored `overlaps` entries. */
export const RUN_OVERLAPS_MAX = 100;

/** Valid record statuses. */
export const RUN_STATUSES = Object.freeze(['done', 'failed', 'running']);

/** Last `maxBytes` bytes of `text`, advanced to a UTF-8 code point boundary. */
function tailBytes(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

/**
 * Keep the smaller of the last `maxLines` lines and the last `maxBytes` bytes.
 * @param {string} text - worker output (stdout + stderr tail).
 * @param {{ maxBytes?: number, maxLines?: number }} [limits]
 * @returns {string}
 */
export function truncateRunOutput(text, { maxBytes = RUN_OUTPUT_MAX_BYTES, maxLines = RUN_OUTPUT_MAX_LINES } = {}) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  const lines = value.split('\n');
  const byLines = lines.length > maxLines ? lines.slice(-maxLines).join('\n') : value;
  const byBytes = tailBytes(value, maxBytes);
  return Buffer.byteLength(byBytes) < Buffer.byteLength(byLines) ? byBytes : byLines;
}

/**
 * Normalize the optional announcement overlaps of one attempt.
 *
 * The consensus board reports `{ key, agent, task, expiresAt }` entries. Only
 * entries with a non-empty string `agent` survive; `key`, `task` and
 * `expiresAt` are copied when they are non-empty strings, and everything else
 * is dropped. The list is capped at `RUN_OVERLAPS_MAX` entries.
 * @param {unknown} value
 * @returns {Array<{ agent: string, key?: string, task?: string, expiresAt?: string }>}
 */
export function normalizeOverlaps(value) {
  if (!Array.isArray(value)) return [];
  const overlaps = [];
  for (const entry of value) {
    if (overlaps.length >= RUN_OVERLAPS_MAX) break;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.agent !== 'string' || entry.agent.trim() === '') continue;
    const overlap = { agent: entry.agent };
    for (const key of ['key', 'task', 'expiresAt']) {
      if (typeof entry[key] === 'string' && entry[key].trim() !== '') overlap[key] = entry[key];
    }
    overlaps.push(overlap);
  }
  return overlaps;
}

/** Hard cap on the stored `lessons.scopes` entries. */
export const RUN_LESSON_SCOPES_MAX = 100;

/**
 * Normalize the optional recall summary of one attempt.
 *
 * The runner always writes it after recall finishes: `{ count, scopes }` on a
 * successful recall, `{ count: 0, scopes, error }` when recall failed. The
 * panel reads `lessons.count` to show "recalled N lessons / no lesson matched",
 * so the three keys are fixed.
 * @param {unknown} value
 * @returns {{ count: number, scopes: string[], error?: string } | null}
 */
export function normalizeLessons(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const count = Number.isInteger(value.count) && value.count >= 0 ? value.count : 0;
  const scopes = Array.isArray(value.scopes)
    ? value.scopes
      .filter((scope) => typeof scope === 'string' && scope.trim() !== '')
      .slice(0, RUN_LESSON_SCOPES_MAX)
    : [];
  const lessons = { count, scopes };
  if (typeof value.error === 'string' && value.error.trim() !== '') lessons.error = value.error;
  return lessons;
}

/**
 * Resolve the record file for one card, validating the id and containment.
 * @param {string} repo - repository root.
 * @param {string} cardId - Hive card id (`ID_RE`).
 * @returns {{ dir: string, file: string }}
 */
export function runRecordPath(repo, cardId) {
  if (typeof repo !== 'string' || repo === '') throw new TypeError('runRecordPath: repo is required');
  if (typeof cardId !== 'string' || !ID_RE.test(cardId)) {
    throw new TypeError('runRecordPath: cardId must match ' + String(ID_RE));
  }
  const dir = path.resolve(repo, RUNS_DIR);
  const file = path.resolve(dir, cardId + '.json');
  if (!file.startsWith(dir + path.sep)) throw new TypeError('runRecordPath: cardId escapes ' + RUNS_DIR);
  return { dir, file };
}

/**
 * Normalize per-run token usage / prompt size telemetry.
 * @param {unknown} value
 * @returns {{promptTokens: number|null, completionTokens: number|null, cachedTokens: number|null, turns: number|null, promptChars: number, promptBytes: number, completionChars: number, source: 'provider'|'estimated'} | null}
 */
export function normalizeUsage(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const numberOrNull = (input) => (Number.isFinite(input) && input >= 0 ? input : null);
  const promptChars = Number.isInteger(value.promptChars) && value.promptChars >= 0 ? value.promptChars : 0;
  const promptBytes = Number.isInteger(value.promptBytes) && value.promptBytes >= 0 ? value.promptBytes : 0;
  return {
    promptTokens: numberOrNull(value.promptTokens),
    completionTokens: numberOrNull(value.completionTokens),
    cachedTokens: numberOrNull(value.cachedTokens),
    turns: numberOrNull(value.turns),
    promptTokensPerTurn: numberOrNull(value.promptTokensPerTurn),
    promptChars,
    promptBytes,
    completionChars: Number.isInteger(value.completionChars) && value.completionChars >= 0 ? value.completionChars : 0,
    source: value.source === 'provider' ? 'provider' : 'estimated',
  };
}
/** Normalize one record to the documented shape. */
function normalizeRecord(record) {
  const status = RUN_STATUSES.includes(record?.status) ? record.status : 'running';
  const normalized = {
    cardId: record.cardId,
    agent: typeof record.agent === 'string' ? record.agent : '',
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : new Date().toISOString(),
    endedAt: typeof record.endedAt === 'string' ? record.endedAt : null,
    status,
    output: truncateRunOutput(record.output),
  };
  if (Number.isInteger(record.exitCode)) normalized.exitCode = record.exitCode;
  if (typeof record.commit === 'string' && record.commit !== '') normalized.commit = record.commit;
  // Durable child identity: present exactly when a worker activation started.
  if (typeof record.sessionId === 'string' && record.sessionId !== '') normalized.sessionId = record.sessionId;
  if (typeof record.agentName === 'string' && record.agentName !== '') normalized.agentName = record.agentName;
  // Announcement overlaps: advisory information from `hive guard --json`, kept
  // on both the running and the terminal write. Omitted when empty.
  const overlaps = normalizeOverlaps(record.overlaps);
  if (overlaps.length > 0) normalized.overlaps = overlaps;
  // Recall summary: fixed keys consumed by the panel (lessons.count/.scopes/.error).
  const lessons = normalizeLessons(record.lessons);
  if (lessons !== null) normalized.lessons = lessons;
  // Liveness telemetry: heartbeat turns to warn when the worker produced no new
  // output for heartbeatWarnMs while still running.
  if (record.heartbeat === 'ok' || record.heartbeat === 'warn') normalized.heartbeat = record.heartbeat;
  if (typeof record.lastOutputAt === 'string' && record.lastOutputAt !== '') normalized.lastOutputAt = record.lastOutputAt;
  // Which Agent was used as the worker's parent (the registered queen Session).
  if (record.parentSource === 'queen') normalized.parentSource = record.parentSource;
  // Token governance: prompt size is always recorded; token counts only when the
  // provider reports usage (otherwise source=estimated with prompt chars/turns).
  if (Number.isInteger(record.promptChars) && record.promptChars >= 0) normalized.promptChars = record.promptChars;
  if (Number.isInteger(record.promptBytes) && record.promptBytes >= 0) normalized.promptBytes = record.promptBytes;
  const usage = normalizeUsage(record.usage);
  if (usage !== null) normalized.usage = usage;
  if (Number.isInteger(record.turns) && record.turns >= 0) normalized.turns = record.turns;
  return normalized;
}

/**
 * Read one card's last-run record. Missing/invalid files return null; this is a
 * read-only companion to {@link writeRunRecord} for the queen's failure triage.
 * @param {string} repo - repository root.
 * @param {string} cardId - Hive card id.
 * @returns {object|null}
 */
export function readRunRecord(repo, cardId) {
  try {
    const { file } = runRecordPath(repo, cardId);
    const text = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Write (overwrite) the last-run record for one card. Best effort.
 * @param {string} repo - repository root.
 * @param {object} record - `{ cardId, agent, startedAt, endedAt, status, exitCode?, commit?, sessionId?, agentName?, overlaps?, lessons?, output }`.
 * @returns {boolean} true when the file was written.
 */
export function writeRunRecord(repo, record) {
  try {
    if (record === null || typeof record !== 'object') return false;
    const { dir, file } = runRecordPath(repo, record.cardId);
    const payload = normalizeRecord(record);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
    return true;
  } catch {
    // Observability must never break a card run.
    return false;
  }
}
