import type { Note, ProjectSummary, Ticket, Worker } from "@eevee/protocol";
import {
  ChevronRight,
  FileText,
  GripVertical,
  KanbanSquare,
  PanelRightClose,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Workflow,
} from "lucide-react";
import {
  type Dispatch,
  memo,
  type SetStateAction,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import {
  type BoardOrder,
  loadBoardOrder,
  moveTicket,
  saveBoardOrder,
  sortDoneTickets,
  sortOpenTickets,
  stepTicket,
  togglePin,
} from "./board-order.ts";
import { TicketToggle, WorkerStatus } from "./board-shared.tsx";
import type { DocumentTabs } from "./document-tabs.ts";
import { Documents } from "./documents.tsx";
import { useI18n } from "./i18n.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const tabs = [
  ["document", "Documents", FileText],
  ["board", "Board", KanbanSquare],
] as const;
type Tab = (typeof tabs)[number][0];

function Board({
  projectId,
  tickets,
  workers,
  selection,
  open,
  creating,
  setCreating,
}: {
  projectId: string;
  tickets: Ticket[];
  workers: Worker[];
  selection?: BoardSelection;
  open: (selection: BoardSelection) => void;
  creating: boolean;
  setCreating: (creating: boolean) => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [profile, setProfile] = useState("");
  const [doneOpen, setDoneOpen] = useState<boolean>();
  const titleInput = useRef<HTMLInputElement>(null);
  const { data: profilesData } = useQuery(api.getModelProfiles, 0, creating, {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
  useEffect(() => {
    if (creating) titleInput.current?.focus({ preventScroll: true });
  }, [creating]);
  const action = useAction();
  const [boardOrder, setBoardOrder] = useState<BoardOrder>(() => loadBoardOrder(projectId));
  const [dragId, setDragId] = useState<string>();
  const [dropId, setDropId] = useState<string>();
  function applyOrder(next: BoardOrder) {
    setBoardOrder(next);
    saveBoardOrder(projectId, next);
  }

  function submitTicket(openAfter: boolean) {
    const trimmed = title.trim();
    if (!trimmed || action.busy) return;
    const nextBody = body.trim() || undefined;
    const nextProfile = profile || undefined;
    void action.run(async () => {
      const { ticket } = await api.createTicket(projectId, {
        title: trimmed,
        body: nextBody,
        profile: nextProfile,
      });
      setTitle("");
      setBody("");
      setProfile("");
      applyOrder({ order: moveTicket(boardOrder.order, ticket.id, 0), pinned: boardOrder.pinned });
      if (openAfter) {
        setCreating(false);
        open({ kind: "ticket", id: ticket.id });
      } else {
        showToast("Ticket created");
        requestAnimationFrame(() => titleInput.current?.focus({ preventScroll: true }));
      }
    });
  }

  function cancelCreate() {
    setTitle("");
    setBody("");
    setProfile("");
    setCreating(false);
    titleInput.current?.blur();
  }
  const { workerMap, openTickets, doneTickets, orphanWorkers } = useMemo(() => {
    const map = new Map(workers.map((item) => [item.id, item]));
    const linked = new Set<string>();
    for (const ticket of tickets) if (ticket.workerId) linked.add(ticket.workerId);
    const orphans = workers.filter((worker) => !linked.has(worker.id));
    return {
      workerMap: map,
      openTickets: sortOpenTickets(tickets, boardOrder),
      doneTickets: sortDoneTickets(tickets),
      orphanWorkers: orphans,
    };
  }, [tickets, workers, boardOrder]);
  const hasTickets = openTickets.length > 0 || doneTickets.length > 0;
  const showDone = doneOpen ?? !openTickets.length;

  function ticketCard(ticket: Ticket, reorderable = false) {
    const worker = ticket.workerId ? workerMap.get(ticket.workerId) : undefined;
    const preview = ticket.progress?.trim() || ticket.body;
    const pinned = boardOrder.pinned.includes(ticket.id);
    return (
      <article
        className="ticket-card"
        data-status={ticket.status}
        data-worker-status={worker?.status}
        data-dragging={(reorderable && dragId === ticket.id) || undefined}
        data-drop-target={
          (reorderable && dropId === ticket.id && dragId !== ticket.id) || undefined
        }
        key={ticket.id}
        onDragOver={
          reorderable && dragId && dragId !== ticket.id
            ? (event) => {
                event.preventDefault();
                setDropId(ticket.id);
              }
            : undefined
        }
        onDrop={
          reorderable
            ? (event) => {
                event.preventDefault();
                if (!dragId || dragId === ticket.id) return;
                const ids = openTickets.map((item) => item.id);
                const from = ids.indexOf(dragId);
                const to = ids.indexOf(ticket.id);
                if (from >= 0 && to >= 0)
                  applyOrder({
                    pinned: boardOrder.pinned,
                    order: moveTicket(ids, dragId, to),
                  });
                setDragId(undefined);
                setDropId(undefined);
              }
            : undefined
        }
      >
        {reorderable && (
          <button
            type="button"
            className="icon ticket-grip"
            draggable
            aria-label={t("Drag to reorder ticket")}
            title={t("Drag to reorder ticket")}
            onDragStart={(event) => {
              setDragId(ticket.id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", ticket.id);
            }}
            onDragEnd={() => {
              setDragId(undefined);
              setDropId(undefined);
            }}
            onKeyDown={(event) => {
              if (!event.altKey || event.ctrlKey || event.metaKey) return;
              const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
              if (!step) return;
              event.preventDefault();
              const next = stepTicket(
                boardOrder,
                openTickets.map((item) => item.id),
                ticket.id,
                step,
              );
              if (next === boardOrder) return;
              applyOrder(next);
              const grip = event.currentTarget;
              requestAnimationFrame(() => grip.focus({ preventScroll: true }));
            }}
          >
            <GripVertical />
          </button>
        )}
        <TicketToggle ticket={ticket} projectId={projectId} action={action} />
        <button
          type="button"
          className="ticket-open"
          aria-current={selection?.kind === "ticket" && selection.id === ticket.id}
          onClick={() => open({ kind: "ticket", id: ticket.id })}
        >
          <span className="ticket-head">
            <span className="ticket-title truncate">{ticket.title}</span>
            {worker && <WorkerStatus worker={worker} />}
          </span>
          {preview && <span className="ticket-progress">{preview}</span>}
        </button>
        {reorderable && (
          <button
            type="button"
            className="icon ticket-pin"
            data-pinned={pinned || undefined}
            aria-pressed={pinned}
            aria-label={t(pinned ? "Unpin ticket" : "Pin ticket")}
            title={t(pinned ? "Unpin ticket" : "Pin ticket")}
            onClick={() =>
              applyOrder({
                order: boardOrder.order,
                pinned: togglePin(boardOrder.pinned, ticket.id),
              })
            }
          >
            {pinned ? <PinOff /> : <Pin />}
          </button>
        )}
      </article>
    );
  }

  return (
    <section className="board-list scroll" aria-label={t("Board")}>
      <div className="board-toolbar">
        <h2>{t("Tickets")}</h2>
        <span className="flex items-center gap-1">
          {(boardOrder.order.length > 0 || boardOrder.pinned.length > 0) && (
            <button
              type="button"
              className="icon ticket-order-reset"
              aria-label={t("Reset ticket order")}
              title={t("Reset ticket order")}
              onClick={() => applyOrder({ order: [], pinned: [] })}
            >
              <RotateCcw />
            </button>
          )}
          <button
            type="button"
            className="icon button"
            aria-label={t("New ticket")}
            title={t("New ticket")}
            aria-expanded={creating}
            onClick={() => {
              if (creating) {
                cancelCreate();
              } else {
                setCreating(true);
                requestAnimationFrame(() => titleInput.current?.focus({ preventScroll: true }));
              }
            }}
          >
            <Plus />
          </button>
        </span>
      </div>
      <form
        className="ticket-form"
        data-expanded={creating}
        onSubmit={(event) => {
          event.preventDefault();
          submitTicket(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            cancelCreate();
          }
        }}
      >
        <div className="ticket-quick-row">
          <Plus className="ticket-quick-icon" aria-hidden="true" />
          <input
            ref={titleInput}
            name="ticketTitle"
            className="ticket-quick-input"
            aria-label={t("Ticket title")}
            placeholder={t("Add a ticket, press Enter…")}
            value={title}
            disabled={action.busy}
            onFocus={() => {
              if (!creating) setCreating(true);
            }}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submitTicket(true);
              }
            }}
          />
        </div>
        {creating && (
          <>
            <textarea
              name="ticketDescription"
              aria-label={t("Ticket description")}
              placeholder={t("Description (optional)")}
              rows={2}
              value={body}
              disabled={action.busy}
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  submitTicket(true);
                }
              }}
            />
            <div className="ticket-form-footer">
              <select
                name="ticketProfile"
                className="ticket-profile-select"
                aria-label={t("Model profile")}
                value={profile}
                disabled={action.busy}
                onChange={(event) => setProfile(event.target.value)}
              >
                <option value="">{t("Default")}</option>
                {(profilesData?.profiles ?? []).map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.id}
                  </option>
                ))}
              </select>
              <div className="ticket-form-actions">
                <button
                  type="button"
                  className="button"
                  disabled={action.busy}
                  onClick={cancelCreate}
                >
                  {t("Cancel")}
                </button>
                <button type="submit" className="primary" disabled={!title.trim() || action.busy}>
                  {t("Create")}
                </button>
              </div>
            </div>
          </>
        )}
      </form>
      <ErrorLine message={action.error} />
      {!hasTickets && !orphanWorkers.length && (
        <Empty>{t("No tickets yet. Type above and press Enter to add one.")}</Empty>
      )}
      {openTickets.map((ticket) => ticketCard(ticket, true))}
      {orphanWorkers.map((item) => (
        <button
          type="button"
          className="row worker-row"
          key={item.id}
          aria-current={selection?.kind === "worker" && selection.id === item.id}
          onClick={() => open({ kind: "worker", id: item.id })}
        >
          <Workflow />
          <span className="grow truncate">{item.description || item.id}</span>
          <WorkerStatus worker={item} />
        </button>
      ))}
      {doneTickets.length > 0 && (
        <section className="board-done" aria-label={t("Done tickets")}>
          <button
            type="button"
            className="ticket-disclosure"
            aria-expanded={showDone}
            onClick={() => setDoneOpen(!showDone)}
          >
            <ChevronRight /> {t("Done ({count})", { count: doneTickets.length })}
          </button>
          {showDone && doneTickets.map((ticket) => ticketCard(ticket))}
        </section>
      )}
    </section>
  );
}

