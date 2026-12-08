import { indexDraft, keyOf } from '../model/draft.js';
import { variantImpact, terminals } from '../model/symbols.js';
import {
  addNcRecord,
  archiveNodeNc,
  removeNcRecord,
  reconcileVariantNc,
  readActiveNc,
  parseEndpointKey,
} from '../model/nc.js';

function pageFor(draft, pageId) {
  const page = draft.pages.find(item => item.id === pageId);
  if (!page) throw new Error('图页不存在');
  return page;
}

function nodeFor(page, nodeId) {
  const node = page.nodes.find(item => item.id === nodeId);
  if (!node) throw new Error('图元不存在');
  return node;
}

const MARK_NC_TYPES = new Set([
  'mark-nc', 'nc-mark', 'nc-add', 'add-nc', 'declare-nc', 'mark-blank', 'set-nc',
  'mark-no-connect', 'add-no-connect', 'declare-no-connect', 'set-no-connect',
]);
const UNMARK_NC_TYPES = new Set([
  'unmark-nc', 'nc-unmark', 'nc-remove', 'remove-nc', 'clear-nc', 'unmark-blank',
  'unmark-no-connect', 'remove-no-connect', 'clear-no-connect',
]);
const TOGGLE_NC_TYPES = new Set(['toggle-nc', 'nc-toggle', 'toggle-blank', 'toggle-no-connect']);

// 从动作里解析 {page,node,pin} 定位；支持直接给三段键或声明记录载荷。
// 每个包装层（declaration / nc / endpoint）展开后即移除，避免自引用递归。
function ncTarget(action, draft) {
  if (action.declaration && typeof action.declaration === 'object') {
    const { declaration, ...rest } = action;
    return ncTarget({ ...rest, ...declaration }, draft);
  }
  if (action.nc && typeof action.nc === 'object' && !Array.isArray(action.nc)) {
    const { nc, ...rest } = action;
    return ncTarget({ ...rest, ...nc }, draft);
  }
  if (typeof action.key === 'string') {
    const parsed = parseEndpointKey(action.key);
    if (!parsed) throw new Error('留空声明端点标识无效：' + action.key);
    const page = pageFor(draft, parsed.page);
    const node = nodeFor(page, parsed.node);
    if (!terminals(node).some(pin => pin.id === parsed.pin)) {
      throw new Error('留空声明引用了未知引脚：' + parsed.key);
    }
    return { page: parsed.page, node: parsed.node, pin: parsed.pin };
  }
  if (typeof action.endpoint === 'string') {
    const { endpoint, ...rest } = action;
    return ncTarget({ ...rest, key: endpoint }, draft);
  }
  if (action.endpoint && typeof action.endpoint === 'object') {
    const { endpoint, ...rest } = action;
    return ncTarget({ ...rest, ...endpoint }, draft);
  }
  const pageId = action.page;
  const nodeId = action.node ?? action.nodeId;
  const pinId = action.pin ?? action.pinId;
  if (typeof pageId !== 'string' || typeof nodeId !== 'string' || typeof pinId !== 'string') {
    throw new Error('缺少留空声明的引脚定位（page/node/pin）');
  }
  const page = pageFor(draft, pageId);
  const node = nodeFor(page, nodeId);
  if (!terminals(node).some(pin => pin.id === pinId)) {
    throw new Error('留空声明引用了未知引脚：' + keyOf(pageId, nodeId, pinId));
  }
  return { page: pageId, node: nodeId, pin: pinId };
}

function editNc(draft, action) {
  if (TOGGLE_NC_TYPES.has(action.type)) {
    const target = ncTarget(action, draft);
    const key = keyOf(target.page, target.node, target.pin);
    const exists = readActiveNc(draft).some(record => record.key === key);
    if (exists) removeNcRecord(draft, { key });
    else addNcRecord(draft, target, { id: action.id, note: action.note });
    return;
  }
  if (UNMARK_NC_TYPES.has(action.type) || (action.type === 'set-nc' && action.declared === false)
      || (action.type === 'set-no-connect' && action.declared === false)) {
    if (action.id !== undefined) {
      removeNcRecord(draft, { id: action.id });
    } else if (typeof action.key === 'string') {
      removeNcRecord(draft, { key: action.key });
    } else {
      const target = ncTarget(action, draft);
      removeNcRecord(draft, { key: keyOf(target.page, target.node, target.pin) });
    }
    return;
  }
  if (MARK_NC_TYPES.has(action.type) || (action.type === 'set-nc' && action.declared !== false)
      || (action.type === 'set-no-connect' && action.declared !== false)) {
    const target = ncTarget(action, draft);
    const wrapper = typeof action.declaration === 'object' ? action.declaration
      : typeof action.nc === 'object' && !Array.isArray(action.nc) ? action.nc
        : typeof action.endpoint === 'object' ? action.endpoint : undefined;
    const id = action.id ?? wrapper?.id;
    const note = action.note ?? action.remark ?? wrapper?.note ?? wrapper?.remark;
    addNcRecord(draft, target, { id, note });
    return;
  }
  throw new Error('未知留空声明操作：' + action.type);
}

export function edit(draft, action) {
  const next = structuredClone(draft);
  switch (action.type) {
    case 'add-page':
      next.pages.push({ id: action.id, title: action.title, nodes: [], wires: [] });
      break;
    case 'add-alias':
      next.aliases.push(structuredClone(action.alias));
      break;
    case 'remove-alias':
      next.aliases = next.aliases.filter(alias => alias.id !== action.id);
      break;
    default:
      if (MARK_NC_TYPES.has(action.type) || UNMARK_NC_TYPES.has(action.type)
          || TOGGLE_NC_TYPES.has(action.type)) {
        editNc(next, action);
      } else {
        editPage(next, pageFor(next, action.page), action);
      }
  }
  indexDraft(next);
  return next;
}

function editPage(draft, page, action) {
  switch (action.type) {
    case 'add-node':
      page.nodes.push(structuredClone(action.node));
      break;
    case 'move-node':
      Object.assign(nodeFor(page, action.id), { x: action.x, y: action.y });
      break;
    case 'rename-node':
      nodeFor(page, action.id).label = action.label;
      break;
    case 'connect':
      page.wires.push(structuredClone(action.wire));
      break;
    case 'remove-wire':
      page.wires = page.wires.filter(wire => wire.id !== action.id);
      break;
    case 'remove-node': {
      nodeFor(page, action.id);
      page.nodes = page.nodes.filter(node => node.id !== action.id);
      page.wires = page.wires.filter(wire => wire.a.node !== action.id && wire.b.node !== action.id);
      draft.aliases = draft.aliases.filter(({ left, right }) =>
        ![left, right].some(end => end.page === page.id && end.node === action.id));
      archiveNodeNc(draft, page.id, action.id);
      break;
    }
    case 'switch-variant': {
      const node = nodeFor(page, action.id);
      if (node.kind !== 'symbol') throw new Error('只有符号有变体');
      const impact = variantImpact(page, node, action.variant);
      if (impact.detached.length && !action.detach) {
        throw new Error('换版会拆除导线：' + impact.detached.join('、'));
      }
      // 先按换版对应规则迁移有意留空声明，再改变体与导线。
      reconcileVariantNc(draft, {
        page: page.id,
        node,
        fromVariant: node.variant,
        toVariant: action.variant,
        impact,
        mapping: action.mapping ?? action.pinMapping ?? action.renames ?? action.correspondence,
      });
      node.variant = action.variant;
      page.wires = page.wires.filter(wire => !impact.detached.includes(wire.id));
      break;
    }
    default:
      throw new Error('未知编辑操作：' + action.type);
  }
}
