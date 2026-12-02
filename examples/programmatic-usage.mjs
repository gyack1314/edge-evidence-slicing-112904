// 编程式用法演示：载入设备合同 → 接入 → 冻结 → 下发/确认 → 掉线续传 → 故障包/回收视图。
// 运行：node examples/programmatic-usage.mjs

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { EdgeNode } from '../src/edge-node.mjs';
import { loadContract } from '../src/contract.mjs';

const path = fileURLToPath(new URL('./capper-line-b.json', import.meta.url));
const contract = loadContract(await readFile(path, 'utf8'), 'capper-line-b.json');

// 1) 一台新设备即一个 EdgeNode，合同决定容量、字段持有条件与切片规则。
const node = new EdgeNode(contract);

// 2) 接入模拟样本（状态/计数/脉冲；vibration 仅现场可见）。
for (const seq of [1, 2, 3, 4, 5]) {
  node.ingest(contract.sampleIndex.get(`11:${seq}`));
}

// 3) 现场冻结 jam-a：核对设备序号、采样边界与缺口。
const freeze = node.freezeEvent({ id: 'jam-a', boot: 11, seq: 5, span: [2, 9] });
console.log('冻结覆盖:', freeze.event.coveredSpan, '缺口:', freeze.event.gaps);

// 4) 仅现场可判字段的核验结论（远端只看得到结论，看不到原始值）。
node.onsiteVerify('jam-a', 11, {
  at: 'seq5', field: 'vibration', check: '振动越限', result: '78>70 越限',
});

// 5) 远程下发：partner 角色拿不到 vibration。
const pack = node.issuePack({
  packId: 'Q1', role: 'partner', eventId: 'jam-a', boot: 11, span: [2, 9],
});
console.log('分段:', pack.segments.map((s) => `${s.span.join('-')}:${s.status}`));

// 6) 掉线后续传：接收方报告实际已核验的段。
node.ack('Q1', 11, [2, 4]);
node.disconnect();
const reconciled = node.reconnect([{ packId: 'Q1', span: [4, 6] }]);
console.log('重连对账:', reconciled.reconciled);

// 7) 工程师故障包与现场回收视图。
console.log('诊断:', node.faultPackage('jam-a', 11).diagnosis.conclusion);
console.log('回收视图:', {
  reclaimable: node.reclaimView().reclaimable.length,
  held: node.reclaimView().held.length,
});
