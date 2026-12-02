import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { eventKey, loadContract, visibleFields } from '../src/contract.mjs';

const fixture = fileURLToPath(new URL('../inputs/captures.json', import.meta.url));
const example2 = fileURLToPath(new URL('../examples/capper-line-b.json', import.meta.url));

async function load(path) {
  return loadContract(await readFile(path, 'utf8'), path.split('/').pop());
}

test('合同：省略 boot 的样本与事件归一到顶层 boot', async () => {
  const c = await load(fixture);
  assert.equal(c.sampleIndex.get('4:1').boot, 4);
  const e1 = c.events.find((e) => e.id === 'e1' && e.boot === 4);
  assert.ok(e1);
  const e1Reboot = c.events.find((e) => e.id === 'e1' && e.boot === 5);
  assert.ok(e1Reboot, '同名事件靠 boot 区分，重启后是另一个事件');
});

test('合同：partner 可见字段必须是 onsite 子集', async () => {
  const c = await load(fixture);
  assert.deepEqual(visibleFields(c, 'partner'), ['feed', 'count']);
  assert.deepEqual(visibleFields(c, 'onsite'), ['feed', 'count', 'local']);
  assert.deepEqual(visibleFields(c, 'unknown'), []);
});

test('合同：结构错误被明确拒绝', () => {
  assert.throws(() => loadContract('{', 'x.json'), /合法 JSON/);
  assert.throws(() => loadContract('[]', 'x.json'), /顶层必须是对象/);
  assert.throws(() => loadContract(JSON.stringify({ capacity: 0, device: 'd', boot: 1,
    events: [], samples: [], visibility: { partner: [], onsite: [] },
    arrivals: [], log: [] }), 'x.json'), /正整数/);
  assert.throws(() => loadContract(JSON.stringify({ capacity: 2, device: 'd', boot: 1,
    events: [{ id: 'a', seq: 1, span: [0, 1] }],
    samples: [{ seq: 1, x: 1 }, { seq: 1, x: 2 }],
    visibility: { partner: ['x'], onsite: ['x'] }, arrivals: [], log: [] }), 'x.json'),
    /样本 1:1 重复/);
  assert.throws(() => loadContract(JSON.stringify({ capacity: 2, device: 'd', boot: 1,
    events: [{ id: 'a', seq: 1, span: [0, 1] }],
    samples: [{ seq: 1, x: 1 }],
    visibility: { partner: ['x'], onsite: ['y'] }, arrivals: [], log: [] }), 'x.json'),
    /不在样本数据中/);
  assert.throws(() => loadContract(JSON.stringify({ capacity: 2, device: 'd', boot: 1,
    events: [{ id: 'a', seq: 1, span: [0, 1] }],
    samples: [{ seq: 1, x: 1, y: 2 }],
    visibility: { partner: ['y'], onsite: ['x'] }, arrivals: [], log: [] }), 'x.json'),
    /子集/);
});

test('合同：第二台设备带 pulse 与 onsiteLocating', async () => {
  const c = await load(example2);
  assert.equal(c.device, 'capper-line-b');
  assert.deepEqual(c.limits.prefixChannels, ['feed', 'count', 'pulse']);
  assert.deepEqual(c.limits.onsiteLocating, ['vibration']);
  assert.equal(eventKey('jam-a', 11), 'jam-a@boot11');
});
