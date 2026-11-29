// 碎片收集箱（任务包 15–16）：截图、AI 回答、随手记，按科目存在本机 IndexedDB。
// 截图是 dataURL，体积远超 localStorage 的 5MB 上限，所以不放 localStorage；也不上传服务端。
const DB_NAME = 'eliac-fragments';
const STORE = 'items';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('subject', 'subjectId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(mode, action) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = action(tx.objectStore(STORE));
        tx.oncomplete = () => {
          db.close();
          resolve(req?.result);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      }),
  );
}

// item: { type: 'shot' | 'answer' | 'note', subjectId, materialId, materialName, pageNo, image?, text?, note? }
export async function addFragment(item) {
  const record = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...item };
  await run('readwrite', (store) => store.put(record));
  return record;
}

export async function listFragments(subjectId) {
  const list = (await run('readonly', (store) => store.index('subject').getAll(subjectId))) ?? [];
  return list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

export function deleteFragment(id) {
  return run('readwrite', (store) => store.delete(id));
}
