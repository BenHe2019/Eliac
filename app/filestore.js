// 原文件只存浏览器（SPEC.md 5.1）：IndexedDB，key = material_id。服务端只收每页文字。
const DB_NAME = 'eliac-files';
const STORE = 'originals';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function withStore(mode, action) {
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

export function saveFile(materialId, file) {
  return withStore('readwrite', (store) => store.put(file, materialId));
}

export async function loadFile(materialId) {
  const value = await withStore('readonly', (store) => store.get(materialId));
  return value ?? null;
}

// 素材重新导入后 material_id 会变，旧文件还挂在旧 id 下：按原文件名找，同一份文件只返回一次。
// 同名不代表同一份，调用方必须再核对内容。
export async function findFilesByName(name) {
  const all = (await withStore('readonly', (store) => store.getAll())) ?? [];
  const seen = new Set();
  return all.filter((file) => {
    if (file?.name !== name) return false;
    const key = `${file.size}:${file.lastModified}`;
    return seen.has(key) ? false : seen.add(key);
  });
}

// 请浏览器不要在空间紧张时自动清掉原文件；浏览器可能拒绝，拒绝时照常使用。
export async function keepFiles() {
  try {
    return Boolean((await navigator.storage?.persisted?.()) || (await navigator.storage?.persist?.()));
  } catch {
    return false;
  }
}
