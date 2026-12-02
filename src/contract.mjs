// 本地模拟合同：加载与校验。
// 合同是现场设备给出的“本地法律”：容量、字段可见性、切片规则、
// 保留承诺与脚本化日志都从合同读取，核心代码不硬编码任何设备字段。

const REQUIRED_KEYS = [
  'capacity', 'device', 'boot', 'events', 'samples',
  'visibility', 'arrivals', 'log',
];

const isInt = (v) => Number.isInteger(v);
const isSpan = (v) => Array.isArray(v) && v.length === 2 &&
  isInt(v[0]) && isInt(v[1]) && v[0] <= v[1];

/**
 * 加载并校验一份本地模拟合同。
 * @param {string} source 合同文本（JSON）
 * @param {string} [sourceName] 文件名，用于错误定位
 * @returns {object} 规范化后的合同（原地补充默认限制，不改变原始字段）
 */
export function loadContract(source, sourceName = 'contract.json') {
  let contract;
  try {
    contract = JSON.parse(source);
  } catch (error) {
    throw new Error(`${sourceName}：合同不是合法 JSON（${error.message}）`, { cause: error });
  }
  if (contract === null || typeof contract !== 'object' || Array.isArray(contract)) {
    throw new Error(`${sourceName}：合同顶层必须是对象`);
  }
  for (const key of REQUIRED_KEYS) {
    if (!(key in contract)) throw new Error(`${sourceName}：缺少必需字段 ${key}`);
  }
  if (!isInt(contract.capacity) || contract.capacity <= 0) {
    throw new Error(`${sourceName}：capacity 必须是正整数（容量以样本数计）`);
  }
  if (typeof contract.device !== 'string' || !contract.device) {
    throw new Error(`${sourceName}：device 必须是非空设备序号`);
  }
  if (!isInt(contract.boot)) throw new Error(`${sourceName}：boot 必须是整数`);
  if (!Array.isArray(contract.events) || !contract.events.length) {
    throw new Error(`${sourceName}：events 必须是非空数组`);
  }
  if (!Array.isArray(contract.samples)) {
    throw new Error(`${sourceName}：samples 必须是数组`);
  }
  if (!contract.visibility || !Array.isArray(contract.visibility.partner)
      || !Array.isArray(contract.visibility.onsite)) {
    throw new Error(`${sourceName}：visibility 需要 partner 与 onsite 两个字段数组`);
  }

  // 样本主数据：(boot, seq) 唯一，seq 在同一 boot 内单调。
  // 样本可省略 boot，省略时归属合同顶层 boot（当前运行代际）。
  const sampleIndex = new Map();
  const lastSeqByBoot = new Map();
  for (const raw of contract.samples) {
    if (!raw || !isInt(raw.seq)) {
      throw new Error(`${sourceName}：每个样本需要整数 seq（boot 可省略，默认取合同 boot）`);
    }
    const sample = { boot: isInt(raw.boot) ? raw.boot : contract.boot, ...raw };
    if (!isInt(sample.boot)) throw new Error(`${sourceName}：样本 boot 必须是整数`);
    const k = slotKey(sample.boot, sample.seq);
    if (sampleIndex.has(k)) throw new Error(`${sourceName}：样本 ${k} 重复`);
    const last = lastSeqByBoot.get(sample.boot);
    if (last !== undefined && sample.seq <= last) {
      throw new Error(`${sourceName}：boot ${sample.boot} 内样本 seq 必须单调递增`);
    }
    lastSeqByBoot.set(sample.boot, sample.seq);
    sampleIndex.set(k, sample);
  }

  // 可见性：partner 字段必须是 onsite 字段的子集（远端能看的，现场都能看）。
  const sampleFields = new Set(
    contract.samples.flatMap((s) => Object.keys(s).filter((f) => f !== 'boot' && f !== 'seq')),
  );
  for (const f of contract.visibility.partner) {
    if (!sampleFields.has(f)) throw new Error(`${sourceName}：partner 字段 ${f} 不在样本数据中`);
  }
  for (const f of contract.visibility.onsite) {
    if (!sampleFields.has(f)) throw new Error(`${sourceName}：onsite 字段 ${f} 不在样本数据中`);
  }
  if (!contract.visibility.partner.every((f) => contract.visibility.onsite.includes(f))) {
    throw new Error(`${sourceName}：partner 可见字段必须是 onsite 可见字段的子集`);
  }

  const limits = contract.limits ?? {};
  if (limits.captureSpan !== undefined && limits.captureSpan !== 'half-open') {
    throw new Error(`${sourceName}：limits.captureSpan 仅支持 half-open（左闭右开）`);
  }
  const prefixChannels = limits.prefixChannels ?? contract.visibility.partner;
  if (!Array.isArray(prefixChannels) ||
      !prefixChannels.every((f) => contract.visibility.partner.includes(f))) {
    throw new Error(`${sourceName}：prefixChannels 必须全部属于 partner 可见字段`);
  }
  const evidenceNeedsPre = limits.evidenceNeedsPre ?? 0;
  if (!isInt(evidenceNeedsPre) || evidenceNeedsPre < 0) {
    throw new Error(`${sourceName}：evidenceNeedsPre 必须是非负整数`);
  }
  const segmentSize = limits.segmentSize ?? 2;
  if (!isInt(segmentSize) || segmentSize <= 0) {
    throw new Error(`${sourceName}：limits.segmentSize 必须是正整数`);
  }
  const signCapacity = limits.signCapacity ?? contract.capacity;
  if (!isInt(signCapacity) || signCapacity < 0) {
    throw new Error(`${sourceName}：limits.signCapacity 必须是非负整数`);
  }
  // 参与定位切片、但只能现场核验的字段（默认无）。
  const onsiteLocating = limits.onsiteLocating ?? [];
  if (!Array.isArray(onsiteLocating) ||
      !onsiteLocating.every((f) => contract.visibility.onsite.includes(f)
        && !contract.visibility.partner.includes(f))) {
    throw new Error(`${sourceName}：onsiteLocating 字段必须仅存在于 onsite 可见性中`);
  }

  // 事件校验：同名事件靠 boot 区分代际；span 左闭右开。
  // 事件可省略 boot，省略时与样本一样归属合同顶层 boot。
  const eventIds = new Set();
  const normalizedEvents = [];
  for (const raw of contract.events) {
    const event = { ...raw, boot: isInt(raw.boot) ? raw.boot : contract.boot };
    if (typeof event.id !== 'string' || !isInt(event.boot) || !isInt(event.seq)) {
      throw new Error(`${sourceName}：事件需要字符串 id、整数 boot 与锚点 seq`);
    }
    if (!isSpan(event.span)) throw new Error(`${sourceName}：事件 ${event.id} 的 span 必须是 [lo,hi)`);
    const ek = eventKey(event.id, event.boot);
    if (eventIds.has(ek)) throw new Error(`${sourceName}：事件 ${ek} 重复`);
    eventIds.add(ek);
    normalizedEvents.push(event);
  }

  // 到达流与日志的条目形状检查（具体时序由模拟器解释）。
  for (const entry of contract.arrivals) {
    if (!Array.isArray(entry) || !isInt(entry[2])) {
      throw new Error(`${sourceName}：arrivals 条目形状应为 [type, id, boot/seq, ...]`);
    }
    if (entry[0] === 'sample' && !isInt(entry[1])) {
      throw new Error(`${sourceName}：sample 到达条目需要 seq`);
    }
    if (entry[0] === 'freeze' && typeof entry[1] !== 'string') {
      throw new Error(`${sourceName}：freeze 到达条目需要事件 id`);
    }
  }
  if (!Array.isArray(contract.log)) throw new Error(`${sourceName}：log 必须是数组`);

  const normalized = {
    ...contract,
    events: normalizedEvents,
    samples: [...sampleIndex.values()],
    limits: {
      captureSpan: limits.captureSpan ?? 'half-open',
      prefixChannels,
      evidenceNeedsPre: evidenceNeedsPre,
      segmentSize,
      signCapacity,
      onsiteLocating,
    },
    sampleIndex,
  };
  return normalized;
}

export function slotKey(boot, seq) {
  return `${boot}:${seq}`;
}

export function eventKey(id, boot) {
  return `${id}@boot${boot}`;
}

/** 角色可见字段；未知角色没有任何字段。 */
export function visibleFields(contract, role) {
  if (role === 'partner') return [...contract.visibility.partner];
  if (role === 'onsite') return [...contract.visibility.onsite];
  return [];
}

export function isOnsiteOnly(contract, field) {
  return contract.visibility.onsite.includes(field)
    && !contract.visibility.partner.includes(field);
}
