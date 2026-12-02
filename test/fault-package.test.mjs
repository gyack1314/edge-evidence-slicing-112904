import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadContract } from '../src/contract.mjs';
import { EdgeNode } from '../src/edge-node.mjs';
import { simulate } from '../src/simulator.mjs';

const fixture = fileURLToPath(new URL('../inputs/captures.json', import.meta.url));
const example2 = fileURLToPath(new URL('../examples/capper-line-b.json', import.meta.url));

test('故障包：可接手方看到已核验段、缺失段与诊断结论', async () => {
  const c = loadContract(await readFile(example2, 'utf8'));
  const sim = simulate(c);
  const fp = sim.node.faultPackage('jam-a', 11);
  // 最小范围完整，远端可诊断
  assert.equal(fp.minimalDiagnosable.diagnosableRemotely, true);
  assert.deepEqual(fp.minimalDiagnosable.availableSeqs, [3, 4, 5]);
  // 诊断与依据分级
  assert.equal(fp.diagnosis.conclusion, 'device-jammed-first');
  assert.deepEqual([...fp.evidenceTiers.partnerVerifiable.map((x) => x.field)],
    ['feed', 'count', 'pulse']);
  assert.equal(fp.evidenceTiers.onsiteOnly[0].field, 'vibration');
  // pack 段状态含 ready/partial/missing，缺失被明确列出
  const q1 = fp.packs.find((p) => p.packId === 'Q1');
  const flat = q1.segments.flatMap((s) => s.missing);
  assert.ok(flat.some((m) => m.seq === 7 || m.seq === 8));
  // 接收方已核验记录
  assert.deepEqual(fp.receiverVerified.Q1, [[4, 6]]);
});

test('重启：缺口不重复登记，旧代事件统一标记 reboot-lost', async () => {
  const c = loadContract(await readFile(fixture, 'utf8'));
  const sim = simulate(c);
  const e2 = sim.node.freeze.publicEvent('e2@boot4');
  const seqs = e2.gaps.map((g) => g.seq);
  assert.equal(new Set(seqs).size, seqs.length, '缺口 seq 不重复');
  assert.ok(e2.gaps.every((g) => g.reason === 'reboot-lost'));
  assert.equal(e2.status, 'unfulfillable');
});

test('现场可在回收视图看到每个被持有槽位的具体原因', async () => {
  const c = loadContract(await readFile(fixture, 'utf8'));
  const node = new EdgeNode(c);
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  const view = node.reclaimView();
  const reasons = view.held.flatMap((h) => h.holders.map((x) => x.reason));
  assert.ok(reasons.some((r) => r.includes('等待接收端明确确认')));
  assert.ok(reasons.some((r) => r.includes('未取证事件')));
});

test('独立迹象预算独立于环容量，预算用尽后不再产生 sign', async () => {
  const c = loadContract(await readFile(example2, 'utf8'));
  const node = new EdgeNode(c);
  assert.equal(node.policy.signBudget, 4);
  for (const seq of [1, 2, 3, 4, 5]) node.ingest(c.sampleIndex.get(`11:${seq}`));
  node.freezeEvent({ id: 'jam-a', boot: 11, seq: 5, span: [2, 9] });
  // 持续制造溢出：sign 最多 4 条，环容量始终为 5
  for (const seq of [6, 7, 8, 9, 9]) {
    if (seq === 9 && node.ingested.has('11:9')) continue;
    node.ingest(c.sampleIndex.get(`11:${seq}`));
  }
  assert.ok(node.policy.signs.length <= 4);
  assert.equal(node.ring.size, 5);
});
