/**
 * Stable cursor pagination for task rows.
 *
 * The hive-tasks CLI's numeric cursor is an offset: inserting/deleting a task
 * between pages shifts every later page. This cursor is the last emitted
 * [sortTime, id] key, so a page boundary survives concurrent board changes.
 */

function sortTime(task) {
  const raw = task?.stateChangedAt ?? task?.updatedAt ?? task?.createdAt ?? '';
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return parsed;
  const match = String(task?.id ?? '').match(/(\d+)$/);
  return match ? Number(match[1]) : 0;
}

function rowKey(task) {
  return [sortTime(task), String(task?.id ?? '')];
}

function compareRows(left, right) {
  if (left[0] !== right[0]) return right[0] - left[0];
  return String(left[1]).localeCompare(String(right[1]));
}

/** Encode the cursor after one row. */
export function encodeCursor(row) {
  return Buffer.from(JSON.stringify(rowKey(row)), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor === '') return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(value) || value.length !== 2 || !Number.isFinite(value[0])) return null;
    return [value[0], String(value[1])];
  } catch {
    return null;
  }
}

/**
 * @param {object[]} items
 * @param {{ limit?: number, cursor?: string|null }} [options]
 * @returns {{ items: object[], total: number, cursor: string|null, hasMore: boolean }}
 */
export function stablePage(items, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50;
  const rows = (Array.isArray(items) ? items : [])
    .filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string')
    .map((item) => ({ item, key: rowKey(item) }))
    .sort((left, right) => compareRows(left.key, right.key));
  const after = decodeCursor(options.cursor);
  const start = after === null ? 0 : rows.findIndex((row) => compareRows(row.key, after) > 0);
  const offset = start === -1 ? rows.length : start;
  const page = rows.slice(offset, offset + limit);
  const next = page.length === 0 ? null : encodeCursor(page[page.length - 1].item);
  return {
    items: page.map((row) => row.item),
    total: rows.length,
    cursor: next,
    hasMore: offset + page.length < rows.length,
  };
}
