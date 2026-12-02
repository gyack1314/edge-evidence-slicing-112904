// 传输与增量批准。
//
// - 一次批准（issue）生成一个 pack，按合同 segmentSize 切成左闭右开的段；
// - pack 字段按角色可见性投影，local-only 字段永远不进入远端 pack；
// - 旧批准只适用于原事件和字段：事件/boot/字段集/设备任一变化，旧 ack 立即作废；
// - 掉线重连后，接收方报告实际已核验的区段，本地只信“明确确认”；
// - 接手方可以核验可交付部分，但不能重新取已滚出缓存的原始点；
// - 故障包（handoff package）让工程师查清诊断还缺什么。

import { eventKey, visibleFields } from './contract.mjs';

function segmentsFor(span, size) {
  const [lo, hi] = span;
  const out = [];
  for (let start = lo; start < hi; start += size) {
    out.push([start, Math.min(start + size, hi)]);
  }
  return out;
}

export class TransferManager {
  constructor(ring, freezeManager, contract) {
    this.ring = ring;
    this.freeze = freezeManager;
    this.contract = contract;
    /** @type {Map<string, object>} packId -> pack */
    this.packs = new Map();
    this.online = true;
    /** 接收方视角的已核验段（模拟对端状态，用于断线报告与接手） */
    this.receiverVerified = new Map();
  }

  /**
   * 下发批准。
   * @param {object} p
   * @param {string} p.packId
   * @param {string} p.eventId
   * @param {number} p.boot
   * @param {[number,number]} p.span 申请范围（左闭右开）
   * @param {'partner'|'onsite'} p.role
   * @param {string[]} [p.fields] 申请字段；默认取该角色全部可见字段
   */
  issue(p) {
    const { packId, eventId, boot, role, span } = p;
    if (this.packs.has(packId)) throw new Error(`pack ${packId} 已存在`);
    const event = this.freeze.events.get(eventKey(eventId, boot));
    if (!event) throw new Error(`批准失败：事件 ${eventKey(eventId, boot)} 不存在`);
    const allowed = visibleFields(this.contract, role);
    if (!allowed.length) throw new Error(`未知角色 ${role}，没有任何可见字段`);
    const fields = p.fields ?? allowed;
    const illegal = fields.filter((f) => !allowed.includes(f));
    if (illegal.length) {
      throw new Error(`批准失败：字段 ${illegal.join(',')} 不在 ${role} 可见范围内`);
    }
    const [lo, hi] = span;
    if (lo < event.requestedSpan[0] || hi > event.requestedSpan[1]) {
      throw new Error('批准范围不能超出事件冻结请求范围');
    }

    // 每段标注数据可得性：retained 才能真正交付，其余进入缺失清单。
    const segments = segmentsFor([lo, hi], this.contract.limits.segmentSize).map(([sLo, sHi]) => {
      const seqs = [];
      const missing = [];
      for (let s = sLo; s < sHi; s += 1) {
        if (this.ring.has(boot, s)) seqs.push(s);
        else missing.push({ boot, seq: s, availability: this.ring.availability(boot, s) });
      }
      return {
        span: [sLo, sHi],
        status: missing.length && !seqs.length ? 'missing' : seqs.length && missing.length
          ? 'partial' : 'ready',
        seqs,
        missing,
        acked: false,
      };
    });

    const pack = {
      packId,
      device: this.contract.device,
      eventId,
      boot,
      eventKey: eventKey(eventId, boot),
      role,
      fields: [...fields],
      span: [lo, hi],
      segments,
      status: 'issued',
      issuedAt: this.#clock(),
      revoked: false,
      revokeReason: null,
      // 承诺保留：每段 retained 的槽位加 promised pin，直到对端确认。
      promisedPins: [],
    };
    for (const seg of pack.segments) {
      for (const seq of seg.seqs) {
        if (this.ring.pin(boot, seq, packId, 'promised')) {
          pack.promisedPins.push(seq);
        }
      }
    }
    this.packs.set(packId, pack);
    this.receiverVerified.set(packId, []);
    return this.publicPack(packId);
  }

