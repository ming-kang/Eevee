import type { ProjectId } from "@eevee/protocol";
import { useLayoutEffect, useRef } from "react";
import { client } from "../lib/client.ts";
import type { UploadAttachment } from "./draft-model.ts";
import type { DraftStore } from "./draft-store.ts";
import { useLabels } from "./labels.ts";
import { uploadQueue } from "./upload-queue.ts";

export function useUploads(projectId: ProjectId, store: DraftStore) {
  const t = useLabels();
  const queue = useRef<ReturnType<typeof uploadQueue>>(null);
  useLayoutEffect(() => {
    const session = uploadQueue(store, (requestId, file, signal) =>
      client.uploadAsset(
        projectId,
        {
          requestId,
          name: file.name || "attachment",
          size: file.size,
          mimeType: file.type || "application/octet-stream",
        },
        file,
        signal,
      ),
    );
    queue.current = session;
    return () => {
      queue.current = null;
      session.close();
    };
  }, [projectId, store]);
  return {
    attach: (files: readonly File[], replaceId?: string) => {
      void queue.current?.attach(files, t.oversize, replaceId);
    },
    retry: (item: UploadAttachment) => {
      void queue.current?.retry(item);
    },
    remove: (id: string) => queue.current?.remove(id),
  };
}
