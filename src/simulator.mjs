// 合同模拟器：把 arrivals（数据面）与 log（控制面）合并成一条时间线重放。
//
// 时间线语义（合同给出，模拟器只解释）：
// - arrivals 的 freeze 与 log 的 freeze 是同一动作的两份记录，作为对齐锚点；
// - 控制条目按 log 顺序落在“相邻两个 freeze 锚点之间”，在该区间内的样本
//   处理前依次应用；因此 issue/onsite 不会早于它所跟随的冻结；
// - ["barrier","before-seq",n, ...action] 显式绑定到 seq n 的样本之前，
//   用于精确安排批准/确认与缓存占满时刻的先后；
// - reboot 在所有数据面动作之后执行（换代使旧样本整体作废）。

import { EdgeNode } from './edge-node.mjs';

export class Simulator {
  constructor(contract) {
    this.contract = contract;
    this.node = new EdgeNode(contract);
    this.trace = [];
  }

  run() {
    const log = this.contract.log;
    // 1) 切分控制流：以 freeze 条目为界，得到锚点区间。
    // segments[i] 对应第 i 个 freeze 锚点之后、第 i+1 个锚点之前的控制项；
    // preControls 是首个 freeze 之前的控制项（通常为空）。
    const preControls = [];
    const segments = [];
    let current = null;
    const barriersBefore = new Map();
    const reboots = [];
    for (const entry of log) {
      if (entry[0] === 'freeze') {
        current = { anchor: { id: entry[1], boot: entry[2] }, controls: [] };
        segments.push(current);
      } else if (entry[0] === 'barrier' && entry[1] === 'before-seq') {
        if (!barriersBefore.has(entry[2])) barriersBefore.set(entry[2], []);
        barriersBefore.get(entry[2]).push(entry.slice(3));
      } else if (entry[0] === 'reboot') {
        reboots.push(entry);
      } else if (current === null) {
        preControls.push(entry);
      } else {
        current.controls.push(entry);
      }
    }
    let segIdx = -1; // -1 表示尚未遇到任何 freeze 锚点
    let appliedInSegment = 0;

    const applyDueControls = () => {
      if (segIdx === -1) {
        while (preControls.length) this.#applyControl(preControls.shift());
        return;
      }
      const seg = segments[segIdx];
      while (seg && appliedInSegment < seg.controls.length) {
        this.#applyControl(seg.controls[appliedInSegment]);
        appliedInSegment += 1;
      }
    };

    for (const entry of this.contract.arrivals) {
      if (entry[0] === 'sample') {
        const [, boot, seq] = entry;
        for (const barrier of barriersBefore.get(seq) ?? []) this.#applyControl(barrier);
        // 应用当前锚点区间内、尚未执行的控制动作（issue/ack/onsite…）。
        applyDueControls();
        const sample = this.contract.sampleIndex.get(`${boot}:${seq}`);
        if (!sample) throw new Error(`到达流引用了不存在的样本 boot ${boot} seq ${seq}`);
        const decision = this.node.ingest(sample);
        this.trace.push({ at: `sample:${boot}:${seq}`, action: 'ingest', decision });
      } else if (entry[0] === 'freeze') {
        const [, id, boot] = entry;
        // 进入新锚点前，先排空上一个区间里尚未应用的控制项。
        applyDueControls();
        const expected = segments[segIdx + 1]?.anchor;
        if (!expected || expected.id !== id || expected.boot !== boot) {
          throw new Error(`freeze ${id}@boot${boot} 与 log 锚点顺序不一致`);
        }
        // 进入下一个锚点区间。
        segIdx += 1;
        appliedInSegment = 0;
        const spec = this.contract.events.find((e) => e.id === id && e.boot === boot);
        if (!spec) throw new Error(`freeze 引用了未知事件 ${id}@boot${boot}`);
        const result = this.node.freezeEvent({
          id, boot, seq: spec.seq, span: spec.span,
        });
        this.trace.push({ at: `freeze:${id}@boot${boot}`, action: 'freeze', result });
      }
    }
    applyDueControls();
    for (const reboot of reboots) this.#applyControl(reboot);
    return this.trace;
  }

  #applyControl(entry) {
    const [verb, ...rest] = entry;
    switch (verb) {
      case 'issue': {
        const [packId, role, eventId, boot] = rest;
        const spec = this.contract.events.find((e) => e.id === eventId && e.boot === boot);
        const result = this.node.issuePack({
          packId, role, eventId, boot,
          span: spec.span,
        });
        this.trace.push({ at: `log:issue:${packId}`, action: 'issue', result });
        break;
      }
      case 'ack': {
        const [packId, boot, span] = rest;
        const result = this.node.ack(packId, boot, span);
        this.trace.push({ at: `log:ack:${packId}`, action: 'ack', result });
        break;
      }
      case 'disconnect':
        this.node.disconnect();
        this.trace.push({ at: 'log:disconnect', action: 'disconnect', online: false });
        break;
      case 'reconnect': {
        // 接收方报告“实际已核验”的段：优先取合同显式 receiverReport，
        // 否则从已成功的 ack 推导。
        const report = this.contract.receiverReport
          ?? this.#deriveReceiverReport();
        const result = this.node.reconnect(report);
        this.trace.push({ at: 'log:reconnect', action: 'reconnect', result });
        break;
      }
      case 'reclaim': {
        const before = this.node.reclaimView();
        const result = this.node.runReclaim();
        this.trace.push({ at: 'log:reclaim', action: 'reclaim', before, result });
        break;
      }
      case 'reboot': {
        const [newBoot] = rest;
        const result = this.node.reboot(newBoot);
        this.trace.push({ at: `log:reboot:${newBoot}`, action: 'reboot', result });
        break;
      }
      case 'onsite': {
        const [eventId, boot, finding] = rest;
        const result = this.node.onsiteVerify(eventId, boot, finding);
        this.trace.push({ at: `log:onsite:${eventId}`, action: 'onsite', result });
        break;
      }
      default:
        throw new Error(`未知 log 动作：${verb}`);
    }
  }

  #deriveReceiverReport() {
    const report = [];
    for (const entry of this.contract.log) {
      if (entry[0] !== 'ack') continue;
      const [packId, , span] = entry;
      const pack = this.node.transfer.packs.get(packId);
      const seg = pack?.segments.find((s) =>
        s.span[0] === span[0] && s.span[1] === span[1]);
      if (seg && seg.acked) report.push({ packId, span: [...span] });
    }
    return report;
  }
}

export function simulate(contract) {
  const sim = new Simulator(contract);
  sim.run();
  return sim;
}
