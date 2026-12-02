import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RingBuffer } from '../src/ring-buffer.mjs';

const sample = (seq, boot = 1) => ({ boot, seq, feed: 1, count: seq });

test('环：容量以样本数计，满后未 pin 最旧槽位可被挤掉', () => {
  const ring = new RingBuffer(3, 1);
  for (const seq of [1, 2, 3]) assert.equal(ring.admit(sample(seq)).status, 'accepted');
  assert.equal(ring.size, 3);
  const full = ring.admit(sample(4));
  assert.equal(full.status, 'full');
  assert.deepEqual(full.unpinnedCandidates, ['1:1', '1:2', '1:3']);
  ring.forceEvict('1:1');
  assert.equal(ring.admit(sample(4)).status, 'accepted');
  assert.equal(ring.has(1, 1), false);
  assert.equal(ring.availability(1, 1), 'evicted');
});

test('环：pin 保护的槽位不能驱逐，强驱会抛错', () => {
  const ring = new RingBuffer(2, 1);
  ring.admit(sample(1));
  ring.admit(sample(2));
  assert.equal(ring.pin(1, 1, 'e1', 'freeze'), true);
  assert.throws(() => ring.forceEvict('1:1'), /pin 保护/);
  assert.equal(ring.admit(sample(3)).status, 'full');
  assert.deepEqual(ring.admit(sample(3)).unpinnedCandidates, ['1:2']);
});

test('环：同槽位可有多个 pin，全部解除后才可回收', () => {
  const ring = new RingBuffer(2, 1);
  ring.admit(sample(1));
  ring.pin(1, 1, 'e1', 'freeze');
  ring.pin(1, 1, 'P1', 'promised');
  assert.deepEqual([...ring.pinKinds(1, 1)].sort(), ['freeze', 'promised']);
  ring.unpin('e1');
  assert.equal(ring.isPinned(1, 1), true);
  ring.unpin('P1');
  assert.equal(ring.isPinned(1, 1), false);
  assert.deepEqual(ring.reclaimableSlots().map((s) => s.seq), [1]);
});

test('环：重启换代，旧槽位全部作废且不可恢复', () => {
  const ring = new RingBuffer(3, 1);
  for (const seq of [1, 2]) ring.admit(sample(seq));
  ring.pin(1, 1, 'e1', 'freeze');
  const lost = ring.reboot(2);
  assert.equal(lost.length, 2);
  assert.equal(ring.boot, 2);
  assert.equal(ring.size, 0);
  assert.equal(ring.availability(1, 1), 'reboot-lost');
  assert.equal(ring.admit(sample(1, 1)).status, 'full'); // 旧代样本拒收
  assert.throws(() => ring.reboot(2), /新 boot/);
});

test('环：从未到达与已滚出可区分', () => {
  const ring = new RingBuffer(2, 1);
  ring.admit(sample(1));
  ring.admit(sample(2));
  assert.equal(ring.availability(1, 5), 'never-seen');
  ring.forceEvict('1:1');
  assert.equal(ring.availability(1, 1), 'evicted');
});
