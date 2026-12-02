# 跨厂故障证据包的边缘取片与增量批准

海外工厂的包装设备只把**合成设备状态**通过本地转发交给远程工程师，故障前的供料
变化留在现场的小环缓存里。本项目用 Node.js（零第三方依赖）实现：

- 模拟状态/计数/脉冲数据的**接入**与环缓存管理；
- 一次故障的**边缘取片（冻结）**，核对设备序号、实际采样边界与已覆盖缺口；
- 多事件争用缓存时的**保留取舍**；
- 掉线可续传、接手方可核验的**增量批准（pack/ack）**；
- 工程师可接手的**故障包**与现场的**缓存回收视图**。

## 领域语义（来自本地模拟合同）

source 样本按 `boot`（运行代际）+ `seq`（序号）给出。`ack` 是接收方对特定 pack
的明确片段确认。容量以样本数计。`local` 字段只可驻留本地，计数与供料可合成分片。
`arrivals` 用 seq 引用 samples；一次冻结引用期内已到样本和该区间之后真正收到的样本。
范围一律**左闭右开**。`retentionPromise` 已确认的部分需要持续保留到对端确认；
未承诺的趋势片可显式降级为缺口。现场能否通过原样本作出判断由现场单独核实。

资料目录 `inputs/` 包含 `captures.json`。资料入口只检查文件和 JSON 外层格式。

## 架构

```
src/
  contract.mjs       本地合同加载与校验（容量、可见性、切片规则、字段持有条件）
  ring-buffer.mjs    代际感知小环缓存：pin/驱逐/重启，已滚出点不可重新取
  freeze-manager.mjs 冻结：边界核对、缺口登记、共享依据、最小可诊断范围、现场诊断
  policy.mjs         保留取舍：承诺与冻结不被自动牺牲，溢出时给缺口+独立迹象
  transfer-manager.mjs  pack 分段下发、ack 核对、掉线续传、接手限制、故障包、回收判定
  edge-node.mjs      门面：载入新设备合同，组装全部组件
  simulator.mjs      按 arrivals + log 合并时间线重放
bin/cli.mjs          命令行入口
examples/            第二台设备（pulse 通道、onsite-only 定位字段）的可载入合同
test/                node:test 测试（34 项）
```

### 关键规则的落点

| 需求 | 实现位置 |
| --- | --- |
| 冻结核对设备序号、实际采样边界、已覆盖缺口 | `freeze-manager.requestFreeze` |
| 相邻故障共享相同原始依据；重启后同名事件不共用前缀 | `freeze-manager.#recomputeSharing`（同 boot + 交叠区段哈希） |
| 远端最小可诊断范围，区分可检依据与仅现场可判 | `freeze-manager.minimalDiagnosable` |
| 环满取舍：保承诺、保最小范围，装不下时声明缺失与独立迹象 | `policy.handleArrival` |
| 旧批准只适用原事件/字段；ack 逐项核对 | `transfer-manager.ack` |
| 掉线重连按接收方实际核验报告对账 | `transfer-manager.reconnect` |
| 接手方可核验可交付部分，不能重取滚出点 | `transfer-manager.handoff/refetch` |
| 回收取决于未取证事件与接收端确认，而非上传进度 | `transfer-manager.reclaimableSlots/runReclaim` |
| 工程师查清“诊断还缺什么” | `transfer-manager.buildFaultPackage` |

### 证据分级

- `partnerVerifiable`：远端可见字段（如 `feed`、`count`、`pulse`），可进入下发 pack；
- `onsiteOnly`：仅现场可判字段（如 `local`、`vibration`），永不进入 partner pack。
  它可以参与定位切片范围，但故障包里只带现场核验结论，远端据此区分两类依据；
- `synthetic-sign`：原始样本装不进环时，用 partner 通道合成的独立迹象，
  占用独立预算，不能替代原始点。

## 本地运行

使用 Node.js 22：

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

命令行：

```sh
node bin/cli.mjs validate inputs/captures.json      # 校验合同
node bin/cli.mjs run inputs/captures.json           # 重放并输出边缘状态
node bin/cli.mjs snapshot inputs/captures.json      # 含每步时间线
node bin/cli.mjs reclaim inputs/captures.json       # 缓存回收视图
node bin/cli.mjs package inputs/captures.json e2 4  # e2@boot4 的可接手故障包
```

第二台设备（新设备合同载入示例，带 pulse 与现场振动字段）：

```sh
node bin/cli.mjs validate examples/capper-line-b.json
node bin/cli.mjs run examples/capper-line-b.json
```

## 合同格式（可载入新设备）

合同是纯 JSON 对象，核心字段：

- `device` / `boot` / `capacity`：设备序号、当前运行代际、环容量（样本数）；
- `samples`：样本主数据，可省略 `boot`（默认取顶层 boot）；
- `events`：故障锚点 `{id, seq, span:[lo,hi)}`，同名事件靠 `boot` 区分；
- `visibility.partner` / `visibility.onsite`：字段持有条件，partner 必须是 onsite 子集；
- `arrivals`：数据面时间线，`["sample",boot,seq]` 与 `["freeze",id,boot]`；
- `log`：控制面，支持 `issue/ack/disconnect/reconnect/reclaim/reboot/onsite`，
  以及 `["barrier","before-seq",n, ...action]` 精确定位动作先后；
- `limits`：`prefixChannels`（前缀通道）、`evidenceNeedsPre`（最小范围前置样本数）、
  `segmentSize`（分段大小）、`signCapacity`（独立迹象预算）、
  `onsiteLocating`（参与定位但仅现场可判的字段）。

## 夹具场景（inputs/captures.json）的可验证结论

- 容量 6 的环在两个冻结事件占满后，seq8 无法装入：e2 实际截断为 `[4,8)`，
  seq8 登记为 `rejected-overflow` 并合成独立迹象（与合同 `control.truncated` 一致）；
- P1 批准的 `[2,6)` 被切成 `[2,4)`、`[4,6)` 两段，掉线后接收方报告第二段已核验，
  重连对账后承诺履行、promised pin 解除；
- 在 e1/e2 仍未取证前，所有槽位仍被 freeze pin 持有，`reclaim` 不会回收；
- 重启进入 boot5 后，旧代原始点全部作废，同名事件 `e1@boot5` 与 `e1@boot4`
  不共享任何前缀。