  /**
   * 接收方确认某段。ack 必须逐项核对：设备、事件、代际、字段与段边界。
   * 旧批准只适用于原事件和字段——任何不匹配都会被拒绝（stale）。
   */
  ack(packId, boot, span, context = {}) {
    const pack = this.packs.get(packId);
    if (!pack) return { accepted: false, reason: `未知 pack ${packId}` };
    if (pack.revoked) {
      return { accepted: false, stale: true, reason: pack.revokeReason };
    }
    if (pack.device !== this.contract.device) {
      return { accepted: false, stale: true, reason: '设备序号不匹配，旧批准已失效' };
    }
    if (boot !== pack.boot || context.eventId && context.eventId !== pack.eventId) {
      return { accepted: false, stale: true, reason: '事件或 boot 代际不匹配，旧批准只适用于原事件' };
    }
    if (context.fields && JSON.stringify([...context.fields].sort())
        !== JSON.stringify([...pack.fields].sort())) {
      return { accepted: false, stale: true, reason: '字段集与原批准不一致，旧 ack 不适用' };
    }
    const seg = pack.segments.find((s) => s.span[0] === span[0] && s.span[1] === span[1]);
    if (!seg) {
      return {
        accepted: false,
        reason: `段 [${span[0]},${span[1]}) 不属于 pack ${packId} 的实际采样边界`,
      };
    }
    if (seg.status === 'missing') {
      return { accepted: false, reason: '该段没有任何 retained 原始点，无法核验' };
    }
    seg.acked = true;
    seg.ackedAt = this.#clock();
    const verified = this.receiverVerified.get(packId);
    if (!verified.some((s) => s[0] === span[0] && s[1] === span[1])) verified.push([...span]);
    this.#completeIfDone(packId);
    return { accepted: true, packId, span: [...span] };
  }

