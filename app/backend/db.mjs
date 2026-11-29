// 本机数据库：用 IndexedDB 实现 routes.mjs 需要的那一小部分查询接口。
// 每条语句是一个独立事务；await 时才真正执行，返回 { data, error }。
const DB_NAME = 'eliac-data';
const DB_VERSION = 1;

// 表名 → 主键和索引。没有索引的条件逐行比较。
const TABLES = {
  subjects: { key: 'id', indexes: ['visitor_id'] },
  materials: { key: 'id', indexes: ['subject_id'] },
  material_pages: { key: 'id', indexes: ['material_id'] },
  mindmap_nodes: { key: 'id', indexes: ['subject_id', 'created_by_material_id'] },
  exam_items: { key: 'id', indexes: ['subject_id', 'exam_material_id'] },
  paper_cards: { key: 'id', indexes: ['subject_id', 'material_id'] },
  llm_cache: { key: 'key_hash', indexes: [] },
};

let opening = null;

function openDb() {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      for (const [name, { key, indexes }] of Object.entries(TABLES)) {
        const store = req.result.createObjectStore(name, { keyPath: key });
        for (const column of indexes) store.createIndex(column, column);
      }
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => {
        req.result.close();
        opening = null;
      };
      resolve(req.result);
    };
    req.onerror = () => {
      opening = null;
      reject(req.error);
    };
  });
  return opening;
}

const done = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const compare = (a, b) => {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return a > b ? 1 : -1;
};

async function execute(table, query) {
  const { key, indexes } = TABLES[table];
  const db = await openDb();
  const tx = db.transaction(table, query.mode === 'select' ? 'readonly' : 'readwrite');
  const finished = new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
  finished.catch(() => {}); // 下面的 await 可能先抛错，避免重复报未处理的拒绝
  const store = tx.objectStore(table);
  let out = [];

  if (query.mode === 'insert') {
    for (const value of query.values) {
      const row = { created_at: new Date().toISOString(), ...value };
      if (key === 'id') row.id ??= crypto.randomUUID();
      if (query.ifAbsent && (await done(store.get(row[key])))) continue;
      await done(store.add(row));
      out.push(row);
    }
  } else {
    // 优先按主键或索引取行，再逐行核对全部条件。
    const byKey = query.filters.find(([column]) => column === key);
    const byIndex = query.filters.find(([column, value]) => indexes.includes(column) && typeof value === 'string');
    if (byKey) out = [await done(store.get(byKey[1]))].filter(Boolean);
    else if (byIndex) out = await done(store.index(byIndex[0]).getAll(byIndex[1]));
    else out = await done(store.getAll());
    out = out.filter((row) => query.filters.every(([column, value]) => row[column] === value));

    if (query.mode === 'update') {
      out = out.map((row) => ({ ...row, ...query.patch }));
      for (const row of out) await done(store.put(row));
    } else if (query.mode === 'delete') {
      for (const row of out) await done(store.delete(row[key]));
    }
    if (query.orders.length) {
      out.sort((a, b) => {
        for (const [column, dir] of query.orders) {
          const diff = compare(a[column], b[column]);
          if (diff) return diff * dir;
        }
        return 0;
      });
    }
    if (query.limit !== null) out = out.slice(0, query.limit);
  }
  await finished;

  if (!query.columns) return out;
  return out.map((row) => Object.fromEntries(query.columns.map((column) => [column, row[column] ?? null])));
}

function from(table) {
  if (!Object.hasOwn(TABLES, table)) throw new Error(`unknown table: ${table}`);
  const query = { mode: 'select', filters: [], orders: [], limit: null, columns: null, values: [], patch: null, ifAbsent: false };
  const api = {
    select(columns = '*') {
      query.columns = columns === '*' ? null : columns.split(',').map((c) => c.trim());
      return api;
    },
    insert(value) {
      query.mode = 'insert';
      query.values = Array.isArray(value) ? value : [value];
      return api;
    },
    // 主键已经存在时什么都不写。
    insertIfAbsent(value) {
      query.ifAbsent = true;
      return api.insert(value);
    },
    update(patch) {
      query.mode = 'update';
      query.patch = patch;
      return api;
    },
    delete() {
      query.mode = 'delete';
      return api;
    },
    eq(column, value) {
      query.filters.push([column, value]);
      return api;
    },
    order(column, { ascending = true } = {}) {
      query.orders.push([column, ascending ? 1 : -1]);
      return api;
    },
    limit(count) {
      query.limit = count;
      return api;
    },
    then(resolve, reject) {
      return execute(table, query)
        .then(
          (data) => ({ data, error: null }),
          (error) => {
            console.error('本机数据库出错', table, query.mode, error);
            const code = error?.name === 'QuotaExceededError' ? 'storage_full' : 'database_error';
            return { data: null, error: { code, status: 500 } };
          },
        )
        .then(resolve, reject);
    },
  };
  return api;
}

export const db = { from };
