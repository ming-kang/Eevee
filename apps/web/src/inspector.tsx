import type {
  MemoryForestNode,
  MemoryLeafKind,
  MemorySearchHit,
  ModelChoice,
  Note,
  ProjectSummary,
  Ticket,
  Worker,
} from "@eevee/protocol";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileText,
  GitFork,
  KanbanSquare,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Plus,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Workflow,
} from "lucide-react";
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { api, errorMessage, useAction, useQuery } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import type { DocumentTabs } from "./document-tabs.ts";
import { Documents } from "./documents.tsx";
import { workerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { defaultMemoryView, memorySearchLabel } from "./memory-view.ts";
import { thinkingLevelLabel } from "./model-picker-core.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { showToast } from "./toast.tsx";
import { ConfirmDialog, Empty, ErrorLine } from "./ui.tsx";
import { useDraft } from "./use-draft.ts";
import { WorkerTasks } from "./worker-tasks.tsx";

const tabs = [
  ["document", "Documents", FileText],
  ["board", "Board", KanbanSquare],
  ["memory", "Memory", GitFork],
] as const;
type Tab = (typeof tabs)[number][0];

function WorkerStatus({ worker }: { worker: Worker }) {
  const { t } = useI18n();
  return (
    <span className="status" data-status={worker.status}>
      <span className="ev-dot" aria-hidden="true" />
      {t(worker.status)}
    </span>
  );
}

function modelLabel(model: ModelChoice, full = false) {
  return [
    full ? `${model.provider}/${model.modelId}` : model.modelId,
    model.thinkingLevel && thinkingLevelLabel(model.thinkingLevel),
  ]
    .filter(Boolean)
    .join(" · ");
}

function WorkerProfile({ worker }: { worker: Worker }) {
  const { data } = useQuery(api.getModelProfiles);
  const { t } = useI18n();
  const label = worker.profile ?? worker.model?.modelId;
  if (!label) return null;
  const profile = data?.profiles.find(({ id }) => id === worker.profile);
  const title = [label, profile?.description, worker.model && modelLabel(worker.model, true)]
    .filter(Boolean)
    .join("\n");
  return (
    <span className="worker-profile-pill" title={title}>
      <span className="sr-only">{t("Model profile")}: </span>
      {label}
    </span>
  );
}

function TicketProfilePicker({
  projectId,
  ticket,
  action,
}: {
  projectId: string;
  ticket: Ticket;
  action: ReturnType<typeof useAction>;
}) {
  const { t } = useI18n();
  const { data, error } = useQuery(api.getModelProfiles);
  const { data: settings } = useQuery(api.getSettings);
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover("down", 340);
  const id = useId();
  const label = ticket.profile ?? t("Default");
  const defaultWorkerModel = settings?.models?.worker ?? null;
  useLayoutEffect(() => {
    if (!open) return;
    const panel = popover.current;
    (
      panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ??
      panel?.querySelector("button")
    )?.focus();
  }, [open, popover]);

  function select(profile: string | null) {
    close(true);
    void action.run(async () => {
      await api.updateTicket(projectId, ticket.id, { profile });
    });
  }
  return (
    <>
      <button
        type="button"
        className="composer-hint picker-trigger board-profile-trigger"
        ref={trigger}
        aria-label={`${t("Model profile")}: ${label}`}
        aria-haspopup="dialog"
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        disabled={action.busy}
        onClick={() => setOpen(!open)}
      >
        <span className="truncate">{label}</span>
        <ChevronDown />
      </button>
      {open && (
        <div
          popover="manual"
          className="picker-surface picker-popover profile-popover"
          ref={popover}
          id={id}
          role="dialog"
          aria-label={t("Model profile")}
          style={position}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close(true);
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const buttons = Array.from(popover.current?.querySelectorAll("button") ?? []);
              const row =
                event.target instanceof HTMLButtonElement ? buttons.indexOf(event.target) : -1;
              buttons[
                (row + buttons.length + (event.key === "ArrowDown" ? 1 : -1)) % buttons.length
              ]?.focus();
            }
          }}
        >
          <div className="picker-scroll scroll">
            <button
              type="button"
              className="picker-row"
              aria-pressed={!ticket.profile}
              onClick={() => select(null)}
            >
              <span className="picker-check">{!ticket.profile && <Check />}</span>
              <span className="profile-row-heading grow">
                <span className="truncate">{t("Default")}</span>
                <span
                  className="profile-model truncate"
                  title={
                    defaultWorkerModel
                      ? modelLabel(defaultWorkerModel, true)
                      : t("Default Worker model")
                  }
                >
                  {defaultWorkerModel ? modelLabel(defaultWorkerModel) : t("Not set")}
                </span>
              </span>
            </button>
            {data?.profiles.map((profile) => (
              <button
                type="button"
                className="picker-row profile-row"
                key={profile.id}
                aria-pressed={ticket.profile === profile.id}
                onClick={() => select(profile.id)}
              >
                <span className="picker-check">{ticket.profile === profile.id && <Check />}</span>
                <span className="profile-row-details">
                  <span className="profile-row-heading">
                    <span className="truncate">{profile.id}</span>
                    <span
                      className="profile-model truncate"
                      title={modelLabel(profile.model, true)}
                    >
                      {modelLabel(profile.model)}
                    </span>
                  </span>
                  <span className="profile-description truncate" title={profile.description}>
                    {profile.description}
                  </span>
                </span>
              </button>
            ))}
            <ErrorLine message={error} />
          </div>
        </div>
      )}
    </>
  );
}

