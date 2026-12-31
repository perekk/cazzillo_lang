// ROM persistence in the browser: the user's own dump is kept in
// IndexedDB on their machine and never leaves it. The published
// emulator ships without any ROM.

const DB_NAME = "pc1500-emulator";
const STORE = "rom";
const KEY = "system-rom";

export interface StoredRom {
  name: string;
  bytes: ArrayBuffer;
  sha1: string;
  crc32: string;
  savedAt: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    // Without this, a blocked open (another tab holding the
    // database, some private-browsing modes) never settles:
    // the page sat on a blank LCD with no message at all.
    req.onblocked = () =>
      reject(new Error("IndexedDB open blocked by another tab/window"));
  });
}

function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then((db) =>
    new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = run(transaction.objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    })
  );
}

export function saveRom(rom: StoredRom): Promise<void> {
  return tx("readwrite", (s) => s.put(rom, KEY)).then(() => undefined);
}

export function loadStoredRom(): Promise<StoredRom | null> {
  return tx<StoredRom | undefined>("readonly", (s) => s.get(KEY))
    .then((v) => v ?? null);
}

export function deleteStoredRom(): Promise<void> {
  return tx("readwrite", (s) => s.delete(KEY)).then(() => undefined);
}
