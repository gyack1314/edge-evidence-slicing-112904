import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadContract } from '../src/contract.mjs';
import { simulate } from '../src/simulator.mjs';

const fixture = fileURLToPath(new URL('../inputs/captures.json', import.meta.url));
const example2 = fileURLToPath(new URL('../examples/capper-line-b.json', import.meta.url));

async function simulateFile(path) {
  const c = loadContract(await readFile(path, 'utf8'));
  return { c, sim: simulate(c) };
}

test('夹具：e2 实际截断范围等于 control.truncated [4,8)', async () => {
  const c = loadContract(await readFile(fixture, 'utf8'));
  const { EdgeNode } = await import('../src/edge-node.mjs');
  const node = new EdgeNode(c);
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e2', boot: 4, seq: 6, span: [4, 9] });
  node.ingest(c.sampleIndex.get('4:7'));
  node.ingest(c.sampleIndex.get('4:8'));
  const e2 = node.freeze.publicEvent('e2@boot4');
  assert.deepEqual(e2.coveredSpan, c.control.truncated);
  assert.deepEqual(e2.gaps.map((g) => g.seq), [8]);
  assert.equal(e2.gaps[0].reason, 'rejected-overflow');
});

test('夹具：首个 ack 前承诺保留的范围等于 control.requires [2,4)', async () => {
  const c = loadContract(await readFile(fixture, 'utf8'));
  // 手工驱动到首个 ack 之后、第二段确认之前
  const { EdgeNode } = await import('../src/edge-node.mjs');
  const node = new EdgeNode(c);
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e2', boot: 4, seq: 6, span: [4, 9] });
  for (const seq of [7, 8]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  node.ack('P1', 4, c.control.requires);
  const pack = node.transfer.packs.get('P1');
  const ackedSeg = pack.segments.find((s) => s.acked);
  assert.deepEqual(ackedSeg.span, c.control.requires);
  // 第二段尚未确认，仍在承诺持有
  assert.ok(node.ring.pinKinds(4, 4).has('promised'));
});

test('夹具：完整时间线（冻结/下发/ack/掉线/重连/回收/重启）可重放', async () => {
  const { sim } = await simulateFile(fixture);
  const actions = sim.trace.map((t) => t.action);
  assert.ok(actions.includes('freeze'));
  assert.ok(actions.includes('issue'));
  assert.ok(actions.includes('ack'));
  assert.ok(actions.includes('disconnect'));
  assert.ok(actions.includes('reconnect'));
  assert.ok(actions.includes('reclaim'));
  assert.ok(actions.includes('reboot'));
  // 重连把第二段标记为已核验
  const pack = sim.node.transfer.packs.get('P1');
  assert.equal(pack.segments.every((s) => s.acked), true);
  // 重启后环换代
  assert.equal(sim.node.ring.boot, 5);
  assert.equal(sim.node.ring.size, 0);
  // 保留了独立迹象（seq8 被拒时合成）
  assert.ok(sim.node.policy.signs.some((s) => s.seq === 8));
});

test('夹具：retentionPromise 的承诺先于占满样本生效', async () => {
  const c = loadContract(await readFile(fixture, 'utf8'));
  const { EdgeNode } = await import('../src/edge-node.mjs');
  // 手工安排：先 issue 承诺、只确认第一段，再让 seq8 到达，
  // 验证未确认的承诺阻止缓存被新样本挤占。
  const node = new EdgeNode(c);
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e2', boot: 4, seq: 6, span: [4, 9] });
  node.ingest(c.sampleIndex.get('4:7'));
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  node.ack('P1', 4, [2, 4]); // 第二段仍承诺保留
  const d8 = node.ingest(c.sampleIndex.get('4:8'));
  assert.equal(d8.decision, 'rejected-overflow');
  assert.ok(d8.whyNotAccepted.includes('P1'));
});

test('示例设备：pulse 通道、现场字段、部分段与缺口段正确表达', async () => {
  const { sim } = await simulateFile(example2);
  const node = sim.node;
  const pack = node.transfer.packs.get('Q1');
  assert.deepEqual(pack.fields, ['feed', 'count', 'pulse']);
  const statuses = pack.segments.map((s) => s.status);
  assert.ok(statuses.includes('partial'));
  assert.ok(statuses.includes('missing'));
  // 振动字段只在现场证据层
  const fp = node.faultPackage('jam-a', 11);
  assert.equal(fp.evidenceTiers.onsiteOnly[0].field, 'vibration');
  assert.equal(fp.evidenceTiers.onsiteOnly[0].onsiteFinding.result, '78>70 越限');
  // 诊断结论：设备先卡住
  assert.equal(fp.diagnosis.conclusion, 'device-jammed-first');
  // 多个溢出样本各自留下独立迹象，且不占环容量
  assert.equal(node.policy.signs.length, 3);
  assert.equal(node.ring.size, 5);
});
