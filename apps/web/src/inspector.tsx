import type { MemoryForestNode, Note, ProjectSummary, Ticket, Worker } from "@eevee/protocol";
import {
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  Circle,
  FileText,
  GitFork,
  KanbanSquare,
  RefreshCw,
  Square,
  Workflow,
} from "lucide-react";
import { useCallback, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { Documents } from "./documents.tsx";
import { Markdown } from "./markdown.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const tabs = [
  ["document", "Documents", FileText],
  ["board", "Board", KanbanSquare],
  ["memory", "Memory", GitFork],
] as const;
type Tab = (typeof tabs)[number][0];

function WorkerDetail({
  projectId,
  worker,
  ticket,
  close,
}: {
  projectId: string;
  worker: Worker;
  ticket?: Ticket;
  close: () => void;
}) {
  const connect = useCallback(
    (signal: AbortSignal) => api.streamWorker(projectId, worker.id, { signal }),
    [projectId, worker.id],
  );
  const { view, error } = useConversation(connect);
  const action = useAction();
  const [showTranscript, setShowTranscript] = useState(false);
  const [draft, setDraft] = useState("");

  async function send() {
    const content = draft.trim();
    if (!content) return;
    await action.run(async () => {
      await api.messageWorker(projectId, worker.id, { content });
      setDraft("");
    });
  }

  return (
    <section className="pane worker-detail" aria-label="Worker transcript">
      <header className="panel-tools">
        <button type="button" className="icon" aria-label="Back to board" onClick={close}>
          <ArrowLeft />
        </button>
        <h2 className="truncate grow">{ticket?.title || worker.description || worker.id}</h2>
        <span className="status" data-status={worker.status}>
          <span className="ev-dot" aria-hidden="true" />
          {worker.status}
        </span>
        {(worker.status === "running" || worker.status === "stopping") && (
          <button
            type="button"
            className="icon"
            aria-label="Stop worker"
            disabled={action.busy || worker.status === "stopping"}
            onClick={() =>
              void action.run(async () => {
                await api.stopWorker(projectId, worker.id);
              })
            }
          >
            <Square />
          </button>
        )}
      </header>
      <ErrorLine
        message={action.error || worker.failure?.detail || worker.failure?.reason || error}
      />
      {ticket?.progress && <div className="ticket-banner">{ticket.progress}</div>}
      {worker.report && (
        <nav className="panel-tools worker-views" aria-label="Worker views">
          <button
            type="button"
            className="tab"
            aria-pressed={!showTranscript}
            onClick={() => setShowTranscript(false)}
          >
            Report
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={showTranscript}
            onClick={() => setShowTranscript(true)}
          >
            Transcript
          </button>
        </nav>
      )}
      {worker.report && !showTranscript ? (
        <div className="report scroll">
          <Markdown source={worker.report} />
        </div>
      ) : (
        <Transcript
          key={view?.conversation.id}
          view={view}
          empty="No worker messages."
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
            void send();
          }}
        >
          <input
            type="text"
            className="input grow"
            value={draft}
            disabled={action.busy}
            placeholder="Message worker…"
            aria-label="Message worker"
            onChange={(event) => setDraft(event.target.value)}
          />
          <button
            type="submit"
            className="icon primary"
            aria-label="Send message to worker"
            disabled={action.busy || !draft.trim()}
          >
            <ArrowUp />
          </button>
        </form>
      )}
    </section>
  );
}

function TicketDetail({
  projectId,
  ticket,
  close,
}: {
  projectId: string;
  ticket: Ticket;
  close: () => void;
}) {
  const action = useAction();
  const nextStatus = ticket.status === "done" ? "open" : "done";
  return (
    <section className="pane worker-detail" aria-label="Ticket detail">
      <header className="panel-tools">
        <button type="button" className="icon" aria-label="Back to board" onClick={close}>
          <ArrowLeft />
        </button>
        <h2 className="truncate grow">{ticket.title}</h2>
        <button
          type="button"
          className="button"
          disabled={action.busy}
          onClick={() =>
            void action.run(async () => {
              await api.updateTicket(projectId, ticket.id, { status: nextStatus });
            })
          }
        >
          {ticket.status === "done" ? "Reopen" : "Done"}
        </button>
      </header>
      <ErrorLine message={action.error} />
      {ticket.progress && <div className="ticket-banner">{ticket.progress}</div>}
      <div className="report scroll">
        {ticket.body ? <Markdown source={ticket.body} /> : <Empty>No details.</Empty>}
      </div>
    </section>
  );
}

