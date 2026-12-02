import {
  availableTicketActions,
  type ProjectId,
  type TicketRecord,
  type TicketView,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import type { SyncStatus } from "../../lib/auto-save.ts";
import { useI18n } from "../../lib/i18n.ts";
import {
  buildEditTicketRequest,
  draftFromTicket,
  isRevisionConflictError,
  type TicketEditDraft,
} from "../../lib/ticket-editor.ts";
import { showToast } from "../../lib/toasts.ts";
import { useSerialSaver } from "../../lib/useSerialSaver.ts";

const TEXT_AUTOSAVE_DELAY_MS = 650;

export type TicketSpecDraftController = {
  readonly canEdit: boolean;
  readonly baseTicket: TicketRecord;
  readonly draft: TicketEditDraft;
  readonly dirty: boolean;
  readonly syncStatus: SyncStatus;
  readonly error: string | undefined;
  readonly conflictRevision: number | undefined;
  readonly commitDraft: (nextDraft: TicketEditDraft, immediate: boolean) => void;
  readonly saveNow: () => Promise<boolean>;
  readonly reloadLatest: () => Promise<void>;
  readonly rebaseOnLatest: () => void;
};

export function useTicketSpecDraft({
  projectId,
  ticketView,
  onTicketUpdated,
  onRequestRefresh,
}: {
  readonly projectId: ProjectId;
  readonly ticketView: TicketView;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onRequestRefresh?: () => Promise<void>;
}): TicketSpecDraftController {
  const { t } = useI18n();
  const { ticket } = ticketView;
  const canEdit = availableTicketActions(ticketView).includes("edit");

  const [baseTicket, setBaseTicket] = useState(ticket);
  const [draft, setDraft] = useState<TicketEditDraft>(() => draftFromTicket(ticket));
  const [error, setError] = useState<string | undefined>(undefined);
  const [conflictRevision, setConflictRevision] = useState<number | undefined>(undefined);

  // Synchronous state needed across chained in-flight saves before React re-renders.
  const syncRef = useRef({
    base: baseTicket,
    draft,
    conflict: conflictRevision,
    latestServerTicket: ticket,
  });
  syncRef.current.latestServerTicket = ticket;

  const dirty = useMemo(
    () => buildEditTicketRequest(baseTicket, draft, baseTicket.revision) !== null,
    [baseTicket, draft],
  );

  const saver = useSerialSaver<TicketEditDraft, TicketView | null>({
    resetKey: `${projectId}:${ticket.id}`,
    onUnmount: "cancel",
    save: async (snapshot) => {
      if (!canEdit || syncRef.current.conflict !== undefined) return null;
      const base = syncRef.current.base;
      if (!snapshot.title.trim()) return null;
      const req = buildEditTicketRequest(base, snapshot, base.revision);
      if (!req) return null;
      const res = await api.editTicket(projectId, base.id, req);
      return res.ticket;
    },
    onSuccess: (updated, savedSnapshot, meta) => {
      if (!updated) return;
      syncRef.current.base = updated.ticket;
      syncRef.current.conflict = undefined;
      if (meta.active && meta.mounted) {
        setError(undefined);
        setConflictRevision(undefined);
        setBaseTicket(updated.ticket);
        if (syncRef.current.draft === savedSnapshot) {
          const synced = draftFromTicket(updated.ticket);
          syncRef.current.draft = synced;
          setDraft(synced);
        }
      }
      onTicketUpdated(updated);
    },
    onError: (err, _snapshot, meta) => {
      if (!meta.active || !meta.mounted) return;
      if (isRevisionConflictError(err)) {
        const nextConflict = Math.max(
          syncRef.current.latestServerTicket.revision,
          syncRef.current.base.revision + 1,
        );
        syncRef.current.conflict = nextConflict;
        setConflictRevision(nextConflict);
        setError(t("ticket.revisionConflictBanner"));
        void onRequestRefresh?.();
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
  });

  useEffect(() => {
    if (ticket.revision === baseTicket.revision) return;
    if (!dirty && !saver.hasPending()) {
      const synced = draftFromTicket(ticket);
      syncRef.current.base = ticket;
      syncRef.current.draft = synced;
      syncRef.current.conflict = undefined;
      setBaseTicket(ticket);
      setDraft(synced);
      setConflictRevision(undefined);
    } else if (ticket.revision > baseTicket.revision) {
      syncRef.current.conflict = ticket.revision;
      setConflictRevision(ticket.revision);
      saver.cancel();
    }
  }, [ticket, baseTicket.revision, dirty, saver]);

  const applyCleanServerTicket = useCallback((nextTicket: TicketRecord) => {
    const synced = draftFromTicket(nextTicket);
    syncRef.current.base = nextTicket;
    syncRef.current.draft = synced;
    syncRef.current.conflict = undefined;
    setBaseTicket(nextTicket);
    setDraft(synced);
    setConflictRevision(undefined);
  }, []);

  const reloadLatest = useCallback(async () => {
    saver.cancel();
    saver.resetStatus();
    setError(undefined);
    applyCleanServerTicket(syncRef.current.latestServerTicket);
    if (onRequestRefresh) {
      await onRequestRefresh();
    }
    applyCleanServerTicket(syncRef.current.latestServerTicket);
    showToast(t("ticket.conflictReloaded"));
  }, [applyCleanServerTicket, onRequestRefresh, saver, t]);

  const rebaseOnLatest = useCallback(() => {
    const latest = syncRef.current.latestServerTicket;
    syncRef.current.base = latest;
    syncRef.current.conflict = undefined;
    setBaseTicket(latest);
    setConflictRevision(undefined);
    setError(undefined);
    saver.enqueue(syncRef.current.draft);
  }, [saver]);

  const commitDraft = useCallback(
    (nextDraft: TicketEditDraft, immediate: boolean) => {
      syncRef.current.draft = nextDraft;
      setDraft(nextDraft);
      if (!canEdit || syncRef.current.conflict !== undefined || !nextDraft.title.trim()) return;
      if (immediate) saver.enqueue(nextDraft);
      else saver.schedule(nextDraft, TEXT_AUTOSAVE_DELAY_MS);
    },
    [canEdit, saver],
  );

  const saveNow = useCallback(async (): Promise<boolean> => {
    if (!canEdit || syncRef.current.conflict !== undefined) return false;
    const current = syncRef.current.draft;
    if (!current.title.trim()) return false;
    const req = buildEditTicketRequest(
      syncRef.current.base,
      current,
      syncRef.current.base.revision,
    );
    if (req) saver.enqueue(current);
    await saver.flush();
    return syncRef.current.conflict === undefined;
  }, [canEdit, saver]);

  return {
    canEdit,
    baseTicket,
    draft,
    dirty,
    syncStatus: saver.syncStatus,
    error,
    conflictRevision,
    commitDraft,
    saveNow,
    reloadLatest,
    rebaseOnLatest,
  };
}
