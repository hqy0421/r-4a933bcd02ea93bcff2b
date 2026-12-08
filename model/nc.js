// 有意留空声明（No-Connect，下称 NC 声明）的领域规则。
//
// 每条声明只锚定一个实际端点，身份是连接表使用的三段键 page/node/pin
// （见 model/draft.js 的 keyOf），绝不按引脚显示名或图元标签猜测归属。
// 符号换版（editor/edit.js 的 switch-variant）时：
//   1. 动作给出明确对应（mapping：旧引脚 id -> 新引脚 id，且目标存在）就沿用；
//   2. 否则新旧版本中同 id 的稳定引脚沿用（与 variantImpact 的 retained 同义，
//      导线也按同一身份保留）；
//   3. 旧引脚没有对应时，把旧声明原样转入 ncHistory 留作来历；
//      迁移只认上述对应关系，不会因为新脚上恰好同名就把声明送过去。

export const NC_LIMIT = 250;

// 规范字段名；下面的别名仅用于宽容读取外部草稿/测试构造的数据。
export const ACTIVE_NC_FIELDS = ['nc', 'ncMarks', 'ncPins', 'noConnects', 'noConnect', 'blankPins', 'ncDeclarations'];
export const NC_HISTORY_FIELDS = ['ncHistory', 'ncLegacy', 'ncArchive', 'ncHistoryRecords'];
const ALIAS_FIELDS = [...ACTIVE_NC_FIELDS, ...NC_HISTORY_FIELDS].filter(field => field !== 'nc' && field !== 'ncHistory');

const IDENTIFIER = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_PART = /^[A-Za-z0-9_-]{1,64}$/;

export function endpointKey(page, node, pin) {
  return [page, node, pin].join('/');
}

export function parseEndpointKey(key) {
  if (typeof key !== 'string') return null;
  const parts = key.split('/');
  if (parts.length !== 3 || !parts.every(part => KEY_PART.test(part))) return null;
  return { page: parts[0], node: parts[1], pin: parts[2], key };
}

export function isEndpointKey(key) {
  return parseEndpointKey(key) !== null;
}

function stableId(key) {
  // 为只给了端点键的声明生成确定性、标识符合法的编号。
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return 'nc-' + (hash >>> 0).toString(36).padStart(7, '0');
}

export function newNcId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  return 'nc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function optionalNote(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.trim() !== value || value.length > 200) {
    throw new Error('留空声明备注无效');
  }
  return value;
}

function locatorFromObject(entry) {
  if (typeof entry.key === 'string') {
    const parsed = parseEndpointKey(entry.key);
    if (!parsed) throw new Error('留空声明端点标识无效：' + entry.key);
    return parsed;
  }
  const page = entry.page ?? entry.pageId;
  const node = entry.node ?? entry.nodeId;
  const pin = entry.pin ?? entry.pinId;
  if (typeof page === 'string' && typeof node === 'string' && typeof pin === 'string') {
    const key = endpointKey(page, node, pin);
    const parsed = parseEndpointKey(key);
    if (!parsed) throw new Error('留空声明端点标识无效：' + key);
    return parsed;
  }
  if (entry.endpoint && typeof entry.endpoint === 'object') return locatorFromObject(entry.endpoint);
  if (typeof entry.endpoint === 'string') {
    const parsed = parseEndpointKey(entry.endpoint);
    if (!parsed) throw new Error('留空声明端点标识无效：' + entry.endpoint);
    return parsed;
  }
  throw new Error('留空声明缺少 page/node/pin 端点定位');
}

// 把任意宽松形态（字符串键、{key}、{page,node,pin}）归一化为规范声明记录。
export function normalizeNcEntry(entry) {
  if (typeof entry === 'string') {
    const parsed = parseEndpointKey(entry);
    if (!parsed) throw new Error('留空声明端点标识无效：' + entry);
    return { id: stableId(parsed.key), ...parsed };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('留空声明格式无效');
  }
  const locator = locatorFromObject(entry);
  let id = typeof entry.id === 'string' ? entry.id : stableId(locator.key);
  if (!IDENTIFIER.test(id)) throw new Error('留空声明编号无效：' + id);
  const record = { id, ...locator };
  const note = optionalNote(entry.note ?? entry.remark);
  if (note) record.note = note;
  return record;
}

export function normalizeNcList(value, label = '留空声明') {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > NC_LIMIT) throw new Error(label + '列表无效（最多 ' + NC_LIMIT + ' 条）');
  const records = value.map(normalizeNcEntry);
  const keys = new Set();
  const ids = new Set();
  for (const record of records) {
    if (keys.has(record.key)) throw new Error(label + '重复指向同一引脚：' + record.key);
    if (ids.has(record.id)) throw new Error(label + '编号重复：' + record.id);
    keys.add(record.key);
    ids.add(record.id);
  }
  return records;
}

