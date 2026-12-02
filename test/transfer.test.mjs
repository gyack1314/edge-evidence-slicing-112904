import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadContract } from '../src/contract.mjs';
import { EdgeNode } from '../src/edge-node.mjs';

const fixture = fileURLToPath(new URL('../inputs/captures.json', import.meta.url));

async function setup() {
  const c = loadContract(await readFile(fixture, 'utf8'));
  const node = new EdgeNode(c);
  for (const seq of [1, 2, 3, 4]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e1', boot: 4, seq: 4, span: [2, 6] });
  for (const seq of [5, 6]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  node.freezeEvent({ id: 'e2', boot: 4, seq: 6, span: [4, 9] });
  for (const seq of [7, 8]) node.ingest(c.sampleIndex.get(`4:${seq}`));
  return node;
}

test('下发：按 segmentSize 切左闭右开段，local-only 字段不进 partner 包', async () => {
  const node = await setup();
  const pack = node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  assert.deepEqual(pack.segments.map((s) => s.span), [[2, 4], [4, 6]]);
  assert.deepEqual(pack.fields, ['feed', 'count']);
  const payload = node.transfer.segmentPayload('P1', [2, 4]);
  assert.equal(payload.every((row) => !('local' in row)), true);
  assert.throws(
    () => node.issuePack({
      packId: 'X', role: 'partner', eventId: 'e1', boot: 4, span: [2, 4], fields: ['local'],
    }),
    /不在 partner 可见范围/,
  );
  // onsite 角色可以拿到 local
  node.issuePack({ packId: 'O1', role: 'onsite', eventId: 'e1', boot: 4, span: [2, 4] });
  assert.equal('local' in node.transfer.segmentPayload('O1', [2, 4])[0], true);
});

test('ack：核对事件/boot/字段，旧批准不适用新范围', async () => {
  const node = await setup();
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  assert.equal(node.ack('P1', 4, [2, 4]).accepted, true);
  // 不属于 pack 的段
  assert.equal(node.ack('P1', 4, [6, 8]).accepted, false);
  // boot 不符：旧批准只适用于原事件
  const stale = node.ack('P1', 5, [2, 4]);
  assert.equal(stale.stale, true);
  // 字段集不符
  const staleFields = node.ack('P1', 4, [4, 6], { fields: ['feed'] });
  assert.equal(staleFields.stale, true);
});

test('掉线续传：重连后按接收方实际核验报告对账', async () => {
  const node = await setup();
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  node.ack('P1', 4, [2, 4]);
  node.disconnect();
  // 掉线期间本地“以为”第二段没确认；接收方报告它其实已核验
  const rec = node.reconnect([{ packId: 'P1', span: [4, 6] }]);
  assert.equal(rec.reconciled[0].recovered, true);
  const pack = node.transfer.packs.get('P1');
  assert.equal(pack.segments.every((s) => s.acked), true);
  assert.equal(pack.status, 'completed');
  // 承诺履行后 promised pin 解除（freeze pin 仍在）
  assert.equal(node.ring.pinKinds(4, 2).has('promised'), false);
  assert.equal(node.ring.pinKinds(4, 2).has('freeze'), true);
});

test('接手方：可核验可交付部分，不能重新取已滚出的原始点', async () => {
  const node = await setup();
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  node.ack('P1', 4, [2, 4]);
  const ho = node.handoff('engineer-b');
  assert.deepEqual(ho.deliverable.map((d) => d.span), [[4, 6]]);
  assert.equal(ho.oldApprovalScope[0].eventKey, 'e1@boot4');
  // seq1 从未进入 pack，且已被环滚动逻辑覆盖场景下不可重取
  const r1 = node.refetch('P1', 99);
  assert.equal(r1.ok, false);
  assert.match(r1.reason, /不能重新取/);
  // retained 的点可以重新取
  const r2 = node.refetch('P1', 5);
  assert.equal(r2.ok, true);
  assert.equal(r2.data.seq, 5);
});

test('回收：不能只凭上传进度，未取证事件未确认前槽位不可回收', async () => {
  const node = await setup();
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  node.ack('P1', 4, [2, 4]);
  // 只确认一半：承诺仍在
  let view = node.reclaimView();
  assert.equal(view.reclaimable.length, 0);
  assert.ok(view.held.some((h) => h.seq === 4
    && h.holders.some((x) => x.kind === 'promised')));
  node.ack('P1', 4, [4, 6]);
  view = node.reclaimView();
  // promised 解除，但 e1/e2 仍是未取证事件，freeze pin 继续持有
  assert.equal(view.reclaimable.length, 0);
  assert.ok(view.held.every((h) => h.holders.every((x) => x.kind === 'freeze')));
  // 关闭事件并解除 freeze 后槽位才可回收
  node.freeze.closeEvent('e1', 4);
  node.ring.unpin('e1@boot4');
  node.freeze.closeEvent('e2', 4);
  node.ring.unpin('e2@boot4');
  view = node.reclaimView();
  assert.equal(view.reclaimable.length, 6);
  const run = node.runReclaim();
  assert.equal(run.reclaimed.length, 6);
  assert.equal(node.ring.size, 0);
});

test('故障包：工程师能查清诊断还缺什么', async () => {
  const node = await setup();
  node.issuePack({ packId: 'P2', role: 'partner', eventId: 'e2', boot: 4, span: [4, 8] });
  const fp = node.faultPackage('e2', 4);
  assert.equal(fp.device, 'feed');
  assert.deepEqual(fp.minimalDiagnosable.requestedMinimalSpan, [4, 7]);
  assert.equal(fp.minimalDiagnosable.diagnosableRemotely, true);
  assert.deepEqual(fp.whatIsMissing.gapSeqs.map((g) => g.seq), [8]);
  assert.equal(fp.evidenceTiers.onsiteOnly[0].field, 'local');
  assert.equal(fp.evidenceTiers.onsiteOnly[0].verifiableBy, 'onsite');
  assert.equal(fp.packs[0].packId, 'P2');
});

test('重启：旧 pack 作废，已滚出点不可恢复，新代事件独立', async () => {
  const node = await setup();
  node.issuePack({ packId: 'P1', role: 'partner', eventId: 'e1', boot: 4, span: [2, 6] });
  node.ack('P1', 4, [2, 4]);
  node.reboot(5);
  const pack = node.transfer.packs.get('P1');
  assert.equal(pack.revoked, true);
  assert.match(pack.revokeReason, /重启/);
  assert.equal(node.ring.availability(4, 2), 'reboot-lost');
  const rf = node.refetch('P1', 2);
  assert.equal(rf.ok, false);
  assert.match(rf.reason, /不能重新取/);
});
