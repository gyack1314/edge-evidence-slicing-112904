// 冻结管理：把一次故障锚定到环缓存里的真实样本。
//
// 冻结时必须核对三件事：
//  1. 设备序号（device/boot 代际是否匹配）；
//  2. 实际采样边界——合同写的 span 只是“想要的范围”，左闭右开，
//     冻结只引用期内已经真正到达的样本，后续到达的样本再动态补入；
//  3. 已覆盖缺口——每个没拿到原始点的 seq 都要登记原因，
//     区分“尚未到达 / 缓存满被拒 / 策略降级 / 重启丢失”。
//
// 多个相邻故障可共享仍有相同原始依据的区段（同 boot、同前缀通道哈希）；
// 同名事件发生在重启后属于不同代际，不能共用前缀。

import { createHash } from 'node:crypto';
import { eventKey, isOnsiteOnly } from './contract.mjs';

const GAP_REASONS = {
  'never-arrived': '样本在覆盖期内尚未到达',
  'rejected-overflow': '环缓存占满，新样本无法装入',
  'policy-downgrade': '未承诺的趋势片被保留策略降级为缺口',
  'reboot-lost': '设备重启，旧代原始点已作废',
};

export class FreezeManager {
  /**
   * @param {import('./ring-buffer.mjs').RingBuffer} ring
   * @param {object} contract 已校验的本地合同
   */
  constructor(ring, contract) {
    this.ring = ring;
    this.contract = contract;
    /** @type {Map<string, object>} eventKey -> 事件冻结记录 */
    this.events = new Map();
  }

