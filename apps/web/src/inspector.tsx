import type { Note, ProjectSummary, Ticket, Worker } from "@eevee/protocol";
import {
  ChevronRight,
  FileText,
  KanbanSquare,
  PanelRightClose,
  Plus,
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
  const { workerMap, ordered, openTickets, doneTickets, orphanWorkers } = useMemo(() => {
    const map = new Map(workers.map((item) => [item.id, item]));
    const linked = new Set<string>();
    const sorted = [...tickets].sort((a, b) => b.updatedAt - a.updatedAt);
    const openList: Ticket[] = [];
    const doneList: Ticket[] = [];
    for (const ticket of sorted) {
      if (ticket.workerId) linked.add(ticket.workerId);
      if (ticket.status === "open") openList.push(ticket);
      else if (ticket.status === "done") doneList.push(ticket);
    }
    const orphans = workers.filter((worker) => !linked.has(worker.id));
    return {
      workerMap: map,
      ordered: sorted,
      openTickets: openList,
      doneTickets: doneList,
      orphanWorkers: orphans,
    };
  }, [tickets, workers]);
  const showDone = doneOpen ?? !openTickets.length;

  function ticketCard(ticket: Ticket) {
    const worker = ticket.workerId ? workerMap.get(ticket.workerId) : undefined;
    const preview = ticket.progress?.trim() || ticket.body;
    return (
      <article className="ticket-card" data-status={ticket.status} key={ticket.id}>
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
      </article>
    );
  }

  return (
    <section className="board-list scroll" aria-label={t("Board")}>
      <div className="board-toolbar">
        <h2>{t("Tickets")}</h2>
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
      {!ordered.length && !orphanWorkers.length && (
        <Empty>{t("No tickets yet. Type above and press Enter to add one.")}</Empty>
      )}
      {openTickets.map(ticketCard)}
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
          {showDone && doneTickets.map(ticketCard)}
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
