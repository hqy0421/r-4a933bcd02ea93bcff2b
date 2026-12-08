import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { edit } from '../editor/edit.js';
import { report } from '../review/report.js';
import { makeTable, compareTables, readTable } from '../exchange/table.js';
import { migrateNodeNc, reconcileVariantNc } from '../model/nc.js';
import { app } from '../server/http.js';

const seed = JSON.parse(readFileSync(new URL('../fixtures/paper-signals.json', import.meta.url), 'utf8'));
const cloneSeed = () => structuredClone(seed);
const danglingSubjects = draft => report(draft).issues
  .filter(issue => issue.code === 'DANGLING_PIN').map(issue => issue.subject);
const findIssue = (draft, code, subject) =>
  report(draft).issues.find(issue => issue.code === code && issue.subject === subject);

test('有意留空声明只抑制它所绑定的那只实际引脚的悬空报告', () => {
  assert.ok(danglingSubjects(seed).includes('send/S1/ref'));
  const marked = edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref', id: 'nc-ref' });

  assert.ok(!danglingSubjects(marked).includes('send/S1/ref'), '已声明留空的脚不再报 DANGLING_PIN');
  for (const other of ['send/M1/a', 'receive/O1/ref', 'receive/M2/a']) {
    assert.ok(danglingSubjects(marked).includes(other), '其他悬空脚仍按原规则检查：' + other);
  }
  const view = report(marked).nc.declarations;
  assert.equal(view.length, 1);
  assert.equal(view[0].key, 'send/S1/ref');
  assert.equal(view[0].id, 'nc-ref');
  assert.equal(view[0].exists, true);
  assert.equal(view[0].conflict, false);

  // 重复声明同一脚是幂等的。
  const twice = edit(marked, { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref' });
  assert.equal(report(twice).nc.declarations.length, 1);

  // 取消声明后原悬空规则恢复。
  const unmarked = edit(marked, { type: 'unmark-nc', page: 'send', node: 'S1', pin: 'ref' });
  assert.ok(danglingSubjects(unmarked).includes('send/S1/ref'));
  assert.equal(report(unmarked).nc.declarations.length, 0);
});

test('声明按 page/node/pin 三段身份定位，宽容字符串键与别名形态', () => {
  const byKey = cloneSeed();
  byKey.nc = ['send/S1/ref'];
  assert.ok(!danglingSubjects(byKey).includes('send/S1/ref'));

  const byParts = cloneSeed();
  byParts.ncMarks = [{ page: 'send', node: 'S1', pin: 'ref' }];
  assert.ok(!danglingSubjects(byParts).includes('send/S1/ref'), '别名形态字段同样生效');
  assert.equal(report(byParts).nc.declarations[0].key, 'send/S1/ref');

  const viaActionKey = edit(cloneSeed(), { type: 'mark-nc', key: 'receive/O1/ref' });
  assert.ok(!danglingSubjects(viaActionKey).includes('receive/O1/ref'));
  assert.ok(danglingSubjects(viaActionKey).includes('send/S1/ref'));

  // 同名引脚在别的图元上互不影响。
  const otherNode = edit(cloneSeed(), { type: 'mark-nc', page: 'receive', node: 'O1', pin: 'ref' });
  assert.ok(danglingSubjects(otherNode).includes('send/S1/ref'));
  assert.ok(!danglingSubjects(otherNode).includes('receive/O1/ref'));

  assert.throws(() => edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ghost' }),
    /未知引脚/);
});

test('后来把留空脚接上时，校对必须报出与声明的实际冲突', () => {
  const marked = edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref', id: 'nc-ref' });
  const connected = edit(marked, { type: 'connect', page: 'send', wire: {
    id: 'ref-link', a: { node: 'S1', pin: 'ref' }, b: { node: 'J2', pin: 'tap' },
  } });

  const conflict = findIssue(connected, 'NC_CONFLICT', 'send/S1/ref');
  assert.ok(conflict, '应当产生 NC_CONFLICT');
  assert.deepEqual(conflict.members[0], 'send/S1/ref');
  assert.ok(conflict.members.includes('send/J2/tap'));
  assert.ok(conflict.members.includes('send/M1/b'), '冲突成员应是实际所在信号组');
  assert.ok(conflict.message.includes('留空声明'));
  assert.ok(!danglingSubjects(connected).includes('send/S1/ref'), '冲突状态下也不应改报悬空');
  assert.equal(report(connected).nc.declarations[0].conflict, true);

  // 拆掉接线后冲突解除，留空声明继续有效。
  const cut = edit(connected, { type: 'remove-wire', page: 'send', id: 'ref-link' });
  assert.equal(findIssue(cut, 'NC_CONFLICT', 'send/S1/ref'), undefined);
  assert.ok(!danglingSubjects(cut).includes('send/S1/ref'));

  // 取消声明后冲突不再由该声明报出。
  const cleared = edit(connected, { type: 'unmark-nc', page: 'send', node: 'S1', pin: 'ref' });
  assert.equal(findIssue(cleared, 'NC_CONFLICT', 'send/S1/ref'), undefined);
});

test('换版无明确对应：旧声明转入来历，不送给同名新脚', () => {
  const marked = edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref', id: 'nc-ref' });
  const switched = edit(marked, { type: 'switch-variant', page: 'send', id: 'S1', variant: 'plain' });

  assert.deepEqual(switched.nc, [], '生效声明中不再保留已消失的 ref 键');
  assert.equal(switched.ncHistory.length, 1);
  const legacy = switched.ncHistory[0];
  assert.equal(legacy.id, 'nc-ref', '来历保留原声明编号');
  assert.equal(legacy.key, 'send/S1/ref', '来历保留旧的三段身份');
  assert.equal(legacy.pin, 'ref');
  assert.equal(legacy.reason, 'variant-change');
  assert.equal(legacy.fromVariant, 'paired');
  assert.equal(legacy.toVariant, 'plain');

  const result = report(switched);
  assert.equal(result.nc.declarations.length, 0);
  assert.equal(result.nc.history.length, 1);
  assert.equal(findIssue(switched, 'NC_CONFLICT', 'send/S1/ref'), undefined);
  // 共有的 out 是 retained，原有连接与既有行为不变。
  assert.ok(switched.pages[0].wires.some(wire => wire.id === 'w1'));

  // 迁移核心：新版出现同名但非 retained 的新脚时，旧声明只进 history。
  const trapped = migrateNodeNc({
    records: [{ id: 'old-nc', key: 'p/N/nc', page: 'p', node: 'N', pin: 'nc' }],
    page: 'p', node: 'N',
    retainedPinIds: ['keep'],
    nextPinIds: ['keep', 'nc'],
    mapping: {},
  });
  assert.equal(trapped.carry.length, 0);
  assert.equal(trapped.history[0].key, 'p/N/nc');

  // reconcile 直接面对“removed 与 added 同名”的换版数据时也不得按名认领。
  const draft = cloneSeed();
  draft.nc = [{ id: 'trap', key: 'send/S1/ref' }];
  reconcileVariantNc(draft, {
    page: 'send', node: draft.pages[0].nodes[0],
    fromVariant: 'paired', toVariant: 'future',
    impact: { retained: ['out'], removed: ['ref'], added: ['ref'] },
  });
  assert.deepEqual(draft.nc, []);
  assert.equal(draft.ncHistory[0].id, 'trap');
});

test('换版有明确对应：声明沿映射沿用并保留同一声明编号', () => {
  // M1 双脚 plain(a,b) -> 单脚 compact(a)：b 经明确映射对应到 a。
  const marked = edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'M1', pin: 'b', id: 'nc-m1b' });
  const switched = edit(marked, {
    type: 'switch-variant', page: 'send', id: 'M1', variant: 'compact',
    mapping: { b: 'a' }, detach: true,
  });

  assert.equal(switched.nc.length, 1);
  const carried = switched.nc[0];
  assert.equal(carried.id, 'nc-m1b', '沿用的是同一条声明');
  assert.equal(carried.key, 'send/M1/a');
  assert.equal(carried.pin, 'a');
  assert.equal(carried.lineage.via, 'explicit-mapping');
  assert.equal(carried.lineage.fromPin, 'b');
  assert.ok(!switched.pages[0].wires.some(wire => wire.id === 'w5'), '被移除脚的导线按原规则拆除');

  // 映射后的 a 本是悬空脚，现在被留空声明覆盖，不再报 DANGLING；其余悬空照旧。
  const subjects = danglingSubjects(switched);
  assert.ok(!subjects.includes('send/M1/a'));
  assert.ok(subjects.includes('send/S1/ref'));

  const moved = migrateNodeNc({
    records: [{ id: 'rename', key: 'p/N/sig', page: 'p', node: 'N', pin: 'sig' }],
    page: 'p', node: 'N', retainedPinIds: ['out'], nextPinIds: ['out', 'OUT'],
    mapping: { sig: 'OUT' },
  });
  assert.equal(moved.carry[0].key, 'p/N/OUT');
  assert.equal(moved.carry[0].id, 'rename');
  assert.equal(moved.history.length, 0);

  // 映射目标在新版不存在属于错误，且不改变原草稿。
  const before = cloneSeed();
  const markedRef = edit(before, { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref' });
  assert.throws(() => edit(markedRef, {
    type: 'switch-variant', page: 'send', id: 'S1', variant: 'plain', mapping: { ref: 'ghost' },
  }), /明确对应引脚在换版后不存在/);
  assert.equal(markedRef.pages[0].nodes[0].variant, 'paired');
  assert.equal(markedRef.nc[0].key, 'send/S1/ref');
});

test('删除图元时其留空声明转入来历，连接表可定位全部声明与来历', () => {
  const marked = edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref', id: 'nc-ref' });
  const removed = edit(marked, { type: 'remove-node', page: 'send', id: 'S1' });
  assert.deepEqual(removed.nc, []);
  assert.equal(removed.ncHistory[0].key, 'send/S1/ref');
  assert.equal(removed.ncHistory[0].reason, 'node-removed');
  assert.doesNotThrow(() => report(removed));

  const table = makeTable(marked, 2);
  assert.equal(table.nc[0].key, 'send/S1/ref');
  assert.equal(table.nc[0].page, 'send');
  assert.equal(table.nc[0].node, 'S1');
  assert.equal(table.nc[0].pin, 'ref');
  assert.doesNotThrow(() => readTable(JSON.parse(JSON.stringify(table))));
});

test('连接表回读与对照包含留空声明、冲突和换版来历', () => {
  const marked = edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref', id: 'nc-ref' });
  const tableBefore = makeTable(marked, 0);
  assert.equal(compareTables(JSON.parse(JSON.stringify(tableBefore)), tableBefore).matches, true);

  // 接上脚之后：新增 NC_CONFLICT 问题。
  const connected = edit(marked, { type: 'connect', page: 'send', wire: {
    id: 'ref-link', a: { node: 'S1', pin: 'ref' }, b: { node: 'J2', pin: 'tap' },
  } });
  const tableAfterWire = makeTable(connected, 1);
  const wireDiff = compareTables(tableBefore, tableAfterWire);
  assert.equal(wireDiff.matches, false);
  assert.ok(wireDiff.issuesAdded.some(issue => issue.code === 'NC_CONFLICT' && issue.subject === 'send/S1/ref'));

  // 换版无对应：声明从 nc 消失、进入 ncHistory。
  const switched = edit(marked, { type: 'switch-variant', page: 'send', id: 'S1', variant: 'plain' });
  const tableAfterSwitch = makeTable(switched, 1);
  const switchDiff = compareTables(tableBefore, tableAfterSwitch);
  assert.equal(switchDiff.ncRemoved.length, 1);
  assert.equal(switchDiff.ncRemoved[0].key, 'send/S1/ref');
  assert.equal(switchDiff.ncHistoryAdded.length, 1);
  assert.equal(switchDiff.ncHistoryAdded[0].reason, 'variant-change');

  // 明确映射沿用：同一 id 的键变化表现为 ncMoved，而不是一删一增。
  const m1Marked = edit(cloneSeed(), { type: 'mark-nc', page: 'send', node: 'M1', pin: 'b', id: 'nc-m1' });
  const m1Switched = edit(m1Marked, {
    type: 'switch-variant', page: 'send', id: 'M1', variant: 'compact', mapping: { b: 'a' }, detach: true,
  });
  const moveDiff = compareTables(makeTable(m1Marked, 0), makeTable(m1Switched, 1));
  assert.equal(moveDiff.ncMoved.length, 1);
  assert.equal(moveDiff.ncMoved[0].before.key, 'send/M1/b');
  assert.equal(moveDiff.ncMoved[0].after.key, 'send/M1/a');
  assert.deepEqual(moveDiff.ncAdded, []);
  assert.deepEqual(moveDiff.ncRemoved, []);

  // 旧版连接表（没有 nc 字段）仍可回读。
  const legacyTable = makeTable(cloneSeed(), 0);
  delete legacyTable.nc;
  delete legacyTable.ncHistory;
  assert.doesNotThrow(() => readTable(legacyTable));
});

test('HTTP 校对与连接表导出透传留空声明和冲突', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'circuitfolio-nc-'));
  const server = app(join(directory, 'draft.json'));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + server.address().port;
  const jsonRequest = (path, method, value) => fetch(root + path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
  });

  let state = await (await fetch(root + '/api/draft')).json();
  let draft = edit(state.draft, { type: 'mark-nc', page: 'send', node: 'S1', pin: 'ref', id: 'nc-http' });
  draft = edit(draft, { type: 'connect', page: 'send', wire: {
    id: 'ref-link', a: { node: 'S1', pin: 'ref' }, b: { node: 'J2', pin: 'tap' },
  } });
  const review = await (await jsonRequest('/api/review', 'POST', draft)).json();
  assert.ok(review.issues.some(issue => issue.code === 'NC_CONFLICT' && issue.subject === 'send/S1/ref'));
  assert.equal(review.nc.declarations[0].key, 'send/S1/ref');

  const saved = await (await jsonRequest('/api/draft', 'PUT', { draft, revision: 0 })).json();
  assert.equal(saved.revision, 1);
  const table = await (await (await fetch(root + '/api/connections')).json());
  assert.equal(table.nc[0].key, 'send/S1/ref');
  assert.ok(table.issues.some(issue => issue.code === 'NC_CONFLICT'));
  const readback = await (await jsonRequest('/api/readback', 'POST', table)).json();
  assert.equal(readback.matches, true);
});

