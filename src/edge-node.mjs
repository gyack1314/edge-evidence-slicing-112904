// 边缘节点门面：把环缓存、冻结管理、保留策略、传输管理组装成一台设备。
// 支持载入新设备（合同）与现场动作（冻结、现场核验、重启、回收）。

import { loadContract } from './contract.mjs';
import { FreezeManager } from './freeze-manager.mjs';
import { RetentionPolicy } from './policy.mjs';
import { RingBuffer } from './ring-buffer.mjs';
import { TransferManager } from './transfer-manager.mjs';

export class EdgeNode {
  /**
   * @param {object|string} contract 已解析的合同对象，或合同 JSON 文本
   * @param {string} [sourceName]
   */
  constructor(contract, sourceName) {
    this.contract = typeof contract === 'string'
      ? loadContract(contract, sourceName)
      : contract;
    this.ring = new RingBuffer(this.contract.capacity, this.contract.boot);
    this.freeze = new FreezeManager(this.ring, this.contract);
    this.policy = new RetentionPolicy(this.ring, this.freeze, this.contract);
    this.transfer = new TransferManager(this.ring, this.freeze, this.contract);
    /** 已处理过的到达条目，避免重复喂入 */
    this.ingested = new Set();
  }

  /** 接入一个真实/模拟样本，返回保留策略的决策。 */
  ingest(sample) {
    const key = `${sample.boot}:${sample.seq}`;
    if (this.ingested.has(key)) {
      return { decision: 'duplicate', key };
    }
    this.ingested.add(key);
    return this.policy.handleArrival(sample);
  }

  /** 现场冻结一次事件（核对设备序号、采样边界、已覆盖缺口）。 */
  freezeEvent(request) {
    return this.freeze.requestFreeze(request);
  }

  /** 现场记录仅本地可判字段的核验结论。 */
  onsiteVerify(eventId, boot, finding) {
    return this.freeze.recordOnsiteFinding(eventId, boot, finding);
  }

  /** 显式放弃某事件在某槽位的未承诺趋势片（已承诺槽位会被拒绝）。 */
  downgrade(eventId, boot, seq) {
    return this.policy.downgradeFor(eventId, boot, seq);
  }

  issuePack(params) {
    return this.transfer.issue(params);
  }

  ack(packId, boot, span, context) {
    return this.transfer.ack(packId, boot, span, context);
  }

  disconnect() {
    this.transfer.setOnline(false);
    return { online: false };
  }

  reconnect(receiverReport) {
    return this.transfer.reconnect(receiverReport);
  }

  handoff(newReceiverId, overrides) {
    return this.transfer.handoff(newReceiverId, overrides);
  }

  refetch(packId, seq) {
    return this.transfer.refetch(packId, seq);
  }

  reboot(newBoot) {
    const lost = this.ring.reboot(newBoot);
    this.freeze.onReboot(newBoot);
    // 换代后旧 pack 的承诺自动失效（原始点已不存在），保留记录用于审计。
    for (const pack of this.transfer.packs.values()) {
      if (pack.boot !== newBoot) {
        pack.revoked = true;
        pack.revokeReason = `设备重启到 boot ${newBoot}，旧代原始点已作废`;
        pack.status = 'revoked';
      }
    }
    return { boot: newBoot, lostSlots: lost };
  }

  /** 回收视图：现场能看到哪些缓存现在可回收、哪些仍被持有及原因。 */
  reclaimView() {
    return this.transfer.reclaimableSlots();
  }

  runReclaim() {
    return this.transfer.runReclaim();
  }

  faultPackage(eventId, boot) {
    return this.transfer.buildFaultPackage(eventId, boot);
  }

  /** 面向 CLI 的整体状态快照。 */
  state() {
    return {
      device: this.contract.device,
      ring: this.ring.snapshot(),
      events: [...this.freeze.events.keys()].map((k) => this.freeze.publicEvent(k)),
      packs: [...this.transfer.packs.keys()].map((id) => this.transfer.publicPack(id)),
      signs: this.policy.signs,
      policyDecisions: this.policy.decisions,
      reclaim: this.transfer.reclaimableSlots(),
    };
  }
}
