import { keyOf } from '../model/draft.js';
import { report } from '../review/report.js';

const format = 'circuitfolio-connections/v1';

export function makeTable(draft, revision) {
  const { signals, issues, nc } = report(draft);
  return {
    format, document: { id: draft.id, title: draft.title, revision },
    pages: draft.pages.map(({ id, title }) => ({ id, title })),
    signals, issues,
    // 留空声明按 page/node/pin 三段身份导出；来历记录保留换版前的旧声明。
    // 只导出仍能定位到当前端点的生效声明；失配的活动声明留在稿件里供校对追踪。
    nc: (nc?.declarations ?? []).filter(record => record.exists !== false).map(record => ({
      id: record.id, key: record.key, page: record.page, node: record.node, pin: record.pin,
      ...(record.note ? { note: record.note } : {}),
    })),
    ncHistory: nc?.history ?? [],
  };
}

function expect(condition, message) {
  if (!condition) throw new Error('连接表：' + message);
}

function text(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function unique(items) {
  return new Set(items).size === items.length;
}

export function readTable(table) {
  expect(table?.format === format && text(table.document?.id) && text(table.document?.title)
    && Number.isSafeInteger(table.document.revision) && table.document.revision >= 0
    && Array.isArray(table.pages) && Array.isArray(table.signals) && Array.isArray(table.issues), '格式或版本无效');
  expect(table.pages.length > 0 && table.pages.every(page => text(page?.id) && text(page.title)),
    '缺少图页编号或标题');
  const pages = new Set(table.pages.map(page => page.id));
  expect(pages.size === table.pages.length, '图页编号重复');
  const assigned = new Set();
  const signalIds = new Set();
  for (const signal of table.signals) {
    expect(text(signal?.id) && !signalIds.has(signal.id) && text(signal.label)
      && Array.isArray(signal.labels) && signal.labels.every(text) && unique(signal.labels)
      && Array.isArray(signal.members) && signal.members.length > 0
      && Array.isArray(signal.pages) && unique(signal.pages), '信号结构或编号无效');
    signalIds.add(signal.id);
    const referenced = new Set();
    const members = [];
    for (const member of signal.members) {
      expect(member && pages.has(member.page) && text(member.node) && text(member.pin) && text(member.label)
        && text(member.kind) && text(member.role) && member.key === keyOf(member.page, member.node, member.pin)
        && !assigned.has(member.key), '端点未知、编号无效或重复');
      referenced.add(member.page);
      assigned.add(member.key);
      members.push(member.key);
    }
    expect(signal.id === [...members].sort()[0] && signal.pages.length === referenced.size
      && signal.pages.every(page => referenced.has(page)), '信号锚点或图页索引不匹配');
  }
  for (const issue of table.issues) {
    expect(text(issue?.code) && text(issue.subject) && text(issue.message)
      && Array.isArray(issue.members) && issue.members.length > 0
      && issue.members.every(key => assigned.has(key)), '问题记录引用了不存在的端点');
  }
  expect(Array.isArray(table.nc ?? []), '留空声明列表无效');
  const ncKeys = new Set();
  const ncIds = new Set();
  for (const record of table.nc ?? []) {
    expect(record && text(record.id) && text(record.key) && pages.has(record.page)
      && text(record.node) && text(record.pin)
      && record.key === keyOf(record.page, record.node, record.pin)
      && !ncKeys.has(record.key) && !ncIds.has(record.id), '留空声明定位无效或重复');
    ncKeys.add(record.key);
    ncIds.add(record.id);
    expect(assigned.has(record.key), '留空声明引用了连接表中不存在的引脚：' + record.key);
  }
  expect(Array.isArray(table.ncHistory ?? []), '留空来历列表无效');
  const historyIds = new Set();
  for (const record of table.ncHistory ?? []) {
    expect(record && text(record.id) && text(record.key) && pages.has(record.page)
      && text(record.node) && text(record.pin)
      && record.key === keyOf(record.page, record.node, record.pin)
      && !historyIds.has(record.id + '|' + record.key), '留空来历记录定位无效或重复');
    historyIds.add(record.id + '|' + record.key);
  }
  return table;
}

function signalSignature(signal) {
  return JSON.stringify(signal.members.map(({ key }) => key).sort());
}

function presentation(signal) {
  return JSON.stringify([
    signal.label, [...signal.labels].sort(),
    signal.members.map(({ key, label, kind, role }) => [key, label, kind, role]).sort(),
  ]);
}

function issueSignature(issue) {
  return JSON.stringify([issue.code, issue.subject, issue.message, [...issue.members].sort()]);
}

function ncSignature(record) {
  return JSON.stringify([record.id, record.key]);
}

export function compareTables(imported, current) {
  const previous = readTable(imported);
  expect(previous.document.id === current.document.id, '图稿编号与当前工作稿不同');
  const before = new Map(previous.signals.map(signal => [signalSignature(signal), signal]));
  const after = new Map(current.signals.map(signal => [signalSignature(signal), signal]));
  const removed = [...before].filter(([key]) => !after.has(key)).map(([, signal]) => signal);
  const added = [...after].filter(([key]) => !before.has(key)).map(([, signal]) => signal);
  const changed = [...after].filter(([key, signal]) =>
    before.has(key) && presentation(signal) !== presentation(before.get(key)))
    .map(([key, signal]) => ({ before: before.get(key), after: signal }));
  const oldIssues = new Set(previous.issues.map(issueSignature));
  const newIssues = new Set(current.issues.map(issueSignature));
  const issuesAdded = current.issues.filter(issue => !oldIssues.has(issueSignature(issue)));
  const issuesRemoved = previous.issues.filter(issue => !newIssues.has(issueSignature(issue)));

  // 留空声明按稳定 id 对照：同 id 换了端点键表示经明确对应沿用（改名/映射），
  // 新出现或消失的声明单独列出；来历记录的增删反映换版迁移结果。
  const ncBefore = new Map((previous.nc ?? []).map(record => [record.id, record]));
  const ncAfter = new Map((current.nc ?? []).map(record => [record.id, record]));
  const ncAdded = [...ncAfter].filter(([id]) => !ncBefore.has(id)).map(([, record]) => record);
  const ncRemoved = [...ncBefore].filter(([id]) => !ncAfter.has(id)).map(([, record]) => record);
  const ncMoved = [...ncAfter]
    .filter(([id, record]) => ncBefore.has(id) && ncBefore.get(id).key !== record.key)
    .map(([id, afterRecord]) => ({ before: ncBefore.get(id), after: afterRecord }));
  const oldHistory = new Set((previous.ncHistory ?? []).map(ncSignature));
  const newHistory = new Set((current.ncHistory ?? []).map(ncSignature));
  const ncHistoryAdded = (current.ncHistory ?? []).filter(record => !oldHistory.has(ncSignature(record)));
  const ncHistoryRemoved = (previous.ncHistory ?? []).filter(record => !newHistory.has(ncSignature(record)));

  const differences = [removed, added, changed, issuesAdded, issuesRemoved,
    ncAdded, ncRemoved, ncMoved, ncHistoryAdded, ncHistoryRemoved];
  return {
    importedRevision: previous.document.revision, currentRevision: current.document.revision,
    matches: differences.every(list => list.length === 0),
    removed, added, changed, issuesAdded, issuesRemoved,
    ncAdded, ncRemoved, ncMoved, ncHistoryAdded, ncHistoryRemoved,
  };
}