export const Inspector = memo(function Inspector({
  project,
  notes,
  documents,
  setDocuments,
  tickets,
  workers,
  tab,
  setTab,
  creatingTicket,
  setCreatingTicket,
  selection,
  detailDocked,
  openBoardItem,
  closed,
  closePane,
  onNewNote,
  quote,
}: {
  project: ProjectSummary;
  notes: Note[];
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
  tickets: Ticket[];
  workers: Worker[];
  tab: Tab;
  setTab: (tab: Tab) => void;
  creatingTicket: boolean;
  setCreatingTicket: (creating: boolean) => void;
  selection?: BoardSelection;
  detailDocked: boolean;
  openBoardItem: (selection: BoardSelection) => void;
  closed: boolean;
  closePane?: () => void;
  onNewNote?: () => void;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  return (
    <aside
      id="workbench-inspector"
      className="inspector pane"
      aria-label={t("Inspector")}
      aria-hidden={closed || undefined}
      inert={closed}
    >
      <nav className="bar tabs" aria-label={t("Inspector views")}>
        <div className="segments">
          {tabs.map(([id, label, Icon]) => (
            <button
              type="button"
              key={id}
              className="tab"
              aria-pressed={tab === id}
              onClick={() => setTab(id)}
            >
              <Icon />
              {t(label)}
            </button>
          ))}
        </div>
        {closePane && (
          <button
            type="button"
            className="icon"
            data-pane-control="right-close"
            aria-label={t("Collapse inspector")}
            title={t("Collapse inspector")}
            aria-controls="workbench-inspector"
            onClick={closePane}
          >
            <PanelRightClose />
          </button>
        )}
      </nav>
      <div className="pane" hidden={tab !== "document"}>
        <PanelBoundary resetKeys={[project.id, tab, documents.active]}>
          <Documents
            project={project}
            notes={notes}
            documents={documents}
            setDocuments={setDocuments}
            active={!closed && tab === "document"}
            onNewNote={onNewNote}
            quote={quote}
          />
        </PanelBoundary>
      </div>
      {tab === "board" && (
        <div className="pane" hidden={detailDocked}>
          <PanelBoundary resetKeys={[project.id, tab]}>
            <Board
              projectId={project.id}
              tickets={tickets}
              workers={workers}
              selection={selection}
              open={openBoardItem}
              creating={creatingTicket}
              setCreating={setCreatingTicket}
            />
          </PanelBoundary>
        </div>
      )}
    </aside>
  );
});