  /** pack 的全部可交付段都被明确确认后，履行承诺并解除 promised pin。 */
  #completeIfDone(packId) {
    const pack = this.packs.get(packId);
    if (!pack || pack.revoked || pack.status !== 'issued') return;
    if (!pack.segments.every((s) => s.acked || s.status === 'missing')) return;
    pack.status = pack.segments.some((s) => s.status === 'missing' || s.status === 'partial')
      ? 'completed-with-gaps' : 'completed';
    // 槽位是否真正可回收仍取决于是否还有未取证事件的 freeze pin。
    this.ring.unpin(packId);
  }

  setOnline(online) {
    this.online = online;
  }

  /** 掉线重连：接收方报告它实际核验过的段；本地按报告对账，不轻信上传进度。 */
  reconnect(receiverReport = []) {
    const reconciled = [];
    for (const report of receiverReport) {
      const pack = this.packs.get(report.packId);
      if (!pack) continue;
      const seg = pack.segments.find((s) =>
        s.span[0] === report.span[0] && s.span[1] === report.span[1]);
      if (!seg) continue;
      if (!seg.acked) {
        seg.acked = true;
        seg.ackedAt = this.#clock();
        reconciled.push({ packId: report.packId, span: [...report.span], recovered: true });
      } else {
        reconciled.push({ packId: report.packId, span: [...report.span], recovered: false });
      }
      const verified = this.receiverVerified.get(report.packId);
      if (verified && !verified.some((s) => s[0] === report.span[0] && s[1] === report.span[1])) {
        verified.push([...report.span]);
      }
    }
    for (const report of receiverReport) this.#completeIfDone(report.packId);
    this.online = true;
    // 对账后汇总仍缺的段，供工程师在故障包中查看。
    return {
      online: true,
      reconciled,
      pending: this.#pendingSegments(),
    };
  }

  /**
   * 接手方接管：可继续核验可交付部分；已滚出缓存的原始点不能重新取。
   * 旧批准对新接收方仍然有效，但仅限原事件与原字段。
   */
  handoff(newReceiverId, overrides = {}) {
    const deliverable = [];
    const blocked = [];
    for (const pack of this.packs.values()) {
      for (const seg of pack.segments) {
        if (seg.acked) continue;
        const canRefetch = seg.seqs.every((s) => this.ring.availability(pack.boot, s) === 'retained');
        const record = {
          receiver: newReceiverId,
          packId: pack.packId,
          span: [...seg.span],
          eventKey: pack.eventKey,
          fields: [...pack.fields],
        };
        if (canRefetch && seg.status !== 'missing') deliverable.push(record);
        else blocked.push({ ...record, reason: '原始点已滚出缓存，不能重新取' });
      }
    }
    return {
      receiver: newReceiverId,
      oldApprovalScope: [...this.packs.values()].map((p) => ({
        packId: p.packId,
        eventKey: p.eventKey,
        fields: [...p.fields],
        revoked: p.revoked,
      })),
      fieldScopeChanged: Boolean(overrides.fields),
      deliverable,
      blocked,
    };
  }

  /** 作废一个批准（例如字段或事件范围变化），并解除其承诺 pin。 */
  revoke(packId, reason) {
    const pack = this.packs.get(packId);
    if (!pack) return false;
    pack.revoked = true;
    pack.revokeReason = reason;
    pack.status = 'revoked';
    this.ring.unpin(packId);
    return true;
  }

  /** 重新取一个已确认需要的 seq；已滚出则明确拒绝。 */
  refetch(packId, seq) {
    const pack = this.packs.get(packId);
    if (!pack) throw new Error(`未知 pack ${packId}`);
    const availability = this.ring.availability(pack.boot, seq);
    if (availability !== 'retained') {
      return { ok: false, seq, availability, reason: '原始点已滚出缓存，不能重新取' };
    }
    const sample = this.ring.get(pack.boot, seq);
    const projection = Object.fromEntries(
      pack.fields.map((f) => [f, sample[f]]),
    );
    return { ok: true, seq, data: { boot: pack.boot, seq, ...projection } };
  }

  /** 组装一份工程师可接手的故障包：诊断、缺什么、哪些段已核验。 */
  buildFaultPackage(eventId, boot) {
    const key = eventKey(eventId, boot);
    const event = this.freeze.events.get(key);
    if (!event) throw new Error(`未知事件 ${key}`);
    const minimal = this.freeze.minimalDiagnosable(eventId, boot);
    const diagnosis = this.freeze.diagnose(eventId, boot);
    const packs = [...this.packs.values()].filter((p) => p.eventKey === key);
    return {
      device: this.contract.device,
      event: { id: eventId, boot, anchor: event.anchor, status: event.status },
      requestedSpan: [...event.requestedSpan],
      coveredSpan: event.coveredSpan ? [...event.coveredSpan] : null,
      minimalDiagnosable: minimal,
      diagnosis,
      evidenceTiers: this.#evidenceTiers(event),
      sharing: event.sharedWith.map((s) => ({ ...s })),
      packs: packs.map((pack) => ({
        packId: pack.packId,
        role: pack.role,
        fields: [...pack.fields],
        span: [...pack.span],
        status: pack.status,
        revoked: pack.revoked,
        segments: pack.segments.map((seg) => ({
          span: [...seg.span],
          status: seg.status,
          acked: seg.acked,
          missing: seg.missing.map((m) => ({ ...m })),
        })),
      })),
      whatIsMissing: this.#missingSummary(event, packs),
      receiverVerified: Object.fromEntries(
        [...this.receiverVerified.entries()].map(([id, spans]) => [id, spans.map((s) => [...s])]),
      ),
    };
  }

  /**
   * 缓存回收判定：不能只凭上传进度。
   * 槽位可回收当且仅当：没有任何未取证事件引用它，且所有需要它的证据都已被接收端确认
   * （或该槽位从未进入任何批准）。
   */
  reclaimableSlots() {
    const out = [];
    for (const slotInfo of this.ring.reclaimableSlots()) {
      out.push(slotInfo);
    }
    // 还有 pin 的槽位要给出“为什么不能收”的解释。
    const held = [];
    for (const [key, holders] of this.ring.pins) {
      const [boot, seqText] = key.split(':');
      const seq = Number(seqText);
      held.push({
        key,
        boot: Number(boot),
        seq,
        holders: [...holders.entries()].map(([id, kind]) => {
          let reason;
          if (kind === 'promised') {
            const pack = this.packs.get(id);
            const seg = pack?.segments.find((s) => s.seqs.includes(seq));
            reason = seg?.acked
              ? '所在段已核验，等待同 pack 其余段确认'
              : '已承诺交付，等待接收端明确确认';
          } else {
            reason = '仍有未取证事件引用';
          }
          return { id, kind, reason };
        }),
      });
    }
    return { reclaimable: out, held };
  }

  /** 真正回收：仅释放“无 pin”槽位；返回回收明细。 */
  runReclaim() {
    const reclaimed = [];
    for (const slotInfo of this.ring.reclaimableSlots()) {
      const record = this.ring.forceEvict(slotInfo.key, 'reclaimed');
      if (record) reclaimed.push(record);
    }
    return { reclaimed, remaining: this.ring.snapshot() };
  }

  /** 段载荷投影（模拟实际传输的字节，local-only 字段被剔除）。 */
  segmentPayload(packId, span) {
    const pack = this.packs.get(packId);
    if (!pack) throw new Error(`未知 pack ${packId}`);
    const seg = pack.segments.find((s) => s.span[0] === span[0] && s.span[1] === span[1]);
    if (!seg) throw new Error(`段 [${span[0]},${span[1]}) 不属于 pack ${packId}`);
    return seg.seqs.map((seq) => {
      const sample = this.ring.get(pack.boot, seq);
      const projection = Object.fromEntries(pack.fields.map((f) => [f, sample[f]]));
      return { boot: pack.boot, seq, ...projection };
    });
  }

  publicPack(packId) {
    const pack = this.packs.get(packId);
    if (!pack) return null;
    return {
      packId: pack.packId,
      device: pack.device,
      eventKey: pack.eventKey,
      role: pack.role,
      fields: [...pack.fields],
      span: [...pack.span],
      status: pack.status,
      revoked: pack.revoked,
      segments: pack.segments.map((seg) => ({
        span: [...seg.span],
        status: seg.status,
        acked: seg.acked,
        missing: seg.missing.map((m) => ({ ...m })),
      })),
    };
  }

  #evidenceTiers(event) {
    const partnerFields = visibleFields(this.contract, 'partner');
    const onsiteOnly = this.contract.visibility.onsite.filter((f) => !partnerFields.includes(f));
    return {
      partnerVerifiable: partnerFields.map((field) => ({
        field,
        verifiableBy: 'partner',
        usedInLocating: this.contract.limits.prefixChannels.includes(field)
          || this.contract.limits.onsiteLocating.includes(field),
      })),
      onsiteOnly: onsiteOnly.map((field) => ({
        field,
        verifiableBy: 'onsite',
        usedInLocating: this.contract.limits.onsiteLocating.includes(field),
        onsiteFinding: event.onsiteFindings.find((f) => f.field === field) ?? null,
      })),
    };
  }

  #missingSummary(event, packs) {
    const ackedSeqs = new Set();
    const promisedSeqs = new Set();
    for (const pack of packs) {
      for (const seg of pack.segments) {
        for (const seq of seg.seqs) {
          promisedSeqs.add(seq);
          if (seg.acked) ackedSeqs.add(seq);
        }
      }
    }
    return {
      gapSeqs: event.gaps.map((g) => ({ ...g })),
      promisedButNotAcked: [...promisedSeqs].filter((s) => !ackedSeqs.has(s)).sort((a, b) => a - b),
      minimalRangeMissing: this.freeze.minimalDiagnosable(event.id, event.boot).missing,
    };
  }

  #pendingSegments() {
    const out = [];
    for (const pack of this.packs.values()) {
      for (const seg of pack.segments) {
        if (!seg.acked && seg.status !== 'missing') {
          out.push({ packId: pack.packId, span: [...seg.span], status: seg.status });
        }
      }
    }
    return out;
  }

  #clock() {
    return `boot${this.ring.boot}:seq${this.ring.highWater.get(this.ring.boot) ?? -1}`;
  }
}