function TicketToggle({
  ticket,
  projectId,
  action,
}: {
  ticket: Ticket;
  projectId: string;
  action: ReturnType<typeof useAction>;
}) {
  const { t } = useI18n();
  const done = ticket.status === "done";
  const label = t(done ? "Reopen ticket" : "Mark ticket done");
  return (
    <button
      type="button"
      className="icon ticket-toggle"
      data-status={ticket.status}
      aria-label={label}
      title={label}
      disabled={action.busy}
      onClick={() =>
        void action.run(async () => {
          await api.updateTicket(projectId, ticket.id, { status: done ? "open" : "done" });
        })
      }
    >
      {done ? <CheckCircle2 /> : <Circle />}
    </button>
  );
}

export function BoardDetail({
  projectId,
  worker,
  ticket,
  expanded,
  inactive,
  start,
  close,
  togglePlacement,
  quote,
}: {
  projectId: string;
  worker?: Worker;
  ticket?: Ticket;
  expanded: boolean;
  inactive: boolean;
  start?: ReactNode;
  close: () => void;
  togglePlacement: () => void;
  quote: (text: string) => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const backLabel = t(expanded ? "Back to Router" : "Back to Board");
  const placementLabel = t(expanded ? "Dock to right" : "Expand to center");
  const title = ticket?.title ?? (worker?.description || worker?.id);
  const [contextOpen, setContextOpen] = useState<boolean>();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const body = ticket?.body;
  const showContext = contextOpen ?? !worker;

  return (
    <section
      className="pane board-detail"
      data-expanded={expanded}
      aria-label={t("Board detail")}
      aria-hidden={inactive || undefined}
      inert={inactive}
    >
      <header className={expanded ? "bar board-detail-tools" : "board-detail-tools"}>
        {start}
        <button
          type="button"
          className={expanded ? "button board-back" : "icon"}
          aria-label={backLabel}
          title={backLabel}
          onClick={close}
        >
          <ArrowLeft />
          {expanded && t("Router")}
        </button>
        <div className="grow" />
        {worker && <WorkerStatus worker={worker} />}
        {worker ? (
          <WorkerProfile worker={worker} />
        ) : (
          ticket &&
          !ticket.workerId && (
            <TicketProfilePicker
              key={ticket.id}
              projectId={projectId}
              ticket={ticket}
              action={action}
            />
          )
        )}
        {ticket && (
          <button
            type="button"
            className="icon"
            aria-label={t("Delete ticket")}
            title={t("Delete ticket")}
            disabled={action.busy}
            onClick={() => setConfirmingDelete(true)}
          >
            <Trash2 />
          </button>
        )}
        {ticket && confirmingDelete && (
          <ConfirmDialog
            title={t("Delete ticket")}
            message={t("Delete this ticket?")}
            confirm={t("Delete")}
            onClose={() => setConfirmingDelete(false)}
            onConfirm={() => {
              setConfirmingDelete(false);
              void action.run(async () => {
                await api.deleteTicket(projectId, ticket.id);
                showToast("Ticket deleted");
                close();
              });
            }}
          />
        )}
        {worker?.status === "running" && (
          <button
            type="button"
            className="icon"
            aria-label={t("Stop worker")}
            title={t("Stop worker")}
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await api.stopWorker(projectId, worker.id);
              })
            }
          >
            <Square />
          </button>
        )}
        <button
          type="button"
          className="icon"
          aria-label={placementLabel}
          title={placementLabel}
          onClick={togglePlacement}
        >
          {expanded ? <Minimize2 /> : <Maximize2 />}
        </button>
      </header>
      <div className="board-detail-title">
        {ticket && <TicketToggle ticket={ticket} projectId={projectId} action={action} />}
        <h2>{title}</h2>
      </div>
      <ErrorLine message={action.error || worker?.failure?.detail || worker?.failure?.reason} />
      <div className={worker ? "board-context board-context-linked" : "board-context scroll"}>
        {body &&
          (worker ? (
            <div className="ticket-context">
              <button
                type="button"
                className="ticket-disclosure"
                aria-expanded={showContext}
                onClick={() => setContextOpen(!showContext)}
              >
                <ChevronRight />
                <span>{t("Ticket context")}</span>
                {!showContext && (
                  <span className="truncate ticket-summary">
                    {body.trim().split(/\r?\n/, 1)[0]}
                  </span>
                )}
              </button>
              {showContext && (
                <div className="ticket-context-body scroll">
                  <Markdown source={body} />
                </div>
              )}
            </div>
          ) : (
            <Markdown source={body} />
          ))}
        {ticket?.progress?.trim() && <div className="ticket-banner">{ticket.progress}</div>}
        {!worker && !body && !ticket?.progress?.trim() && <Empty>{t("No details.")}</Empty>}
      </div>
      {worker && (
        <WorkerExecution key={worker.id} projectId={projectId} worker={worker} quote={quote} />
      )}
    </section>
  );
}

