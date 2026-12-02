#!/usr/bin/env node
// 命令行入口：
//   validate <contract>                   校验本地模拟合同
//   run <contract>                        重放合同时间线，输出完整边缘状态
//   snapshot <contract>                   重放时间线（每步动作）+ 最终状态
//   reclaim <contract>                    缓存回收视图（可回收 / 被持有及原因）
//   package <contract> <eventId> <boot>   工程师可接手的故障包

import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { loadContract } from '../src/contract.mjs';
import { Simulator } from '../src/simulator.mjs';

async function readContract(path) {
  const text = await readFile(path, 'utf8');
  return loadContract(text, basename(path));
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    process.stdout.write([
      '用法：',
      '  node bin/cli.mjs validate <contract>',
      '  node bin/cli.mjs run <contract>',
      '  node bin/cli.mjs snapshot <contract>',
      '  node bin/cli.mjs reclaim <contract>',
      '  node bin/cli.mjs package <contract> <eventId> <boot>',
      '',
    ].join('\n'));
    return;
  }
  const contractPath = resolve(args[0] ?? '');
  if (!args[0]) throw new Error('缺少合同文件路径');
  const contract = await readContract(contractPath);

  switch (command) {
    case 'validate':
      print({
        ok: true,
        device: contract.device,
        boot: contract.boot,
        capacity: contract.capacity,
        events: contract.events.length,
        samples: contract.samples.length,
        partnerFields: contract.visibility.partner,
        onsiteFields: contract.visibility.onsite,
        limits: contract.limits,
      });
      break;
    case 'run': {
      const sim = new Simulator(contract);
      sim.run();
      print(sim.node.state());
      break;
    }
    case 'snapshot': {
      const sim = new Simulator(contract);
      sim.run();
      print({ trace: sim.trace, state: sim.node.state() });
      break;
    }
    case 'reclaim': {
      const sim = new Simulator(contract);
      sim.run();
      print(sim.node.reclaimView());
      break;
    }
    case 'package': {
      const eventId = args[1];
      const boot = Number(args[2]);
      if (!eventId || !Number.isInteger(boot)) {
        throw new Error('用法：package <contract> <eventId> <boot>');
      }
      const sim = new Simulator(contract);
      sim.run();
      print(sim.node.faultPackage(eventId, boot));
      break;
    }
    default:
      throw new Error(`未知命令 ${command}`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
