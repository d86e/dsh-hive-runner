import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildCommand, TASK_TITLE_MESSAGE, validateTaskTitle } from '../lib/commands.js';

test('task titles reject repository/stage prefixes and numeric id prefixes', () => {
  for (const title of [
    'ai/A5：实现背景音乐生成',
    'ai/A5: 实现背景音乐生成',
    'A5：实现背景音乐生成',
    'A5: 实现背景音乐生成',
    '12：实现背景音乐生成',
    '后端/B7：实现背景音乐生成',
    'AI-5：实现背景音乐生成',
  ]) {
    assert.throws(() => validateTaskTitle(title), (error) => error.message === TASK_TITLE_MESSAGE, title);
  }
  for (const title of [
    '实现背景音乐生成',
    '实现 A5 背景音乐生成',
    '文档：背景音乐生成',
    '补充许可证说明',
  ]) {
    assert.equal(validateTaskTitle(title), title);
  }
  assert.throws(() => buildCommand('add', { title: 'ai/A5：实现背景音乐生成' }), (error) => error.message === TASK_TITLE_MESSAGE);
  assert.equal(buildCommand('add', { title: '实现背景音乐生成' }), "hive-tasks add --json --title '实现背景音乐生成'");
});

test('split validates every replacement card title before creating any card', () => {
  assert.throws(
    () => buildCommand('split', { id: 'card-1', cards: [{ title: 'ai/A5：实现背景音乐生成' }, { title: '正常子卡' }] }),
    (error) => error.message === TASK_TITLE_MESSAGE,
  );
  assert.throws(
    () => buildCommand('split', { id: 'card-1', cards: [{ title: '正常子卡' }, { title: 'A5: 另一张卡' }] }),
    (error) => error.message === TASK_TITLE_MESSAGE,
  );
  assert.match(
    buildCommand('split', { id: 'card-1', cards: [{ title: '实现背景音乐生成' }, { title: '补充许可证说明' }] }),
    /^hive-tasks split 'card-1'/,
  );
});

test('the hive_tasks tool description carries the title rule for the model', async () => {
  const source = await import('node:fs').then((fs) => fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8'));
  assert.match(source, /TITLE RULE \(enforced for add\/edit\/split cards\)/);
  assert.match(source, /never 『ai\/A5：实现背景音乐生成』/);
});
