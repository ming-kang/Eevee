import {
  MAX_PREVIEW_BYTES,
  type ProjectId,
  type WorkspaceFile,
  workspaceKey,
} from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { api, useAction } from "./api.ts";
import { isDirty } from "./document-drafts.ts";
import { documentDrafts, type LeaveDocument } from "./document-leave.tsx";
import { ProblemError } from "./error-messages.ts";

const utf8Encoder = new TextEncoder();

export function useDocumentEditing({
  projectId,
  id,
  file,
  directory,
  removed,
  leave,
  saved,
}: {
  projectId: ProjectId;
  id: string;
  file: WorkspaceFile;
  directory: string;
  removed: boolean;
  leave: LeaveDocument;
  saved: () => void;
}) {
  const draft = useSyncExternalStore(documentDrafts.subscribe, () =>
    documentDrafts.get(projectId, id),
  );
  const [conflict, setConflict] = useState(false);
  const [comparing, setComparing] = useState(false);
  const { busy, error, run } = useAction();
  const dirty = isDirty(draft);
  const oversized =
    draft !== undefined &&
    dirty &&
    draft.content.length * 3 > MAX_PREVIEW_BYTES &&
    utf8Encoder.encode(draft.content).length > MAX_PREVIEW_BYTES;
  useEffect(
    () => () => {
      if (!isDirty(documentDrafts.get(projectId, id))) documentDrafts.set(projectId, id, undefined);
    },
    [projectId, id],
  );

  function save(overwriting?: number) {
    if (!draft || !dirty || oversized || busy || removed) return;
    if (conflict && overwriting === undefined) return;
    const { content, mtimeMs } = draft;
    void run(async () => {
      try {
        const target = { workspace: workspaceKey(directory), path: file.path };
        const next = await api.writeWorkspaceFile(projectId, target, content, {
          expectedMtime: overwriting ?? mtimeMs,
        });
        documentDrafts.saved(projectId, id, content, next.mtimeMs);
        setConflict(false);
        setComparing(false);
        saved();
      } catch (error) {
        if (isApiError(error, "file_conflict")) setConflict(true);
        else if (isApiError(error, "file_not_found")) {
          setConflict(false);
          setComparing(false);
          throw new ProblemError({
            text: "This file is no longer here. Copy your edits before closing it.",
          });
        } else throw error;
      }
    });
  }

  return {
    draft,
    dirty,
    oversized,
    conflict,
    comparing,
    busy,
    error,
    save,
    setComparing,
    reportConflict: () => setConflict(true),
    start: (content: string, mtimeMs: number) =>
      documentDrafts.set(projectId, id, { saved: content, content, mtimeMs }),
    change(content: string) {
      const current = documentDrafts.get(projectId, id);
      if (current) documentDrafts.set(projectId, id, { ...current, content });
    },
    discard: (then?: () => void) =>
      leave({
        id,
        name: file.name,
        proceed: () => {
          documentDrafts.set(projectId, id, undefined);
          setConflict(false);
          then?.();
        },
      }),
  };
}

export type DocumentEditing = ReturnType<typeof useDocumentEditing>;