function WorkerExecution({
  projectId,
  worker,
  quote,
}: {
  projectId: string;
  worker: Worker;
  quote: (text: string) => void;
}) {
  const { t } = useI18n();
  const connect = useCallback(
    (signal: AbortSignal) => api.streamWorker(projectId, worker.id, { signal }),
    [projectId, worker.id],
  );
  const { view, error } = useConversation(connect);
  const {
    draft,
    store,
    busy,
    error: sendError,
    storageError,
  } = useDraft(workerDraftKey(projectId, worker.id));
  const [showTranscript, setShowTranscript] = useState(false);
  const report =
    worker.status === "running" || worker.status === "stopping" ? undefined : worker.report;

  return (
    <div className="pane worker-execution">
      <ErrorLine message={sendError || storageError || error} />
      <WorkerTasks
        key={`${projectId}:${worker.id}`}
        projectId={projectId}
        workerId={worker.id}
        workerActive={worker.status === "running" || worker.status === "stopping"}
      />
      {report && (
        <nav className="worker-views" aria-label={t("Worker views")}>
          <button
            type="button"
            className="tab"
            aria-pressed={!showTranscript}
            onClick={() => setShowTranscript(false)}
          >
            {t("Report")}
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={showTranscript}
            onClick={() => setShowTranscript(true)}
          >
            {t("Transcript")}
          </button>
        </nav>
      )}
      {report && !showTranscript ? (
        <div className="worker-report scroll">
          <Markdown source={report} />
          <button type="button" className="transcript-action mt-2" onClick={() => quote(report)}>
            {t("Quote")}
          </button>
        </div>
      ) : (
        <Transcript
          key={view?.conversation.id}
          projectId={projectId}
          view={view}
          quote={quote}
          empty={t("No worker messages.")}
          loadEarlier={async (before) => {
            const result = await api.listWorkerEntries(projectId, worker.id, {
              maxEntryId: before - 1,
              order: "descending",
              limit: 60,
            });
            return { entries: [...result.entries].reverse() };
          }}
        />
      )}
      {worker.status !== "stopping" && (
        <form
          className="worker-composer"
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.text.trim()) {
              void store.send((submitted) =>
                api.messageWorker(projectId, worker.id, { content: submitted.text.trim() }),
              );
            }
          }}
        >
          <input
            type="text"
            name="workerMessage"
            className="input grow"
            value={draft.text}
            readOnly={busy}
            placeholder={t("Message worker…")}
            aria-label={t("Message worker")}
            onChange={(event) => {
              const text = event.target.value;
              store.change((current) => ({ ...current, text }));
            }}
          />
          <button
            type="submit"
            className="icon primary"
            aria-label={t("Send message to worker")}
            disabled={busy || !draft.text.trim()}
          >
            <ArrowUp />
          </button>
        </form>
      )}
    </div>
  );
}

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
  const [doneOpen, setDoneOpen] = useState<boolean>();
  const titleInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (creating) titleInput.current?.focus({ preventScroll: true });
  }, [creating]);
  const action = useAction();
  const workerMap = new Map(workers.map((item) => [item.id, item]));
  const linkedWorkers = new Set(tickets.map((ticket) => ticket.workerId));
  const ordered = [...tickets].sort((a, b) => b.updatedAt - a.updatedAt);
  const openTickets = ordered.filter((ticket) => ticket.status === "open");
  const doneTickets = ordered.filter((ticket) => ticket.status === "done");
  const orphanWorkers = workers.filter((worker) => !linkedWorkers.has(worker.id));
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
          onClick={() => setCreating(!creating)}
        >
          <Plus />
        </button>
      </div>
      {creating && (
        <form
          className="ticket-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!title.trim()) return;
            void action.run(async () => {
              await api.createTicket(projectId, { title: title.trim(), body: body || undefined });
              showToast("Ticket created");
              setTitle("");
              setBody("");
              setCreating(false);
            });
          }}
        >
          <input
            ref={titleInput}
            name="ticketTitle"
            aria-label={t("Ticket title")}
            placeholder={t("Title")}
            required
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <textarea
            name="ticketDescription"
            aria-label={t("Ticket description")}
            placeholder={t("Description (optional)")}
            rows={2}
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
          <button type="submit" className="primary" disabled={!title.trim() || action.busy}>
            {t("Create ticket")}
          </button>
        </form>
      )}
      <ErrorLine message={action.error} />
      {!ordered.length && !orphanWorkers.length && <Empty>{t("No tickets yet.")}</Empty>}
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

