import type { Draft } from "./drafts.ts";

let database: Promise<IDBDatabase> | undefined;

function openOverflow() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("eevee-draft-overflow", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return database;
}

export async function loadOverflow(key: string): Promise<Draft | undefined> {
  const db = await openOverflow();
  return new Promise((resolve, reject) => {
    const request = db.transaction("drafts").objectStore("drafts").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function storeOverflow(key: string, draft?: Draft): Promise<void> {
  const db = await openOverflow();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("drafts", "readwrite");
    const drafts = transaction.objectStore("drafts");
    if (draft) drafts.put(draft, key);
    else drafts.delete(key);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function clearOverflowPrefix(prefix: string): Promise<void> {
  const db = await openOverflow();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("drafts", "readwrite");
    const drafts = transaction.objectStore("drafts");
    const request = drafts.openKeyCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      drafts.delete(cursor.primaryKey);
      cursor.continue();
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}
