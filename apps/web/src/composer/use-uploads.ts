import { MAX_ASSET_BYTES, type ProjectId } from "@eevee/protocol";
import { useLayoutEffect, useRef } from "react";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import { readyFile, removeFile, type UploadAttachment } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { useLabels } from "./labels.ts";

export function useUploads(projectId: ProjectId, store: DraftStore) {
  const t = useLabels();
  const inflight = useRef(new Map<string, AbortController>());
  const mounted = useRef(false);
  const tail = useRef(Promise.resolve());
  useLayoutEffect(() => {
    mounted.current = true;
    const controllers = inflight.current;
    return () => {
      mounted.current = false;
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
    };
  }, [store]);
  function remove(localId: string) {
    inflight.current.get(localId)?.abort();
    inflight.current.delete(localId);
    store.change((draft) => removeFile(draft, localId));
  }
  function attach(files: readonly File[], replaceId?: string) {
    if (!mounted.current || store.snapshot().loading) return;
    const items = files.map((file): UploadAttachment => {
      const localId = crypto.randomUUID();
      const name = file.name || "attachment";
      const { size } = file;
      if (size > MAX_ASSET_BYTES)
        return { localId, name, size, status: "failed", error: t.oversize };
      const controller = new AbortController();
      inflight.current.set(localId, controller);
      const { signal } = controller;
      tail.current = tail.current.then(async () => {
        if (signal.aborted) return;
        let result: UploadAttachment;
        try {
          const asset = await client.uploadAsset(
            projectId,
            { requestId: localId, name, size, mimeType: file.type || "application/octet-stream" },
            file,
            signal,
          );
          result = readyFile(asset, localId);
        } catch (error) {
          result = { localId, name, size, status: "failed", error: errorDetail(error) };
        } finally {
          inflight.current.delete(localId);
        }
        if (signal.aborted) return;
        store.change((draft) => ({
          ...draft,
          attachments: draft.attachments.flatMap((item) => {
            if (item.localId === replaceId && result.status === "ready") return [];
            return item.localId === localId ? result : item;
          }),
        }));
      });
      return { localId, name, size, status: "uploading" };
    });
    store.change((draft) => ({ ...draft, attachments: [...draft.attachments, ...items] }));
  }
  return { attach, remove };
}