const memoryKinds = {
  user: "User",
  assistant: "Assistant",
  tool: "Tool",
} as const satisfies Record<MemoryLeafKind, string>;

function MemoryNode({
  node,
  projectId,
  active,
}: {
  node: MemoryForestNode;
  projectId: string;
  active: ReadonlySet<string>;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const load = useCallback(
    (signal: AbortSignal) =>
      open ? api.getProjectMemorySpan(projectId, node.label, signal) : Promise.resolve(undefined),
    [open, projectId, node.label],
  );
  const result = useQuery(load);
  return (
    <details className="memory-node" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {node.label}
        <span className="status">
          {node.leafKind ? t(memoryKinds[node.leafKind]) : t("{count} leaves", { count: node.n })}
        </span>
        {active.has(node.label) && <span className="status text-accent">{t("Active view")}</span>}
      </summary>
      {open && (
        <>
          <ErrorLine message={result.error} />
          <Markdown source={result.data?.span.fullText ?? node.text} />
          {result.data?.children?.map((child) => (
            <MemoryNode key={child.label} node={child} projectId={projectId} active={active} />
          ))}
        </>
      )}
    </details>
  );
}

function MemoryHits({ projectId, query }: { projectId: string; query: string }) {
  const { t, locale } = useI18n();
  const [result, setResult] = useState<{ hits?: MemorySearchHit[]; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void api.searchProjectMemory(projectId, query, undefined, controller.signal).then(
        ({ hits }) => {
          if (!controller.signal.aborted) setResult({ hits });
        },
        (error) => {
          if (!controller.signal.aborted) setResult({ error: errorMessage(error) });
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [projectId, query]);
  const formatDate = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return (
    <>
      <ErrorLine message={result.error} />
      {!result.hits && !result.error && <Empty>{t("Loading…")}</Empty>}
      {result.hits?.length === 0 && <Empty>{t("No memory matches.")}</Empty>}
      {result.hits?.map((hit) => (
        <article className="border-b border-line px-2 py-2.5 last:border-0" key={hit.id}>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted">
            <span>
              {memorySearchLabel(hit.id)} · {t(memoryKinds[hit.kind])}
            </span>
            <time dateTime={new Date(hit.at).toISOString()}>{formatDate.format(hit.at)}</time>
          </div>
          <p className="whitespace-pre-wrap wrap-anywhere">{hit.snippet}</p>
        </article>
      ))}
    </>
  );
}

function Memory({ projectId }: { projectId: string }) {
  const { t, locale } = useI18n();
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"active" | "forest">();
  const load = useCallback(
    (signal: AbortSignal) => api.getProjectMemoryForest(projectId, signal),
    [projectId],
  );
  const { data, error } = useQuery(load, revision);
  const selectedView = view ?? (data ? defaultMemoryView(data) : "forest");
  const activeSpans = new Set(
    selectedView === "forest" ? data?.activeView.map(({ label }) => label) : [],
  );
  const nodes = selectedView === "active" ? data?.activeView : data?.roots;
  const formatTokens = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  });
  return (
    <section className="pane" aria-label={t("Memory forest")}>
      <header className="panel-tools">
        {data && (
          <div className="flex min-w-0 grow items-center gap-x-2 text-xs text-muted tabular-nums">
            <span
              className={data.dreamer.failing ? "shrink-0 text-[var(--ev-danger)]" : "shrink-0"}
              title={data.dreamer.lastError ?? data.dreamer.reason}
            >
              {t(
                data.dreamer.failing
                  ? "Dreamer failing"
                  : data.dreamer.inFlight
                    ? "Dreaming"
                    : "Dreamer idle",
              )}
            </span>
            <span
              className="truncate"
              title={t("{leaves} leaves · {pending} pending", {
                leaves: data.leafCount,
                pending: data.pendingMerges,
              })}
            >
              {t("{leaves} leaves · {pending} pending", {
                leaves: data.leafCount,
                pending: data.pendingMerges,
              })}
            </span>
            <span className="ml-auto shrink-0">
              {t("View {view} / {context}", {
                view: formatTokens.format(data.budget.viewMaxTokens),
                context: formatTokens.format(data.budget.effectiveTokens),
              })}
            </span>
          </div>
        )}
        <button
          type="button"
          className="icon ml-auto"
          aria-label={t("Refresh memory")}
          title={t("Refresh memory")}
          onClick={() => setRevision(revision + 1)}
        >
          <RefreshCw />
        </button>
      </header>
      <div className="panel-tools search">
        <Search />
        <input
          type="search"
          name="projectMemorySearch"
          aria-label={t("Search memory")}
          placeholder={t("Search memory…")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="panel-tools">
        <fieldset
          className="segments"
          aria-label={t("Memory view")}
          disabled={Boolean(query.trim())}
        >
          <button
            type="button"
            className="tab"
            aria-pressed={selectedView === "active"}
            onClick={() => setView("active")}
          >
            {t("Active view")}
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={selectedView === "forest"}
            onClick={() => setView("forest")}
          >
            {t("Full forest")}
          </button>
        </fieldset>
      </div>
      <div className="scroll px-3 py-2">
        <ErrorLine message={error} />
        {query.trim() ? (
          <MemoryHits key={query.trim()} projectId={projectId} query={query.trim()} />
        ) : (
          <>
            {!data && !error && <Empty>{t("Loading…")}</Empty>}
            {nodes?.length === 0 && (
              <Empty>
                {t(selectedView === "active" ? "No active memory spans." : "No memory yet.")}
              </Empty>
            )}
            {nodes?.map((node) => (
              <MemoryNode key={node.label} node={node} projectId={projectId} active={activeSpans} />
            ))}
          </>
        )}
      </div>
    </section>
  );
}

export function Inspector({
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
        <Documents
          project={project}
          notes={notes}
          documents={documents}
          setDocuments={setDocuments}
        />
      </div>
      {tab === "board" && (
        <div className="pane" hidden={detailDocked}>
          <Board
            projectId={project.id}
            tickets={tickets}
            workers={workers}
            selection={selection}
            open={openBoardItem}
            creating={creatingTicket}
            setCreating={setCreatingTicket}
          />
        </div>
      )}
      {tab === "memory" && <Memory projectId={project.id} />}
    </aside>
  );
}
