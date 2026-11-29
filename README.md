# 跨厂故障证据包的边缘取片与增量批准

source 样本按 boot、序号给出。ack 表示接收方对特定 pack 的明确片段确认。容量以样本数计。local 字段只可驻留本地，计数与供料可合成分片。 arrivals 用 seq 引用 samples；一次冻结引用期内已到样本和该区间之后真正收到的样本。范围左闭右开。 retentionPromise 已确认的部分需要持续保留到对端确认；未承诺的趋势片可降级为缺口。现场能否通过原样本作出判断由现场单独核实。

资料目录 inputs 包含 captures.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
