import { ExpandMoreIcon } from "@earendil-works/elanor-icons-react";
import { Button, Field, Input, Stack, TextArea } from "@earendil-works/elanor-react";
import type {
  ProjectId,
  TicketId,
  TicketRecordPayload,
  WorkerBoardItemPayload,
  WorkerId,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import type { VisualStage } from "../../lib/transcript.ts";
import { partitionBoardTickets, workerStage } from "../../lib/workspace-nav.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { TicketDetailView } from "./TicketDetailView.tsx";

export function TicketsList({
  projectId,
  tickets,
  workers,
  filterWorkerId,
  activeWorkerId,
  creatingDraft,
  onCloseCreateDraft,
  onOpenWorker,
}: {
  readonly projectId: ProjectId;
  readonly tickets: readonly TicketRecordPayload[];
  readonly workers: readonly WorkerBoardItemPayload[];
  readonly filterWorkerId?: WorkerId;
  readonly activeWorkerId?: WorkerId;
  readonly creatingDraft: boolean;
  readonly onCloseCreateDraft: () => void;
  readonly onOpenWorker: (workerId: WorkerId) => void;
}) {
  const { t } = useI18n();
  const [showEnded, setShowEnded] = useState(true);
  const [expandedId, setExpandedId] = useState<TicketId | undefined>(undefined);
  const [localById, setLocalById] = useState<ReadonlyMap<TicketId, TicketRecordPayload>>(
    () => new Map(),
  );
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<TicketId>>(() => new Set());

  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | undefined>(undefined);

  useEffect(() => {
    void projectId;
    setLocalById(new Map());
    setDeletedIds(new Set());
    setExpandedId(undefined);
  }, [projectId]);

  const workerById = useMemo(() => new Map(workers.map((w) => [w.id, w])), [workers]);
  const activeWorker = activeWorkerId ? workerById.get(activeWorkerId) : undefined;
  const activeWorkerClosed = activeWorker?.status === "closed";

  const effectiveTickets = useMemo(() => {
    const merged = new Map<TicketId, TicketRecordPayload>();
    for (const ticket of tickets) {
      if (deletedIds.has(ticket.id)) continue;
      const local = localById.get(ticket.id);
      merged.set(ticket.id, local && local.updatedAt >= ticket.updatedAt ? local : ticket);
    }
    for (const [id, local] of localById) {
      if (!deletedIds.has(id) && !merged.has(id)) {
        merged.set(id, local);
      }
    }
    return [...merged.values()];
  }, [tickets, localById, deletedIds]);

  const {
    draft: draftTickets,
    open: openTickets,
    ended: endedTickets,
  } = useMemo(
    () => partitionBoardTickets(effectiveTickets, filterWorkerId),
    [effectiveTickets, filterWorkerId],
  );

  useEffect(() => {
    if (!activeWorkerId) return;
    const worker = workerById.get(activeWorkerId);
    if (worker) {
      setExpandedId(worker.ticketId);
      return;
    }
    const matched = effectiveTickets.find((ticket) => ticket.workerId === activeWorkerId);
    if (matched) setExpandedId(matched.id);
  }, [activeWorkerId, workerById, effectiveTickets]);

  const singleScopedTicketId =
    filterWorkerId && draftTickets.length + openTickets.length + endedTickets.length === 1
      ? (openTickets[0]?.id ?? endedTickets[0]?.id ?? draftTickets[0]?.id)
      : undefined;

  useEffect(() => {
    if (singleScopedTicketId) {
      setExpandedId(singleScopedTicketId);
    }
  }, [singleScopedTicketId]);

  const handleTicketUpdated = useCallback((updated: TicketRecordPayload) => {
    setLocalById((prev) => {
      const next = new Map(prev);
      next.set(updated.id, updated);
      return next;
    });
  }, []);

  const handleTicketDeleted = useCallback((ticketId: TicketId) => {
    setDeletedIds((prev) => {
      const next = new Set(prev);
      next.add(ticketId);
      return next;
    });
    setExpandedId((prev) => (prev === ticketId ? undefined : prev));
  }, []);

  const handleCreateDraft = async () => {
    const title = newTitle.trim();
    if (!title || creating) return;
    setCreating(true);
    setCreateError(undefined);
    try {
      const res = await api.createTicket(projectId, {
        title,
        ...(newBody.trim().length > 0 ? { body: newBody } : {}),
      });
      handleTicketUpdated(res.ticket);
      setNewTitle("");
      setNewBody("");
      onCloseCreateDraft();
      setExpandedId(res.ticket.id);
      showToast(t("rail.tickets.createdToast", { ticketId: res.ticket.id }));
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const ticketDotStage = (ticket: TicketRecordPayload): VisualStage => {
    if (ticket.status === "draft") return "idle";
    if (ticket.status !== "open") return ticket.status === "done" ? "done" : "idle";
    const owner = ticket.workerId ? workerById.get(ticket.workerId) : undefined;
    return owner ? workerStage(owner) : "queued";
  };

  const renderTicketCard = (ticket: TicketRecordPayload, muted = false) => {
    const expanded = expandedId === ticket.id;
    const owner = ticket.workerId ? workerById.get(ticket.workerId) : undefined;
    const highlighted =
      !filterWorkerId && ticket.workerId !== undefined && ticket.workerId === activeWorkerId;
    const completedTodos = ticket.todos.filter((item) => item.status === "completed").length;
    const totalTodos = ticket.todos.length;

    return (
      <div
        key={ticket.id}
        className="ev-task-card"
        data-expanded={expanded}
        data-active={highlighted}
      >
        <button
          type="button"
          className={`ev-rail-ticket${muted ? " muted" : ""}`}
          aria-expanded={expanded}
          onClick={() => setExpandedId(expanded ? undefined : ticket.id)}
        >
          <div className="ev-rail-item-main">
            <div
              className={`ev-truncate ${muted ? "ev-rail-item-title-sm" : "ev-rail-item-title"}`}
            >
              {ticket.title}
            </div>
            <div className="ev-rail-ticket-meta">
              <span className="ev-chip-id">{ticket.id}</span>
              {ticket.status === "draft" ? (
                <span className="eevee-badge" data-tone="neutral">
                  {t("rail.tickets.statusDraft")}
                </span>
              ) : (
                <span
                  className={`ev-truncate ${muted ? "ev-rail-item-sub-sm" : "ev-rail-item-sub"}`}
                >
                  {!filterWorkerId && ticket.workerId && (
                    <>
                      <span className="ev-mono">{ticket.workerId}</span>
                      {owner ? ` · ${owner.name}` : ""}
                      {muted ? " · " : ""}
                    </>
                  )}
                  {muted ? ticket.status : null}
                </span>
              )}
              {totalTodos > 0 && (
                <span
                  className="eevee-badge ev-num"
                  data-tone={completedTodos === totalTodos ? "positive" : "info"}
                >
                  {completedTodos}/{totalTodos}
                </span>
              )}
            </div>
            {ticket.note && !expanded && (
              <EvTooltip content={ticket.note} side="left">
                <div className="ev-truncate ev-rail-ticket-note">{ticket.note}</div>
              </EvTooltip>
            )}
          </div>
          <span className="ev-dot" data-stage={ticketDotStage(ticket)} />
        </button>

        {expanded && (
          <TicketDetailView
            projectId={projectId}
            ticket={ticket}
            activeWorkerId={activeWorkerId}
            activeWorkerClosed={activeWorkerClosed}
            onOpenWorker={onOpenWorker}
            onTicketUpdated={handleTicketUpdated}
            onTicketDeleted={handleTicketDeleted}
          />
        )}
      </div>
    );
  };

  const isEmpty =
    !creatingDraft &&
    draftTickets.length === 0 &&
    openTickets.length === 0 &&
    endedTickets.length === 0;

  return (
    <div className="ev-tasks-stack">
      {creatingDraft && (
        <div className="ev-task-card" data-expanded="true">
          <div className="ev-task-viewer ev-ticket-viewer ev-ticket-create-card">
            <div className="ev-ticket-create-title">{t("rail.tickets.newDraft")}</div>
            {createError && <div className="ev-error-banner">{createError}</div>}
            <Field.Root>
              <Field.Label>{t("rail.tickets.fieldTitle")}</Field.Label>
              <Input
                type="text"
                autoFocus
                value={newTitle}
                placeholder={t("rail.tickets.titlePlaceholder")}
                onValueChange={setNewTitle}
                onKeyDown={(event) => {
                  if (
                    !event.nativeEvent.isComposing &&
                    event.key === "Enter" &&
                    (event.metaKey || event.ctrlKey)
                  ) {
                    event.preventDefault();
                    void handleCreateDraft();
                  }
                }}
              />
            </Field.Root>
            <Field.Root>
              <Field.Label>{t("rail.tickets.fieldBody")}</Field.Label>
              <TextArea
                rows={4}
                value={newBody}
                placeholder={t("rail.tickets.bodyPlaceholder")}
                onValueChange={setNewBody}
                onKeyDown={(event) => {
                  if (
                    !event.nativeEvent.isComposing &&
                    event.key === "Enter" &&
                    (event.metaKey || event.ctrlKey)
                  ) {
                    event.preventDefault();
                    void handleCreateDraft();
                  }
                }}
              />
            </Field.Root>
            <Stack
              direction="row"
              gap="xxSmall"
              align="center"
              className="ev-ticket-create-actions"
            >
              <Button
                type="button"
                hierarchy="secondary"
                density="compact"
                disabled={creating}
                onClick={() => {
                  setCreateError(undefined);
                  onCloseCreateDraft();
                }}
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                hierarchy="primary"
                density="compact"
                pending={creating}
                disabled={!newTitle.trim()}
                onClick={() => void handleCreateDraft()}
              >
                {t("common.create")}
              </Button>
            </Stack>
          </div>
        </div>
      )}

      {isEmpty ? (
        <div className="ev-rail-empty">
          {filterWorkerId ? t("rail.tickets.emptyWorker") : t("rail.tickets.empty")}
        </div>
      ) : (
        <>
          {draftTickets.length > 0 && (
            <>
              <div className="ev-group-label">
                <span>{t("rail.tickets.draft")}</span>
              </div>
              {draftTickets.map((ticket) => renderTicketCard(ticket, false))}
            </>
          )}

          {openTickets.length > 0 && (
            <>
              <div className="ev-group-label">
                <span>{t("rail.tickets.open")}</span>
              </div>
              {openTickets.map((ticket) => renderTicketCard(ticket, false))}
            </>
          )}

          {endedTickets.length > 0 && (
            <>
              <button
                type="button"
                className="ev-group-label ev-rail-group-btn"
                aria-expanded={showEnded}
                onClick={() => setShowEnded((prev) => !prev)}
              >
                <span>{t("rail.tickets.ended")}</span>
                <ExpandMoreIcon
                  width={15}
                  height={15}
                  className={`ev-rail-chev${showEnded ? "" : " collapsed"}`}
                />
              </button>
              {showEnded &&
                endedTickets.slice(0, 24).map((ticket) => renderTicketCard(ticket, true))}
            </>
          )}
        </>
      )}
    </div>
  );
}
