import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

function modelStrings(file) {
  const source = fs.readFileSync(file, 'utf8');
  const values = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char !== "'" && char !== '"') {
      index += 1;
      continue;
    }
    const quote = char;
    let cursor = index + 1;
    let value = '';
    while (cursor < source.length) {
      if (source[cursor] === '\\') {
        value += source[cursor] + source[cursor + 1];
        cursor += 2;
        continue;
      }
      if (source[cursor] === quote) break;
      value += source[cursor];
      cursor += 1;
    }
    values.push({ value, line: source.slice(0, index).split('\n').length });
    index = cursor + 1;
  }
  return values;
}

test('model-facing tool copy and errors never use the word card/cards', () => {
  const violations = modelStrings('index.js').filter(({ value }) => {
    if (!/\bcards?\b/i.test(value)) return false;
    return !/cardId|card-failed|card-timeout|card_/i.test(value);
  });
  assert.deepEqual(violations, [], 'replace user-facing card wording with task/tasks');
});
