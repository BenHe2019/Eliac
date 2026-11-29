// 学习信息库：跨科目的长期收藏（公式、定义、术语、问答）。
// 存在本机 localStorage：eliac.kb = [条目…]，按收藏时间倒序。
// 条目：{ id, kind, title, zh, body, source:{subjectId,subjectName,materialId,materialName,pageNo}|null, sourceKey, createdAt, updatedAt }
// sourceKey 用来判断「这条东西是不是已经收藏过」：问答＝qa:{素材}:{页}:{问题}，关键词＝term:{小写词}（跨科目同一个词只存一份）。

const KEY = 'eliac.kb';
const MIGRATED = 'eliac.kb.migrated';
export const KB_KINDS = { formula: '公式', definition: '定义', term: '术语', qa: '问答' };
const MAX_ENTRIES = 2000;

function read() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x) => x && typeof x.id === 'string' && x.title) : [];
  } catch {
    return [];
  }
}

function write(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX_ENTRIES)));
    return true;
  } catch {
    return false;
  }
}

const clip = (value, max) => String(value ?? '').trim().slice(0, max);

function normalize(input, now) {
  const kind = KB_KINDS[input.kind] ? input.kind : 'definition';
  const s = input.source;
  return {
    id: input.id ?? crypto.randomUUID(),
    kind,
    title: clip(input.title, 200),
    zh: clip(input.zh, 120),
    body: clip(input.body, 6000),
    source: s
      ? {
          subjectId: s.subjectId ?? null,
          subjectName: clip(s.subjectName, 100),
          materialId: s.materialId ?? null,
          materialName: clip(s.materialName, 200),
          pageNo: Number.isInteger(Number(s.pageNo)) ? Number(s.pageNo) : null,
        }
      : null,
    sourceKey: input.sourceKey ?? null,
    createdAt: input.createdAt ?? now,
    updatedAt: now,
  };
}

export function listKb() {
  return read().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function kbHas(sourceKey) {
  return Boolean(sourceKey) && read().some((x) => x.sourceKey === sourceKey);
}

export function addKb(input) {
  const list = read();
  if (input.sourceKey) {
    const found = list.find((x) => x.sourceKey === input.sourceKey);
    if (found) return found;
  }
  const entry = normalize(input, new Date().toISOString());
  if (!entry.title) throw new Error('标题不能空');
  list.unshift(entry);
  if (!write(list)) throw new Error('这个浏览器不允许本地存储');
  return entry;
}

export function updateKb(id, patch) {
  const list = read();
  const index = list.findIndex((x) => x.id === id);
  if (index < 0) return null;
  const entry = normalize({ ...list[index], ...patch, id, createdAt: list[index].createdAt }, new Date().toISOString());
  if (!entry.title) throw new Error('标题不能空');
  list[index] = entry;
  if (!write(list)) throw new Error('这个浏览器不允许本地存储');
  return entry;
}

export function removeKb(id) {
  write(read().filter((x) => x.id !== id));
}

export function removeKbBySource(sourceKey) {
  write(read().filter((x) => x.sourceKey !== sourceKey));
}

export const qaSourceKey = (materialId, page, question) => `qa:${materialId}:${page}:${String(question).trim()}`;
export const termSourceKey = (term) => `term:${String(term).trim().toLowerCase()}`;

// 一次性迁移：以前 ☆ 标的「重点问题」搬进学习信息库，并去掉 starred 标记。
export function migrateStarredAnswers() {
  try {
    if (localStorage.getItem(MIGRATED)) return 0;
  } catch {
    return 0;
  }
  let moved = 0;
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith('eliac.qa.')) keys.push(key);
  }
  for (const key of keys) {
    const materialId = key.slice('eliac.qa.'.length);
    let list;
    let study;
    try {
      list = JSON.parse(localStorage.getItem(key) ?? '[]');
      study = JSON.parse(localStorage.getItem(`eliac.study.${materialId}`) ?? 'null');
    } catch {
      continue;
    }
    if (!Array.isArray(list) || !list.some((x) => x?.starred)) continue;
    for (const x of list) {
      if (!x?.starred || !x.question || !x.answer) continue;
      addKb({
        kind: 'qa',
        title: x.question,
        body: x.answer,
        source: { materialId, materialName: study?.fileName ?? '', subjectName: study?.subjectName ?? '', pageNo: x.page },
        sourceKey: qaSourceKey(materialId, x.page, x.question),
      });
      delete x.starred;
      moved++;
    }
    localStorage.setItem(key, JSON.stringify(list));
  }
  localStorage.setItem(MIGRATED, '1');
  return moved;
}

export function kbMarkdown(entries) {
  const lines = ['---', `updated: ${new Date().toISOString()}`, 'source: Eliac', '---', '', '# 学习信息库', ''];
  for (const [kind, label] of Object.entries(KB_KINDS)) {
    const group = entries.filter((x) => x.kind === kind);
    if (!group.length) continue;
    lines.push(`## ${label}`, '');
    for (const x of group) {
      const src = x.source
        ? `（${[x.source.subjectName, x.source.materialName && `《${x.source.materialName}》`, x.source.pageNo && `p.${x.source.pageNo}`].filter(Boolean).join(' ')}）`
        : '';
      lines.push(`### ${x.title}${x.zh && x.zh !== x.title ? ` · ${x.zh}` : ''}`, '');
      if (x.body) lines.push(x.body, '');
      if (src) lines.push(`来源${src}`, '');
    }
  }
  return `${lines.join('\n')}\n`;
}