const HISTORY_REASONS = new Set(['variant-change', 'node-removed', 'unmapped']);

export function normalizeNcHistoryEntry(entry) {
  const record = normalizeNcEntry(entry);
  const history = { ...record };
  if (entry.reason !== undefined) {
    if (typeof entry.reason !== 'string' || !HISTORY_REASONS.has(entry.reason)) {
      throw new Error('留空来历记录原因无效：' + entry.reason);
    }
    history.reason = entry.reason;
  } else {
    history.reason = 'variant-change';
  }
  for (const field of ['fromVariant', 'toVariant', 'fromPin', 'toPin', 'originalKey', 'at']) {
    if (entry[field] !== undefined && entry[field] !== null) {
      if (typeof entry[field] !== 'string' || entry[field].length > 120) {
        throw new Error('留空来历记录字段无效：' + field);
      }
      history[field] = entry[field];
    }
  }
  return history;
}

export function normalizeNcHistory(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > NC_LIMIT) throw new Error('留空来历列表无效（最多 ' + NC_LIMIT + ' 条）');
  return value.map(normalizeNcHistoryEntry);
}

function firstArrayField(draft, fields) {
  for (const field of fields) {
    if (Object.hasOwn(draft, field) && Array.isArray(draft[field])) return draft[field];
  }
  return undefined;
}

// 读取当前生效的留空声明；宽容识别可能的字段别名。
export function readActiveNc(draft) {
  if (!draft || typeof draft !== 'object') return [];
  const value = firstArrayField(draft, ACTIVE_NC_FIELDS);
  return normalizeNcList(value ?? [], '留空声明');
}

export function readNcHistory(draft) {
  if (!draft || typeof draft !== 'object') return [];
  const value = firstArrayField(draft, NC_HISTORY_FIELDS);
  return normalizeNcHistory(value ?? []);
}

// indexDraft 调用：只校验结构，不要求声明键仍对应现存端点——
// 换版后无对应的旧声明正是以 ncHistory 形式保留的来历。
export function validateNcDraft(draft) {
  if (draft && typeof draft === 'object') {
    if (Object.hasOwn(draft, 'nc')) normalizeNcList(draft.nc, '留空声明');
    if (Object.hasOwn(draft, 'ncHistory')) normalizeNcHistory(draft.ncHistory);
  }
}

// 把草稿里各种宽松/别名形态统一到规范字段，供编辑动作之后的结果使用。
export function canonicalizeNcDraft(draft) {
  draft.nc = readActiveNc(draft);
  draft.ncHistory = readNcHistory(draft);
  for (const field of ALIAS_FIELDS) {
    if (Object.hasOwn(draft, field)) delete draft[field];
  }
  return draft;
}

// 换版对应表：支持 {旧id: 新id} 或 [{from, to}] / [{old, new}] 两种形态。
export function normalizeMapping(mapping) {
  if (mapping === undefined || mapping === null) return {};
  const result = {};
  const put = (from, to) => {
    if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) {
      throw new Error('换版对应表须由引脚编号组成');
    }
    result[from] = to;
  };
  if (Array.isArray(mapping)) {
    for (const pair of mapping) {
      if (!pair || typeof pair !== 'object') throw new Error('换版对应表格式无效');
      put(pair.from ?? pair.old ?? pair.oldPin ?? pair.before, pair.to ?? pair.new ?? pair.newPin ?? pair.after);
    }
    return result;
  }
  if (typeof mapping === 'object') {
    for (const [from, to] of Object.entries(mapping)) put(from, to);
    return result;
  }
  throw new Error('换版对应表格式无效');
}

// 纯迁移规则。records 为该图元当前生效的 NC 声明；返回 carry（沿用）与 history（来历）。
// 对应关系只有两种来源：动作给出的明确 mapping，或换版对比中同身份的 retained 引脚
// （与 variantImpact 的 retained、导线保留规则一致）。绝不按同名在新引脚里自动认领。
export function migrateNodeNc({ records, page, node, retainedPinIds = [], nextPinIds = [], mapping = {}, now = null }) {
  const retained = new Set(retainedPinIds);
  const nextSet = new Set(nextPinIds);
  const carry = [];
  const history = [];
  for (const record of records) {
    if (record.page !== page || record.node !== node) {
      carry.push(record);
      continue;
    }
    const explicit = Object.hasOwn(mapping, record.pin) ? mapping[record.pin] : undefined;
    if (explicit !== undefined) {
      if (typeof explicit !== 'string' || !nextSet.has(explicit)) {
        throw new Error('留空声明的明确对应引脚在换版后不存在：' + record.pin + ' → ' + explicit);
      }
      carry.push({
        ...record,
        pin: explicit,
        key: endpointKey(page, node, explicit),
        lineage: { via: 'explicit-mapping', fromKey: record.key, fromPin: record.pin, toPin: explicit, at: now },
      });
      continue;
    }
    // 同一引脚 id 被换版对比明确判为 retained：这是本系统既有的稳定端点身份
    // （导线也据此保留），声明随脚沿用。
    if (retained.has(record.pin)) {
      carry.push({ ...record });
      continue;
    }
    // 旧引脚没有明确对应、也不是 retained：旧声明只留作来历。
    // 刻意不按同名在 added/新引脚里寻找新脚。
    history.push({
      ...record,
      reason: 'variant-change',
      originalKey: record.key,
      migratedAt: now,
    });
  }
  return { carry, history };
}

