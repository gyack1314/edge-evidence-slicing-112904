// 代际感知的小环缓存（容量以样本数计）。
//
// 关键规则：
// - 槽位按 (boot, seq) 标识；reboot 换一代，旧代槽位整体作废，
//   已交付证据由传输层另存，环本身不再保留旧原始点。
// - pin 表示某个槽位被“仍在等待取证”的事件或已承诺交付的包引用；
//   pin 有类型：freeze（待取证）/ promised（已批准/已下发承诺）。
// - 缓存满时，未 pin 的最旧样本可被新样本挤掉；被 pin 的槽位受保护，
//   由上层策略决定降级哪些未承诺的 freeze pin（见 policy.mjs）。
// - 已滚出的原始点不可重新取回：ring 只记录“曾经存在过”的元数据，
//   数据本体一旦驱逐/重启即消失。

import { slotKey } from './contract.mjs';

export class RingBuffer {
  constructor(capacity, boot) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error('环容量必须是正整数');
    }
    this.capacity = capacity;
    this.boot = boot;
    /** @type {Map<string, object>} key -> 槽位（含样本本体） */
    this.slots = new Map();
    /** @type {Map<string, Map<string, string>>} slotKey -> (pinId -> pinKind) */
    this.pins = new Map();
    /** 已滚出/作废的槽位元数据（不含样本本体，无法还原） */
    this.evicted = new Map();
    /** 每代见过的最大 seq，用于判断“从未到达”与“已滚出” */
    this.highWater = new Map([[boot, -1]]);
  }

  key(boot, seq) {
    return slotKey(boot, seq);
  }

  has(boot, seq) {
    return this.slots.has(this.key(boot, seq));
  }

  get(boot, seq) {
    return this.slots.get(this.key(boot, seq)) ?? null;
  }

  oldestKey() {
    for (const key of this.slots.keys()) return key;
    return null;
  }

  /** 当前物理占用槽位数。 */
  get size() {
    return this.slots.size;
  }

  get free() {
    return this.capacity - this.slots.size;
  }

  pin(boot, seq, pinId, kind) {
    const key = this.key(boot, seq);
    if (!this.slots.has(key)) return false;
    if (!this.pins.has(key)) this.pins.set(key, new Map());
    this.pins.get(key).set(pinId, kind);
    return true;
  }

  unpin(pinId) {
    let released = 0;
    // 先收集再删除，避免在 Map 迭代过程中改动迭代器。
    const emptyKeys = [];
    for (const [key, holders] of this.pins) {
      if (holders.delete(pinId)) released += 1;
      if (holders.size === 0) emptyKeys.push(key);
    }
    for (const key of emptyKeys) this.pins.delete(key);
    return released;
  }

  pinKinds(boot, seq) {
    const holders = this.pins.get(this.key(boot, seq));
    return holders ? new Set(holders.values()) : new Set();
  }

  isPinned(boot, seq) {
    return this.pins.has(this.key(boot, seq));
  }

  /** 引用该槽位的全部 pin，形如 [{id, kind}]。 */
  pinHolders(boot, seq) {
    const holders = this.pins.get(this.key(boot, seq));
    if (!holders) return [];
    return [...holders.entries()].map(([id, kind]) => ({ id, kind }));
  }

  /** 重启：换代。当前代所有槽位作废且不可恢复，pin 全部解除。 */
  reboot(newBoot) {
    if (newBoot <= this.boot) throw new Error(`新 boot ${newBoot} 必须大于当前 boot ${this.boot}`);
    const lost = [];
    for (const [key, slot] of this.slots) {
      lost.push({ boot: slot.boot, seq: slot.seq, reason: 'reboot' });
      this.evicted.set(key, { boot: slot.boot, seq: slot.seq, reason: 'reboot' });
    }
    this.slots.clear();
    this.pins.clear();
    this.boot = newBoot;
    this.highWater.set(newBoot, -1);
    return lost;
  }

  /**
   * 尝试接纳一个样本。
   * @returns {{status:'accepted', key:string} |
   *           {status:'full', unpinnedCandidates:string[], key:string}}
   */
  admit(sample) {
    const key = this.key(sample.boot, sample.seq);
    if (sample.boot !== this.boot) {
      return { status: 'full', unpinnedCandidates: [], key, reason: 'stale-generation' };
    }
    const prev = this.highWater.get(sample.boot) ?? -1;
    this.highWater.set(sample.boot, Math.max(prev, sample.seq));
    if (this.slots.has(key)) return { status: 'accepted', key, duplicated: true };
    if (this.slots.size < this.capacity) {
      this.slots.set(key, { ...sample });
      return { status: 'accepted', key };
    }
    const unpinnedCandidates = [];
    for (const key2 of this.slots.keys()) {
      if (!this.pins.has(key2)) unpinnedCandidates.push(key2);
    }
    return { status: 'full', unpinnedCandidates, key };
  }

  /** 环自然滚动：挤掉一个未 pin 的最旧槽位。 */
  forceEvict(key, reason = 'ring-overwrite') {
    const slot = this.slots.get(key);
    if (!slot) return null;
    if (this.pins.has(key)) {
      throw new Error(`不能驱逐被 pin 保护的槽位 ${key}`);
    }
    this.slots.delete(key);
    const record = { boot: slot.boot, seq: slot.seq, reason };
    this.evicted.set(key, record);
    return record;
  }

  /** 策略降级后，freeze pin 被显式放弃，槽位才可被挤掉。 */
  releasePinFor(boot, seq, pinId) {
    const key = this.key(boot, seq);
    const holders = this.pins.get(key);
    if (!holders) return false;
    holders.delete(pinId);
    if (holders.size === 0) this.pins.delete(key);
    return true;
  }

  /**
   * 该 (boot,seq) 的原始点是否还能重新取证。
   * - retained：在环内，可取
   * - reboot-lost：曾到达，但设备重启换代，旧代原始点已作废
   * - evicted：曾经到达，已被环滚动/回收，不可重新取
   * - never-seen：该代水位从未到过这里
   * - stale-generation：非当前 boot 且本机从未见过该点
   */
  availability(boot, seq) {
    const key = this.key(boot, seq);
    if (this.slots.has(key)) return 'retained';
    const gone = this.evicted.get(key);
    if (gone) return gone.reason === 'reboot' ? 'reboot-lost' : 'evicted';
    if (boot !== this.boot) return 'stale-generation';
    const high = this.highWater.get(boot) ?? -1;
    return seq <= high ? 'evicted' : 'never-seen';
  }

  /** 当前可被回收的槽位（无任何 pin），按从旧到新。 */
  reclaimableSlots() {
    const out = [];
    for (const [key, slot] of this.slots) {
      if (!this.pins.has(key)) out.push({ boot: slot.boot, seq: slot.seq, key });
    }
    return out;
  }

  snapshot() {
    return {
      boot: this.boot,
      capacity: this.capacity,
      size: this.slots.size,
      slots: [...this.slots.values()].map(({ boot, seq }) => ({ boot, seq })),
      pinned: [...this.pins.entries()].map(([key, holders]) => ({
        key,
        holders: [...holders.entries()].map(([id, kind]) => ({ id, kind })),
      })),
      evicted: [...this.evicted.values()],
    };
  }
}