  /**
   * 请求一次冻结。
   * @param {{id:string, boot:number, seq:number, span:[number,number]}} request
   * @returns {{ok:boolean, errors:string[], event?:object}}
   */
  requestFreeze(request) {
    const { id, boot, seq, span } = request;
    const errors = [];
    // 1) 设备序号与代际核对。
    if (boot !== this.ring.boot) {
      errors.push(`设备代际不符：冻结请求 boot ${boot}，当前运行 boot ${this.ring.boot}`);
    }
    const [wantLo, wantHi] = span;
    if (wantLo > seq || seq >= wantHi) {
      errors.push(`锚点 seq ${seq} 必须落在冻结范围 [${wantLo},${wantHi}) 内`);
    }
    const key = eventKey(id, boot);
    if (this.events.has(key)) errors.push(`事件 ${key} 已冻结，不能重复冻结`);
    if (errors.length) return { ok: false, errors };

    // 2) 实际采样边界：只 pin 此刻环内真实存在、且落在期望范围内的样本。
    const pins = [];
    const gaps = [];
    for (let s = wantLo; s < wantHi; s += 1) {
      if (this.ring.has(boot, s)) {
        this.ring.pin(boot, s, key, 'freeze');
        pins.push(s);
      } else {
        gaps.push(this.#gap(boot, s));
      }
    }

    const event = {
      id,
      boot,
      anchor: seq,
      requestedSpan: [wantLo, wantHi],
      // coveredSpan 是当前真实覆盖的最小连续闭包；覆盖不连续时仍按期望范围表达，
      // 具体缺口以 gaps 为准。
      coveredSpan: pins.length ? [Math.min(...pins), Math.max(...pins) + 1] : null,
      pins: new Set(pins),
      gaps,
      rejected: [],
      status: 'open',
      // 现场核验结论由单独的 onsite 动作写入；远端不可见字段不能被远端复核。
      onsiteFindings: [],
      basisHash: null,
      sharedWith: [],
    };
    this.events.set(key, event);
    this.#recomputeBasis(event);
    this.#recomputeSharing();
    return { ok: true, errors: [], event: this.publicEvent(key) };
  }

  /** 新样本到达：补入所有仍 open 且覆盖该 seq 的事件。 */
  onSampleArrived(sample) {
    const touched = [];
    for (const [key, event] of this.events) {
      if (event.status !== 'open' || sample.boot !== event.boot) continue;
      const [lo, hi] = event.requestedSpan;
      if (sample.seq < lo || sample.seq >= hi) continue;
      if (event.pins.has(sample.seq)) continue;
      if (this.ring.pin(sample.boot, sample.seq, key, 'freeze')) {
        event.pins.add(sample.seq);
        event.gaps = event.gaps.filter((g) => g.seq !== sample.seq);
        const seqs = [...event.pins];
        event.coveredSpan = [Math.min(...seqs), Math.max(...seqs) + 1];
        touched.push(key);
      }
    }
    for (const key of touched) this.#recomputeBasis(this.events.get(key));
    if (touched.length) this.#recomputeSharing();
    return touched;
  }

  /** 样本因环满被拒：登记为所有相关 open 事件的缺口（独立迹象仍可由上层补 sign）。 */
  markRejected(sample, reason = 'rejected-overflow') {
    const touched = [];
    for (const [key, event] of this.events) {
      if (event.status !== 'open' || sample.boot !== event.boot) continue;
      const [lo, hi] = event.requestedSpan;
      if (sample.seq < lo || sample.seq >= hi) continue;
      if (event.pins.has(sample.seq)) continue;
      const existing = event.gaps.find((g) => g.seq === sample.seq);
      if (existing) {
        existing.reason = reason; // 到达后被拒，覆盖“尚未到达”的初判
      } else {
        event.gaps.push({ boot: sample.boot, seq: sample.seq, reason });
      }
      if (!event.rejected.includes(sample.seq)) event.rejected.push(sample.seq);
      touched.push(key);
    }
    return touched;
  }

  /** 策略驱逐：被降级的 freeze pin 变缺口。 */
  onPolicyDowngrade(boot, seq, eventId) {
    const key = eventKey(eventId, boot);
    const event = this.events.get(key);
    if (!event || !event.pins.has(seq)) return false;
    this.ring.releasePinFor(boot, seq, key);
    event.pins.delete(seq);
    event.gaps.push({ boot, seq, reason: 'policy-downgrade' });
    const seqs = [...event.pins];
    event.coveredSpan = seqs.length ? [Math.min(...seqs), Math.max(...seqs) + 1] : null;
    this.#recomputeBasis(event);
    this.#recomputeSharing();
    return true;
  }

  /** 重启换代：旧代未取证事件的剩余缺口全部定性为重启丢失，事件不可再满足。 */
  onReboot(newBoot) {
    for (const event of this.events.values()) {
      if (event.boot === newBoot) continue;
      const [lo, hi] = event.requestedSpan;
      for (let s = lo; s < hi; s += 1) {
        const wasPinned = event.pins.has(s);
        if (wasPinned) {
          // 环已换代，pin 随之消失，原始点不可重新取。
          event.pins.delete(s);
        }
        const existing = event.gaps.find((g) => g.seq === s);
        if (existing) {
          // 已有缺口（如容量拒绝）统一改写为重启丢失，避免重复登记。
          existing.reason = 'reboot-lost';
        } else {
          event.gaps.push({ boot: event.boot, seq: s, reason: 'reboot-lost' });
        }
      }
      event.coveredSpan = null;
      event.status = event.status === 'open' ? 'unfulfillable' : event.status;
      event.basisHash = null;
    }
    this.#recomputeSharing();
  }

  /** 现场才能核验的字段结论（远端只能看到结论标签，看不到原始字段值）。 */
  recordOnsiteFinding(eventId, boot, finding) {
    const event = this.events.get(eventKey(eventId, boot));
    if (!event) throw new Error(`未知事件 ${eventKey(eventId, boot)}`);
    const record = {
      at: finding.at,
      field: finding.field,
      check: finding.check,
      result: finding.result,
      verifiableBy: 'onsite',
    };
    if (!isOnsiteOnly(this.contract, finding.field)) {
      throw new Error(`字段 ${finding.field} 不是仅现场可判字段，应走常规证据`);
    }
    event.onsiteFindings.push(record);
    return record;
  }

  /**
   * 远端可诊断的最小范围：锚点前 evidenceNeedsPre 个已覆盖样本 + 锚点本身。
   * 仅现场可判的定位字段会扩大“定位需求”，但在包内标记为 ON_SITE_ONLY，
   * 远端据此区分“可检依据”和“仅现场可判”。
   */
  minimalDiagnosable(eventId, boot) {
    const event = this.events.get(eventKey(eventId, boot));
    if (!event) throw new Error(`未知事件 ${eventKey(eventId, boot)}`);
    const needPre = this.contract.limits.evidenceNeedsPre;
    const desiredLo = Math.max(event.requestedSpan[0], event.anchor - needPre);
    const desiredHi = event.anchor + 1;
    const available = [...event.pins]
      .filter((s) => s >= desiredLo && s < desiredHi)
      .sort((a, b) => a - b);
    const missing = [];
    for (let s = desiredLo; s < desiredHi; s += 1) {
      if (!event.pins.has(s)) {
        const gap = event.gaps.find((g) => g.seq === s);
        missing.push({ boot: event.boot, seq: s, reason: gap?.reason ?? 'never-arrived' });
      }
    }
    return {
      event: eventKey(eventId, boot),
      requestedMinimalSpan: [desiredLo, desiredHi],
      availableSpan: available.length ? [available[0], available[available.length - 1] + 1] : null,
      availableSeqs: available,
      missing,
      diagnosableRemotely: missing.length === 0,
      // 参与定位、但远端只能看到现场结论的字段。
      onsiteOnlyLocating: this.contract.limits.onsiteLocating.map((field) => ({
        field,
        verifiableBy: 'onsite',
        onsiteFinding: event.onsiteFindings.find((f) => f.field === field) ?? null,
      })),
    };
  }

  /**
   * 现场本地诊断：用前缀通道（供料/计数/脉冲…）判断是设备先卡住还是进料先停。
   * 每个支撑点都标注 partner 可检还是仅 onsite 可判。
   */
  diagnose(eventId, boot) {
    const event = this.events.get(eventKey(eventId, boot));
    if (!event) throw new Error(`未知事件 ${eventKey(eventId, boot)}`);
    const channels = this.contract.limits.prefixChannels;
    const support = [];
    const seqs = [...event.pins].sort((a, b) => a - b);
    for (const seq of seqs) {
      const sample = this.ring.get(boot, seq);
      if (!sample) continue;
      for (const field of channels) {
        support.push({
          seq,
          field,
          value: sample[field],
          verifiableBy: isOnsiteOnly(this.contract, field) ? 'onsite' : 'partner',
        });
      }
    }
    // 诊断窗口：锚点及锚点之前已覆盖的样本（故障前变化 + 故障时刻）。
    const window = seqs.filter((s) => s <= event.anchor);
    const feed = channels[0];
    // 计数/脉冲类通道：名称匹配 count/cnt/pulse，停摆说明机构停止动作。
    const motionChannels = channels.filter((f) => /count|cnt|pulse/i.test(f));
    let conclusion = 'insufficient-evidence';
    let rationale = '锚点前样本不足，无法区分设备卡住与进料停止';

    if (window.length >= 2) {
      const feedWentOff = window.some((s) => this.ring.get(boot, s)?.[feed] === 0);
      // 运动通道“末端停摆”：任一计数/脉冲通道在最后两个窗口样本间不再变化，
      // 即说明机构在锚点时刻已停止动作（不要求所有通道同时停）。
      const lastTwo = window.slice(-2);
      const motionStalledAtEnd = motionChannels.some((field) => {
        const values = lastTwo.map((s) => this.ring.get(boot, s)?.[field]);
        return values[0] === values[1];
      });
      // 全程冻结用于“同时发生”的歧义判断。
      const motionFrozen = motionChannels.some((field) => {
        const values = window.map((s) => this.ring.get(boot, s)?.[field]);
        return values.every((v) => v === values[0]);
      });
      if (motionStalledAtEnd && !feedWentOff) {
        conclusion = 'device-jammed-first';
        rationale = `运动通道 ${motionChannels.join('/')} 在锚点附近停摆，而供料 ${feed} 仍未停，判定设备先卡住`;
      } else if (feedWentOff && !motionStalledAtEnd) {
        conclusion = 'feed-stopped-first';
        rationale = `供料通道 ${feed} 先归零，运动通道当时仍在变化，判定进料先停`;
      } else if (feedWentOff && motionFrozen) {
        conclusion = 'ambiguous-both';
        rationale = '供料归零与运动通道冻结同时出现，需要更早日段或现场字段判定';
      }
    }
    return {
      event: eventKey(eventId, boot),
      conclusion,
      rationale,
      support,
      onsiteFindings: event.onsiteFindings,
      gaps: event.gaps.map((g) => ({ ...g, explanation: GAP_REASONS[g.reason] })),
    };
  }

  closeEvent(eventId, boot) {
    const event = this.events.get(eventKey(eventId, boot));
    if (!event) return false;
    event.status = 'closed';
    return true;
  }

  publicEvent(key) {
    const event = this.events.get(key);
    if (!event) return null;
    return {
      id: event.id,
      boot: event.boot,
      anchor: event.anchor,
      status: event.status,
      requestedSpan: [...event.requestedSpan],
      coveredSpan: event.coveredSpan ? [...event.coveredSpan] : null,
      pinnedSeqs: [...event.pins].sort((a, b) => a - b),
      gaps: event.gaps
        .map((g) => ({ ...g, explanation: GAP_REASONS[g.reason] }))
        .sort((a, b) => a.seq - b.seq),
      basisHash: event.basisHash,
      sharedWith: [...event.sharedWith],
      onsiteFindings: event.onsiteFindings.map((f) => ({ ...f })),
    };
  }

  #gap(boot, seq) {
    const availability = this.ring.availability(boot, seq);
    // 水位已到过该 seq 但环里没有：要么曾被挤掉，要么到达时被容量拒绝。
    if (availability === 'evicted') return { boot, seq, reason: 'rejected-overflow' };
    if (availability === 'reboot-lost' || availability === 'stale-generation') {
      return { boot, seq, reason: 'reboot-lost' };
    }
    return { boot, seq, reason: 'never-arrived' };
  }

