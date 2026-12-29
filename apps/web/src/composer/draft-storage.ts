import { isAnnotation, MessageAttachmentSchema, validateWithSchema } from "@eevee/protocol";
import { type Content, type Draft, emptyDraft } from "./draft-model.ts";

export type DraftShelf = { draft: Draft; outbox?: Draft };
const overflow = "indexed";

function validContent(content: Content) {
  return (
    !!content &&
    typeof content.text === "string" &&
    Array.isArray(content.annotations) &&
    content.annotations.every(isAnnotation) &&
    Array.isArray(content.pastes) &&
    content.pastes.every(
      (p) =>
        typeof p.localId === "string" && typeof p.name === "string" && typeof p.text === "string",
    ) &&
    Array.isArray(content.attachments) &&
    content.attachments.every(
      (file) =>
        typeof file.localId === "string" &&
        typeof file.name === "string" &&
        typeof file.size === "number" &&
        (file.status === "uploading" ||
          (file.status === "failed" && typeof file.error === "string") ||
          (file.status === "ready" && validateWithSchema(MessageAttachmentSchema, file.file).ok)),
    ) &&
    (!content.submission ||
      (/^[A-Za-z0-9._:-]{1,128}$/.test(content.submission.requestId) &&
        ["steer", "followUp"].includes(content.submission.mode)))
  );
}

function validDraft(draft: Draft) {
  const row = draft.returned;
  return (
    validContent(draft) &&
    (!row ||
      (Number.isSafeInteger(row.id) &&
        row.id > 0 &&
        ["steer", "followUp"].includes(row.mode) &&
        validContent(row.previous)))
  );
}

export function decode(value: string): DraftShelf {
  const shelf: DraftShelf = JSON.parse(value);
  if (
    !validDraft(shelf.draft) ||
    (shelf.outbox && (!validDraft(shelf.outbox) || !shelf.outbox.submission))
  )
    throw new Error("Unreadable draft");
  for (const draft of [shelf.draft, shelf.draft.returned?.previous]) {
    if (!draft) continue;
    draft.attachments = draft.attachments.map((file) =>
      file.status === "uploading" ? { ...file, status: "failed", error: "" } : file,
    );
  }
  return shelf;
}

function indexed(key: string, write?: string | null) {
  return new Promise<string>((resolve, reject) => {
    const open = indexedDB.open("eevee-next:drafts", 1);
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.result.createObjectStore("drafts");
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("drafts", write === undefined ? "readonly" : "readwrite");
      const store = tx.objectStore("drafts");
      const request =
        write === undefined
          ? store.get(key)
          : write === null
            ? store.delete(key)
            : store.put(write, key);
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
}

export function draftStorage(key: string) {
  let inDatabase = false;
  let revision = 0;
  let writing: Promise<string> | undefined;
  function discard() {
    revision++;
    try {
      localStorage.removeItem(key);
    } catch {}
    const erase = () => indexed(key, null).catch(() => {});
    if (writing) void writing.then(erase, erase);
    else void erase();
  }
  function load() {
    const saved = localStorage.getItem(key);
    if (!saved) return { draft: emptyDraft() };
    inDatabase = saved === overflow;
    return inDatabase ? indexed(key).then(decode) : decode(saved);
  }
  async function save({ draft, outbox }: DraftShelf) {
    const seq = ++revision;
    const data =
      draft.text ||
      draft.attachments.length ||
      draft.annotations.length ||
      draft.pastes.length ||
      draft.returned ||
      outbox
        ? JSON.stringify({ draft, outbox })
        : null;
    try {
      if (data) localStorage.setItem(key, data);
      else localStorage.removeItem(key);
      if (inDatabase) {
        inDatabase = false;
        void indexed(key, null).catch(() => {});
      }
    } catch (error) {
      if (!data) throw error;
      writing = indexed(key, data);
      await writing;
      if (seq !== revision) return;
      writing = undefined;
      localStorage.setItem(key, overflow);
      inDatabase = true;
    }
  }
  return { load, save, discard };
}