function Board({
  projectId,
  tickets,
  workers,
}: {
  projectId: string;
  tickets: Ticket[];
  workers: Worker[];
}) {
  const [selectedWorkerId, setSelectedWorkerId] = useState("");
  const [selectedTicketId, setSelectedTicketId] = useState("");
  const action = useAction();
  const workerMap = new Map(workers.map((item) => [item.id, item]));
  const ticketMap = new Map(tickets.map((item) => [item.id, item]));

  const selectedWorker = workers.find((item) => item.id === selectedWorkerId);
  if (selectedWorker) {
    return (
      <WorkerDetail
        key={selectedWorker.id}
        projectId={projectId}
        worker={selectedWorker}
        ticket={selectedWorker.ticketId ? ticketMap.get(selectedWorker.ticketId) : undefined}
        close={() => setSelectedWorkerId("")}
      />
    );
  }

  const selectedTicket = tickets.find((item) => item.id === selectedTicketId);
  if (selectedTicket) {
    return (
      <TicketDetail
        key={selectedTicket.id}
        projectId={projectId}
        ticket={selectedTicket}
        close={() => setSelectedTicketId("")}
      />
    );
  }

  const orderedTickets = [...tickets].sort((a, b) => {
    if (a.status !== b.status) return a.status === "open" ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
  const orphanWorkers = workers.filter((item) => !item.ticketId || !ticketMap.has(item.ticketId));

  return (
    <section className="scroll inset" aria-label="Board">
      <ErrorLine message={action.error} />
      {!orderedTickets.length && !orphanWorkers.length && <Empty>No tickets yet.</Empty>}
      {orderedTickets.map((ticket) => {
        const linked = ticket.workerId ? workerMap.get(ticket.workerId) : undefined;
        const preview = ticket.progress || ticket.body;
        return (
          <article className="ticket-card" data-status={ticket.status} key={ticket.id}>
            <div className="ticket-head">
              <button
                type="button"
                className="icon ticket-toggle"
                aria-label={ticket.status === "done" ? "Reopen ticket" : "Mark ticket done"}
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await api.updateTicket(projectId, ticket.id, {
                      status: ticket.status === "done" ? "open" : "done",
                    });
                  })
                }
              >
                {ticket.status === "done" ? <CheckCircle2 /> : <Circle />}
              </button>
              <button
                type="button"
                className="ticket-open grow"
                onClick={() => {
                  if (linked) setSelectedWorkerId(linked.id);
                  else setSelectedTicketId(ticket.id);
                }}
              >
                <span className="ticket-title truncate">{ticket.title}</span>
                {linked && (
                  <span className="status" data-status={linked.status}>
                    <span className="ev-dot" aria-hidden="true" />
                    {linked.status}
                  </span>
                )}
              </button>
            </div>
            {preview && <p className="ticket-progress">{preview}</p>}
          </article>
        );
      })}
      {orphanWorkers.map((item) => (
        <button
          type="button"
          className="row worker-row"
          key={item.id}
          onClick={() => setSelectedWorkerId(item.id)}
        >
          <Workflow />
          <span className="grow truncate">{item.description || item.id}</span>
          <span className="status" data-status={item.status}>
            <span className="ev-dot" aria-hidden="true" />
            {item.status}
          </span>
        </button>
      ))}
    </section>
  );
}

function MemoryNode({ node, projectId }: { node: MemoryForestNode; projectId: string }) {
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
        {node.label} <span className="status">{node.leafKind ?? `${node.n} leaves`}</span>
      </summary>
      {open && (
        <>
          <ErrorLine message={result.error} />
          <Markdown source={result.data?.span.fullText ?? node.text} />
          {result.data?.children?.map((child) => (
            <MemoryNode key={child.label} node={child} projectId={projectId} />
          ))}
        </>
      )}
    </details>
  );
}

function Memory({ projectId }: { projectId: string }) {
  const [revision, setRevision] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => api.getProjectMemoryForest(projectId, signal),
    [projectId],
  );
  const { data, error } = useQuery(load, revision);
  return (
    <section className="pane" aria-label="Memory forest">
      <header className="panel-tools">
        <h2 className="grow">Dreamer</h2>
        {data && (
          <span className="status">
            {data.dreamer.failing
              ? "Failed"
              : data.dreamer.inFlight
                ? "Running"
                : data.dreamer.active
                  ? "Idle"
                  : "Inactive"}
          </span>
        )}
        <button
          type="button"
          className="icon"
          aria-label="Refresh memory"
          onClick={() => setRevision(revision + 1)}
        >
          <RefreshCw />
        </button>
      </header>
      <div className="scroll inset">
        <ErrorLine message={error || data?.dreamer.lastError} />
        {!data && !error && <Empty>Loading…</Empty>}
        {data && !data.roots.length && <Empty>No memory yet.</Empty>}
        {data?.roots.map((node) => (
          <MemoryNode key={node.label} node={node} projectId={projectId} />
        ))}
      </div>
    </section>
  );
}

export function Inspector({
  project,
  note,
  closeNote,
  tickets,
  workers,
  tab,
  setTab,
}: {
  project: ProjectSummary;
  note?: Note;
  closeNote: () => void;
  tickets: Ticket[];
  workers: Worker[];
  tab: Tab;
  setTab: (tab: Tab) => void;
}) {
  return (
    <aside className="inspector pane" aria-label="Inspector">
      <nav className="bar tabs" aria-label="Inspector views">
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
              {label}
            </button>
          ))}
        </div>
      </nav>
      <div className="pane" hidden={tab !== "document"}>
        <Documents project={project} note={note} closeNote={closeNote} />
      </div>
      {tab === "board" && <Board projectId={project.id} tickets={tickets} workers={workers} />}
      {tab === "memory" && <Memory projectId={project.id} />}
    </aside>
  );
}
