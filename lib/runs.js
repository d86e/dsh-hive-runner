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
 * reached an activation (for example a guard denial).
 * The path is derived from the card id after `ID_RE` validation, which rejects
 * path separators, so a card id can never escape `.hive/runs`.
 *
 * `output` keeps the *smaller* of the last 200 lines and the last 32 KiB of
 * UTF-8, which bounds the file on disk no matter how chatty the worker is.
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
  // Liveness telemetry: heartbeat turns to warn when the worker produced no new
  // output for heartbeatWarnMs while still running.
  if (record.heartbeat === 'ok' || record.heartbeat === 'warn') normalized.heartbeat = record.heartbeat;
  if (typeof record.lastOutputAt === 'string' && record.lastOutputAt !== '') normalized.lastOutputAt = record.lastOutputAt;
  return normalized;
}

/**
 * Write (overwrite) the last-run record for one card. Best effort.
 * @param {string} repo - repository root.
 * @param {object} record - `{ cardId, agent, startedAt, endedAt, status, exitCode?, commit?, sessionId?, agentName?, output }`.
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