  #recomputeBasis(event) {
    // 原始依据哈希只纳入远端可见的前缀通道：共享判定必须让接收方也能复核。
    const channels = this.contract.limits.prefixChannels;
    const hash = createHash('sha256');
    hash.update(`${this.contract.device}|boot${event.boot}|`);
    for (const seq of [...event.pins].sort((a, b) => a - b)) {
      const sample = this.ring.get(event.boot, seq);
      if (!sample) continue;
      hash.update(`${seq}:${channels.map((c) => sample[c]).join(',')};`);
    }
    event.basisHash = event.pins.size ? hash.digest('hex').slice(0, 16) : null;
  }

  #recomputeSharing() {
    const open = [...this.events.values()];
    for (const event of open) event.sharedWith = [];
    for (let i = 0; i < open.length; i += 1) {
      for (let j = i + 1; j < open.length; j += 1) {
        const a = open[i];
        const b = open[j];
        if (a.boot !== b.boot) continue; // 重启后不同代际，禁止共用前缀
        const overlap = [...a.pins].filter((s) => b.pins.has(s)).sort((x, y) => x - y);
        if (!overlap.length) continue;
        // 共享依据只在交叠区段上计算：两个事件对同一批原始点的
        // 前缀通道取值必须完全一致，接收方才能复核并复用同一份分片。
        const basisA = this.#basisFor(a, overlap);
        const basisB = this.#basisFor(b, overlap);
        if (basisA !== basisB) continue;
        const shared = { event: eventKey(b.id, b.boot), basisHash: basisA, seqs: overlap };
        a.sharedWith.push(shared);
        b.sharedWith.push({ ...shared, event: eventKey(a.id, a.boot) });
      }
    }
  }

  #basisFor(event, seqs) {
    const channels = this.contract.limits.prefixChannels;
    const hash = createHash('sha256');
    hash.update(`${this.contract.device}|boot${event.boot}|`);
    for (const seq of seqs) {
      const sample = this.ring.get(event.boot, seq);
      if (!sample) continue;
      hash.update(`${seq}:${channels.map((c) => sample[c]).join(',')};`);
    }
    return hash.digest('hex').slice(0, 16);
  }
}

export { GAP_REASONS };
