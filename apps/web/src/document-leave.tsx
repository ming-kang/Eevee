import type { ProjectId } from "@eevee/protocol";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { isRetiredProject } from "./api.ts";
import {
  createDocumentDrafts,
  type LeaveRequest,
  requestLeave,
  settleLeave,
} from "./document-drafts.ts";
import { useI18n } from "./i18n.tsx";
import { ConfirmDialog } from "./ui.tsx";

export const documentDrafts = createDocumentDrafts();

export const useDirtyDocuments = (projectId: ProjectId) =>
  useSyncExternalStore(documentDrafts.subscribe, () => documentDrafts.dirty(projectId));

function useUnsavedWarning() {
  const unsaved = useSyncExternalStore(documentDrafts.subscribe, () =>
    documentDrafts.dirtyProjects().some((id) => !isRetiredProject(id)),
  );
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
}

export type LeaveDocument = (request: LeaveRequest) => void;

export function useDocumentLeave(
  projectId: ProjectId,
  open: ReadonlySet<string>,
): { leave: LeaveDocument; confirm: ReactNode } {
  const { t } = useI18n();
  const dirty = useDirtyDocuments(projectId);
  useUnsavedWarning();
  const known = useRef(open);
  useEffect(() => {
    for (const id of known.current) if (!open.has(id)) documentDrafts.set(projectId, id, undefined);
    known.current = open;
  }, [open, projectId]);
  const [pending, setPending] = useState<LeaveRequest>();
  const active = useRef<LeaveRequest>(undefined);
  const track = useCallback((next: LeaveRequest | undefined) => {
    active.current = next;
    setPending(next);
  }, []);
  const leave = useCallback(
    (request: LeaveRequest) => {
      const decision = requestLeave(active.current, request.id, documentDrafts.dirty(projectId));
      if (decision === "confirm") track(request);
      else if (decision === "proceed") request.proceed();
    },
    [projectId, track],
  );
  useEffect(() => {
    if (!pending) return;
    const decision = settleLeave(pending, open, dirty);
    if (decision === "wait") return;
    track(undefined);
    if (decision === "proceed") pending.proceed();
  }, [pending, open, dirty, track]);
  return {
    leave,
    confirm: pending && (
      <ConfirmDialog
        title={t("Discard unsaved changes?")}
        message={t("Edits to {name} since the last save will be lost. This can’t be undone.", {
          name: pending.name,
        })}
        confirm={t("Discard changes")}
        onClose={() => track(undefined)}
        onConfirm={() => {
          track(undefined);
          pending.proceed();
        }}
      />
    ),
  };
}