test('留空动作兼容 toggle/endpoint/别名动作形态', () => {
  // toggle-nc + endpoint 字符串：首次登记，再次取消。
  let draft = edit(cloneSeed(), { type: 'toggle-nc', endpoint: 'send/S1/ref' });
  assert.equal(report(draft).nc.declarations[0]?.key, 'send/S1/ref');
  draft = edit(draft, { type: 'toggle-nc', endpoint: 'send/S1/ref' });
  assert.equal(report(draft).nc.declarations.length, 0);
  assert.ok(danglingSubjects(draft).includes('send/S1/ref'));

  // nc-toggle + endpoint 对象 + nodeId/pinId 别名。
  draft = edit(cloneSeed(), {
    type: 'nc-toggle', endpoint: { page: 'receive', nodeId: 'O1', pinId: 'ref' },
  });
  assert.equal(report(draft).nc.declarations[0]?.key, 'receive/O1/ref');

  // mark-no-connect / declare-no-connect 动作别名与 declaration 载荷。
  draft = edit(cloneSeed(), { type: 'mark-no-connect', declaration: { key: 'send/M1/a' } });
  assert.ok(!danglingSubjects(draft).includes('send/M1/a'));
  draft = edit(draft, { type: 'declare-no-connect', nc: { page: 'send', node: 'S1', pin: 'ref' } });
  const keys = report(draft).nc.declarations.map(record => record.key).sort();
  assert.deepEqual(keys, ['send/M1/a', 'send/S1/ref']);

  // unmark-no-connect 按 id 取消。
  const target = report(draft).nc.declarations.find(record => record.key === 'send/S1/ref');
  draft = edit(draft, { type: 'unmark-no-connect', id: target.id });
  assert.deepEqual(report(draft).nc.declarations.map(record => record.key), ['send/M1/a']);

  // set-nc 布尔形态。
  draft = edit(cloneSeed(), { type: 'set-nc', declared: true, key: 'send/S1/ref' });
  assert.equal(report(draft).nc.declarations[0]?.key, 'send/S1/ref');
  draft = edit(draft, { type: 'set-nc', declared: false, key: 'send/S1/ref' });
  assert.equal(report(draft).nc.declarations.length, 0);

  assert.throws(() => edit(cloneSeed(), { type: 'toggle-nc' }), /缺少留空声明的引脚定位/);
  // 不属于留空动作集合的类型仍走原有图页动作路由。
  assert.throws(() => edit(cloneSeed(), { type: 'frob-nc', page: 'send' }), /未知编辑操作/);
  assert.throws(() => edit(cloneSeed(), { type: 'frob-nc' }), /图页不存在/);
});
