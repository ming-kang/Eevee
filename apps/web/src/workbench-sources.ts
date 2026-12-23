import type {
  EeveeMessageRef,
  ProjectSummary,
  ResolveProjectFileQuery,
  ResolveProjectFileResponse,
  TicketId,
  TicketSummary,
  WorkspaceFile,
} from "@eevee/protocol";
import { useCallback } from "react";
import { api } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { fileSpot } from "./document-tabs.ts";
import { navigation } from "./navigation.ts";
import { documentPlace, type EnterPlace } from "./place.ts";
import { type MessageFocus, quoteAnchorLabel as quoteAnchorText } from "./quote.ts";
import { resolveSource, type SourceAnchor } from "./source-resolver.ts";
import { showError, showToast } from "./toast.ts";
import type { WorkspaceChange } from "./workspace-changes.ts";

const { pending } = navigation;

export function useOpenSource({
  project: { id: projectId, workspaces },
  tickets,
  ensureTicket,
  resolveFile,
  findProjectChange,
  openMessageRef,
  openTicket,
  openFolder,
  openChange,
  openDocument,
  enter,
}: {
  project: ProjectSummary;
  tickets: readonly TicketSummary[];
  ensureTicket: (id: TicketId) => Promise<TicketSummary | undefined>;
  resolveFile: (ref: ResolveProjectFileQuery) => Promise<ResolveProjectFileResponse>;
  findProjectChange: (path: string, directory?: string) => WorkspaceChange | undefined;
  openMessageRef: (ref: MessageFocus | EeveeMessageRef) => void;
  openTicket: (selection: BoardSelection) => void;
  openFolder: (target: Pick<WorkspaceFile, "workspace" | "path">) => void;
  openChange: (file: WorkspaceFile) => void;
  openDocument: (file: WorkspaceFile) => boolean;
  enter: EnterPlace;
}) {
  return useCallback(
    (anchor: SourceAnchor, excerpt?: string, deliveredAt?: number) => {
      const current = pending();
      void resolveSource(anchor, {
        tickets,
        resolveTicket: ensureTicket,
        resolveWorker: (workerId) => api.getWorkerTicket(projectId, workerId),
        excerpt,
        deliveredAt,
        resolveFile,
      }).then((target) => {
        if (!current()) return;
        switch (target.kind) {
          case "unavailable": {
            const gone =
              anchor.kind === "file" && anchor.diff
                ? findProjectChange(anchor.path, anchor.workspace)
                : undefined;
            if (gone) openChange(gone.file);
            else if (anchor.kind === "file") showError("Can’t find {message}", anchor.path);
            else showError("Quoted source is unavailable", quoteAnchorText(anchor));
            return;
          }
          case "router":
            openMessageRef(target.focus);
            return;
          case "board":
            if (target.changed) showToast("Requirements changed since this annotation.");
            openTicket(target.selection);
            return;
          case "directory":
            openFolder(target);
            return;
          case "file":
            if (!openDocument(target.file)) {
              showError("Quoted source is unavailable", quoteAnchorText(anchor));
              return;
            }
            enter({
              ...documentPlace({
                ...fileSpot(workspaces, target.file),
                start: target.focus.start,
                end: target.focus.end,
                heading: target.focus.heading,
                diff: target.focus.diff,
              }),
              fileFocus: target.focus,
            });
        }
      });
    },
    [
      resolveFile,
      projectId,
      tickets,
      ensureTicket,
      enter,
      workspaces,
      openMessageRef,
      openTicket,
      openDocument,
      openFolder,
      openChange,
      findProjectChange,
    ],
  );
}
