// 保留取舍策略：环缓存被多个事件占满时如何处置新样本。
//
// 取舍原则（优先级从高到低，高优先级绝不自动牺牲）：
//  1. 已经承诺交付（promised pin）的范围——批准过的证据必须保住；
//  2. 已冻结事件引用的 freeze pin——冻结是现场作出的取证承诺，
//     策略不得为了装新样本而自动降级；显式放弃由 downgradeFor 触发；
//  3. 完全没有 pin 的槽位——允许环自然滚动覆盖。
//
// 因此新样本到达时只有两种结果：
//  - 有空闲槽位（含可滚动覆盖的无 pin 槽位）：装入；
//  - 全部槽位都在 pin 保护下：拒绝，登记缺口，并尽量保留可传的独立迹象。
// 独立迹象（sign）是计数/供料等 partner 可见通道的合成派生证据，
// 占用独立预算，不含原始点、不含 local-only 字段。

export class RetentionPolicy {
  constructor(ring, freezeManager, contract) {
    this.ring = ring;
    this.freeze = freezeManager;
    this.contract = contract;
    this.signBudget = contract.limits.signCapacity;
    /** @type {object[]} 独立迹象（不占原始样本容量） */
    this.signs = [];
    /** 所有溢出/降级决策的审计记录 */
    this.decisions = [];
  }

  /**
   * 处理一个到达的样本。
   * @returns {object} 决策记录
   */
  handleArrival(sample) {
    const attempt = this.ring.admit(sample);
    if (attempt.status === 'accepted') {
      this.freeze.onSampleArrived(sample);
      return { seq: sample.seq, boot: sample.boot, decision: 'accepted' };
    }
    if (attempt.reason === 'stale-generation') {
      return {
        seq: sample.seq, boot: sample.boot, decision: 'rejected',
        reason: 'stale-generation',
        detail: `样本属于旧 boot ${sample.boot}，当前运行 boot ${this.ring.boot}`,
      };
    }

    // 第一选择：挤掉完全没有 pin 的最旧槽位（正常环滚动）。
    if (attempt.unpinnedCandidates.length) {
      const victimKey = attempt.unpinnedCandidates[0];
      const evicted = this.ring.forceEvict(victimKey, 'ring-overwrite');
      const retry = this.ring.admit(sample);
      if (retry.status === 'accepted') {
        this.freeze.onSampleArrived(sample);
        const decision = {
          seq: sample.seq, boot: sample.boot,
          decision: 'accepted-after-overwrite',
          evicted,
        };
        this.decisions.push(decision);
        return decision;
      }
    }

    // 确定装不下：所有剩余槽位都被 freeze/promised pin 保护。
    // 登记相关事件的缺口，并保留还能传的独立迹象。
    this.freeze.markRejected(sample);
    const sign = this.#synthesizeSign(sample);
    const decision = {
      seq: sample.seq,
      boot: sample.boot,
      decision: 'rejected-overflow',
      missingSegments: this.#missingSegmentsFor(sample),
      whyNotAccepted: this.#whyNotAccepted(),
      independentSign: sign,
    };
    this.decisions.push(decision);
    return decision;
  }

  /**
   * 显式降级：现场/上层明确放弃某事件在某槽位的未承诺趋势片。
   * 已 promised 的槽位不允许通过该接口降级。
   */
  downgradeFor(eventId, boot, seq) {
    const kinds = this.ring.pinKinds(boot, seq);
    if (kinds.has('promised')) {
      return {
        ok: false,
        reason: `槽位 ${boot}:${seq} 已承诺交付，不能降级`,
      };
    }
    const ok = this.freeze.onPolicyDowngrade(boot, seq, eventId);
    const decision = {
      ok,
      eventId, boot, seq,
      decision: ok ? 'explicit-policy-downgrade' : 'downgrade-noop',
    };
    this.decisions.push(decision);
    return decision;
  }

  /** 独立迹象：只用 partner 可见的前缀通道合成，local-only 字段绝不进入。 */
  #synthesizeSign(sample) {
    if (this.signs.length >= this.signBudget) return null;
    const fields = this.contract.limits.prefixChannels;
    const sign = {
      kind: 'synthetic-sign',
      boot: sample.boot,
      seq: sample.seq,
      // 模拟现场转发：只有合成设备状态，没有原始点，也没有 local 字段。
      channels: Object.fromEntries(fields.map((f) => [f, sample[f] ?? null])),
      note: '派生迹象，不能替代原始点；仅在原始样本无法装入时用于远侧趋势判断',
      verifiableBy: 'partner',
    };
    this.signs.push(sign);
    return sign;
  }

  #whyNotAccepted() {
    const promised = [];
    const frozen = [];
    for (const [key, holders] of this.ring.pins) {
      for (const [id, kind] of holders) {
        if (kind === 'promised') promised.push(`${key}<-${id}`);
        else frozen.push(`${key}<-${id}`);
      }
    }
    return [
      '剩余槽位全部处于 pin 保护：',
      `已承诺交付 ${promised.length ? promised.join(',') : '无'}；`,
      `未取证事件冻结 ${frozen.length ? frozen.join(',') : '无'}。`,
      '冻结与承诺范围不能为新样本自动牺牲，故该样本无法装入。',
    ].join('');
  }

  #missingSegmentsFor(sample) {
    const out = [];
    for (const event of this.freeze.events.values()) {
      if (event.boot !== sample.boot || event.status !== 'open') continue;
      const [lo, hi] = event.requestedSpan;
      if (sample.seq < lo || sample.seq >= hi) continue;
      out.push({
        event: `${event.id}@boot${event.boot}`,
        seq: sample.seq,
        reason: 'rejected-overflow',
      });
    }
    return out;
  }
}