// switch-variant 动作调用：就地把草稿的 NC 数组迁移到新版本引脚集合。
// impact 为 model/symbols.js 的 variantImpact 结果。
export function reconcileVariantNc(draft, { page, node, fromVariant, toVariant, impact, mapping, now }) {
  const active = readActiveNc(draft);
  const historyRecords = readNcHistory(draft);
  const normalizedMapping = normalizeMapping(mapping);
  const nodeRecords = active.filter(record => record.page === page && record.node === node.id);
  const otherRecords = active.filter(record => !(record.page === page && record.node === node.id));
  const nextPinIds = [...(impact.retained ?? []), ...(impact.added ?? [])];
  const migrated = migrateNodeNc({
    records: nodeRecords,
    page,
    node: node.id,
    retainedPinIds: impact.retained ?? [],
    nextPinIds,
    mapping: normalizedMapping,
    now: now ?? new Date().toISOString(),
  });
  const retired = migrated.history.map(record => ({
    ...record,
    fromVariant: fromVariant ?? null,
    toVariant: toVariant ?? null,
  }));
  draft.nc = [...otherRecords, ...migrated.carry];
  draft.ncHistory = [...historyRecords, ...retired];
  for (const field of ALIAS_FIELDS) {
    if (Object.hasOwn(draft, field)) delete draft[field];
  }
  return { carried: migrated.carry.filter(record => nodeRecords.some(old => old.id === record.id && old.key !== record.key)),
    retained: migrated.carry.length, retired };
}

// 删除图元时，把它身上的留空声明一并转入来历（图元已不存在，不能再生效）。
export function archiveNodeNc(draft, pageId, nodeId, now) {
  const active = readActiveNc(draft);
  const historyRecords = readNcHistory(draft);
  const gone = active.filter(record => record.page === pageId && record.node === nodeId);
  if (!gone.length) {
    canonicalizeNcDraft(draft);
    return { archived: [] };
  }
  draft.nc = active.filter(record => !(record.page === pageId && record.node === nodeId));
  draft.ncHistory = [...historyRecords, ...gone.map(record => ({
    ...record, reason: 'node-removed', migratedAt: now ?? new Date().toISOString(),
  }))];
  for (const field of ALIAS_FIELDS) {
    if (Object.hasOwn(draft, field)) delete draft[field];
  }
  return { archived: gone };
}

export function addNcRecord(draft, target, options = {}) {
  const records = readActiveNc(draft);
  const key = endpointKey(target.page, target.node, target.pin);
  const existing = records.find(record => record.key === key);
  if (existing) {
    if (options.note !== undefined) existing.note = optionalNote(options.note);
    canonicalizeNcDraft(draft);
    return { record: existing, created: false };
  }
  const record = normalizeNcEntry({
    id: options.id ?? newNcId(),
    page: target.page, node: target.node, pin: target.pin,
    ...(options.note ? { note: options.note } : {}),
  });
  records.push(record);
  draft.nc = records;
  draft.ncHistory = readNcHistory(draft);
  for (const field of ALIAS_FIELDS) {
    if (Object.hasOwn(draft, field)) delete draft[field];
  }
  return { record, created: true };
}

export function removeNcRecord(draft, selector) {
  const records = readActiveNc(draft);
  let id;
  let targetKey;
  if (typeof selector === 'string') {
    targetKey = parseEndpointKey(selector)?.key;
  } else if (selector && typeof selector === 'object') {
    id = selector.id;
    targetKey = selector.key ?? (selector.page !== undefined
      ? endpointKey(selector.page, selector.node, selector.pin)
      : undefined);
  }
  if (id === undefined && targetKey === undefined) throw new Error('缺少要取消的留空声明定位');
  const matches = record => (id !== undefined && record.id === id)
    || (targetKey !== undefined && record.key === targetKey);
  const remaining = records.filter(record => !matches(record));
  draft.nc = remaining;
  draft.ncHistory = readNcHistory(draft);
  for (const field of ALIAS_FIELDS) {
    if (Object.hasOwn(draft, field)) delete draft[field];
  }
  return { removed: records.length - remaining.length };
}
