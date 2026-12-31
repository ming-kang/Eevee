import { MAX_ASSET_BYTES, type MessageAttachment } from "@eevee/protocol";
import { errorDetail } from "../lib/errors.ts";
import { readyFile, removeFile, type UploadAttachment } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";

type Upload = (id: string, file: File, signal: AbortSignal) => Promise<MessageAttachment>;
const retries = new WeakMap<UploadAttachment, { file: File; replaceId?: string }>();
export const canRetryUpload = (item: UploadAttachment) => retries.has(item);

export function uploadQueue(store: DraftStore, upload: Upload) {
  const controllers = new Map<string, AbortController>();
  let tail = Promise.resolve();
  let closed = false;
  function start(localId: string, file: File, replaceId?: string): UploadAttachment {
    const name = file.name || "attachment";
    const { size } = file;
    const controller = new AbortController();
    controllers.set(localId, controller);
    const { signal } = controller;
    tail = tail.then(async () => {
      if (signal.aborted) return;
      let result: UploadAttachment;
      try {
        result = readyFile(await upload(localId, file, signal), localId);
      } catch (error) {
        result = { localId, name, size, status: "failed", error: errorDetail(error) };
        retries.set(result, { file, replaceId });
      } finally {
        controllers.delete(localId);
      }
      if (signal.aborted) return;
      store.change((draft) => {
        if (!draft.attachments.some((item) => item.localId === localId)) return draft;
        return {
          ...draft,
          attachments: draft.attachments.flatMap((item) => {
            if (item.localId === replaceId && result.status === "ready") return [];
            return item.localId === localId ? result : item;
          }),
        };
      });
    });
    return { localId, name, size, status: "uploading" };
  }
  return {
    attach(files: readonly File[], oversize: string, replaceId?: string) {
      if (closed || store.snapshot().loading) return;
      const items = files.map((file): UploadAttachment => {
        const localId = crypto.randomUUID();
        if (file.size > MAX_ASSET_BYTES)
          return {
            localId,
            name: file.name || "attachment",
            size: file.size,
            status: "failed",
            error: oversize,
          };
        return start(localId, file, replaceId);
      });
      store.change((draft) => ({ ...draft, attachments: [...draft.attachments, ...items] }));
      return tail;
    },
    retry(item: UploadAttachment) {
      const job = retries.get(item);
      if (closed || !job || !store.snapshot().draft.attachments.includes(item)) return;
      const pending = start(item.localId, job.file, job.replaceId);
      store.change((draft) => ({
        ...draft,
        attachments: draft.attachments.map((current) => (current === item ? pending : current)),
      }));
      return tail;
    },
    remove(id: string) {
      if (closed) return;
      controllers.get(id)?.abort();
      controllers.delete(id);
      store.change((draft) => removeFile(draft, id));
    },
    close() {
      closed = true;
      for (const controller of controllers.values()) controller.abort();
      if (controllers.size) {
        store.change((draft) => ({
          ...draft,
          attachments: draft.attachments.map((item) =>
            controllers.has(item.localId) ? { ...item, status: "failed", error: "" } : item,
          ),
        }));
        controllers.clear();
      }
      store.flush();
    },
  };
}
