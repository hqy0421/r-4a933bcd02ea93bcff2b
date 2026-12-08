import { keyOf } from '../model/draft.js';
import { compile } from '../topology/compile.js';
import { readActiveNc, readNcHistory } from '../model/nc.js';

function diagnostic(code, subject, members, message) {
  return { code, subject, members, message };
}

export function report(draft) {
  const { groups, portGroups, aliasMismatches } = compile(draft);
  const issues = [];
  const ncRecords = readActiveNc(draft);
  const ncHistory = readNcHistory(draft);
  const ncByKey = new Map(ncRecords.map(record => [record.key, record]));
  const endpointByKey = new Map();
  const groupByKey = new Map();
  for (const members of groups) {
    for (const end of members) {
      endpointByKey.set(end.key, end);
      groupByKey.set(end.key, members);
    }
  }

  // 每条生效声明解析到当前实际引脚；connected 表示该脚所在信号组不止它一个端点。
  const ncDeclarations = ncRecords.map(record => {
    const end = endpointByKey.get(record.key);
    const members = groupByKey.get(record.key);
    const connected = Boolean(members && members.length > 1);
    return {
      ...record,
      label: end?.label ?? record.node,
      kind: end?.kind ?? 'missing',
      role: end?.role ?? null,
      exists: Boolean(end),
      connected,
      conflict: Boolean(end && connected),
    };
  });

  const signals = groups.map(members => {
    const anchor = members[0].key;
    const keys = members.map(end => end.key);
    const tags = [...new Set(members.filter(end => end.kind === 'tag' || end.kind === 'port')
      .map(end => end.label))].sort();
    if (tags.length > 1) {
      issues.push(diagnostic('LABEL_CONFLICT', anchor, keys, '同一信号有多个名称：' + tags.join('、')));
    }
    const ncHere = ncByKey.get(anchor);
    if (members.length === 1 && members[0].kind === 'symbol' && !ncHere) {
      issues.push(diagnostic('DANGLING_PIN', anchor, keys, '悬空引脚：' + members[0].label + '/' + members[0].pin));
    }
    return {
      id: anchor,
      label: tags[0] ?? '未命名',
      labels: tags,
      pages: [...new Set(members.map(end => end.page))],
      members,
      nc: Boolean(ncHere),
    };
  });

  // 有意留空的脚后来被实际接上：必须报出与留空声明的真实冲突。
  for (const record of ncDeclarations) {
    if (!record.exists || !record.conflict) continue;
    const groupKeys = groupByKey.get(record.key).map(end => end.key);
    issues.push(diagnostic(
      'NC_CONFLICT',
      record.key,
      [record.key, ...groupKeys.filter(key => key !== record.key)],
      '留空声明与实际连接冲突：' + record.label + '/' + record.pin + ' 已声明明确不用，但该脚仍接有连接',
    ));
  }

  for (const [label, keys] of portGroups) {
    if (keys.length === 1) {
      issues.push(diagnostic('UNPAIRED_PORT', keys[0], keys, '没有同名端口：' + label));
    }
  }
  for (const { id, left, right, widths } of aliasMismatches) {
    issues.push(diagnostic('BUS_WIDTH', id, [keyOf(left.page, left.node, 0), keyOf(right.page, right.node, 0)],
      '总线别名宽度不同：' + widths.join(' ↔ ')));
  }
  issues.sort((a, b) => (a.code + '/' + a.subject).localeCompare(b.code + '/' + b.subject, 'en'));
  return { signals, issues, nc: { declarations: ncDeclarations, history: ncHistory } };
}
