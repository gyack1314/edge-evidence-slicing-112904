import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadContract } from '../src/contract.mjs';
import { EdgeNode } from '../src/edge-node.mjs';

const fixture = fileURLToPath(new URL('../inputs/captures.json', import.meta.url));

async function nodeFor(path) {
  const c = loadContract(await readFile(path, 'utf8'));
  return new EdgeNode(c);
}

test('冻结：核对设备序号、实际采样边界与缺口', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  const r = node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  assert.equal(r.ok, true);
  // seq5/6 尚未到达：coveredSpan 只闭包真实样本 [2,5)
  assert.deepEqual(r.event.coveredSpan, [2, 5]);
  assert.deepEqual(r.event.pinnedSeqs, [2, 3, 4]);
  assert.deepEqual(r.event.gaps.map((g) => g.seq), [5]);
  assert.equal(r.event.gaps[0].reason, 'never-arrived');
});

test('冻结：代际不符与重复冻结被拒绝', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  const wrong = node.freezeEvent({ id: 'x', boot: 9, seq: 4, span: [2, 6] });
  assert.equal(wrong.ok, false);
  assert.match(wrong.errors[0], /代际不符/);
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  const dup = node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  assert.match(dup.errors[0], /已冻结/);
});

test('冻结：后续到达样本动态补入覆盖范围', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  node.ingest(c.sampleIndex.get('4:5'));
  node.ingest(c.sampleIndex.get('4:6'));
  const e1 = node.freeze.publicEvent('e1@boot4');
  assert.deepEqual(e1.coveredSpan, [2, 6]);
  assert.deepEqual(e1.gaps, []);
});

test('冻结：同 boot 相邻故障共享交叠区段的原始依据', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e2', boot: 4, seq: 6, span: [4, 9] });
  const e1 = node.freeze.publicEvent('e1@boot4');
  const e2 = node.freeze.publicEvent('e2@boot4');
  assert.equal(e1.sharedWith[0].event, 'e2@boot4');
  assert.deepEqual(e1.sharedWith[0].seqs, [4, 5]);
  assert.equal(e1.sharedWith[0].basisHash, e2.sharedWith[0].basisHash);
});

test('冻结：重启后的同名事件不能共用前缀', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  node.reboot(5);
  const r = node.freezeEvent({ id: 'e1', boot: 5, seq: 2, span: [0, 4] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.event.sharedWith, []);
  assert.deepEqual(r.event.gaps.map((g) => g.reason),
    ['never-arrived', 'never-arrived', 'never-arrived', 'never-arrived']);
  // 旧代事件变为不可满足
  assert.equal(node.freeze.publicEvent('e1@boot4').status, 'unfulfillable');
});

test('策略：缓存占满时拒绝新样本，登记缺口并保留独立迹象', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e2', boot: 4, seq: 6, span: [4, 9] });
  node.ingest(c.sampleIndex.get('4:7'));
  const d8 = node.ingest(c.sampleIndex.get('4:8'));
  assert.equal(d8.decision, 'rejected-overflow');
  assert.equal(d8.independentSign.kind, 'synthetic-sign');
  // sign 只含 partner 通道，绝无 local 字段
  assert.deepEqual(Object.keys(d8.independentSign.channels).sort(), ['count', 'feed']);
  assert.equal('local' in d8.independentSign.channels, false);
  // e2 截断在 [4,8)，seq8 是明确的容量缺口
  const e2 = node.freeze.publicEvent('e2@boot4');
  assert.deepEqual(e2.coveredSpan, [4, 8]);
  assert.deepEqual(e2.gaps.map((g) => `${g.seq}:${g.reason}`), ['8:rejected-overflow']);
  assert.match(d8.whyNotAccepted, /pin 保护/);
});

test('策略：无 pin 槽位允许环自然滚动，freeze pin 不被自动牺牲', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  // 不冻结任何事件：seq7 到达时挤掉最旧的 seq1
  for (const seq of [1, 2, 3, 4, 5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  const d7 = node.ingest(c.sampleIndex.get('4:7'));
  assert.equal(d7.decision, 'accepted-after-overwrite');
  assert.equal(d7.evicted.seq, 1);
});

test('策略：显式降级不能触碰已承诺槽位', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  const denied = node.downgrade('e1', 4, 2);
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /已承诺/);
});

test('最小可诊断范围：远端可检与仅现场可判分开标注', async () => {
  const c2 = loadContract(await readFile(
    fileURLToPath(new URL('../examples/capper-line-b.json', import.meta.url)), 'utf8'));
  const node = new EdgeNode(c2);
  for (const seq of [1, 2, 3, 4, 5]) node.ingest(c2.sampleIndex.get(`11:${seq}`));
  node.freezeEvent({ id: 'jam-a', boot: 11, seq: 5, span: [2, 9] });
  node.onsiteVerify('jam-a', 11, {
    at: 'seq5', field: 'vibration', check: '振动越限', result: '78>70',
  });
  const m = node.freeze.minimalDiagnosable('jam-a', 11);
  assert.deepEqual(m.requestedMinimalSpan, [3, 6]);
  assert.equal(m.diagnosableRemotely, true);
  assert.equal(m.onsiteOnlyLocating[0].field, 'vibration');
  assert.equal(m.onsiteOnlyLocating[0].verifiableBy, 'onsite');
  assert.equal(m.onsiteOnlyLocating[0].onsiteFinding.result, '78>70');
});

test('诊断：供料先停与设备先卡住可区分', async () => {
  const node = await nodeFor(fixture);
  const c = node.contract;
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6, 7]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  const d = node.freeze.diagnose('e1', 4);
  assert.equal(d.conclusion, 'feed-stopped-first');
  assert.ok(d.support.every((s) => ['partner', 'onsite'].includes(s.verifiableBy)));
});
