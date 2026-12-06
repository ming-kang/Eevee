import type { MemoryForestNode, Note, ProjectSummary, Worker } from "@eevee/protocol";
import { ArrowLeft, FileText, GitFork, RefreshCw, Square, Workflow } from "lucide-react";
import { useCallback, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { Documents } from "./documents.tsx";
import { Markdown } from "./markdown.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const tabs = [
  ["document", "Documents", FileText],
  ["workers", "Workers", Workflow],
  ["memory", "Memory", GitFork],
] as const;
type Tab = (typeof tabs)[number][0];

function WorkerDetail({
  projectId,
  worker,
  close,
}: {
  projectId: string;
  worker: Worker;
  close: () => void;
}) {
  const connect = useCallback(
    (signal: AbortSignal) => api.streamWorker(projectId, worker.id, { signal }),
    [projectId, worker.id],
  );
  const { view, error } = useConversation(connect);
  const action = useAction();
  const [showTranscript, setShowTranscript] = useState(false);
  return (
    <section className="pane worker-detail" aria-label="Worker transcript">
      <header className="panel-tools">
        <button type="button" className="icon" aria-label="Back to workers" onClick={close}>
          <ArrowLeft />
        </button>
        <h2 className="truncate grow">{worker.description || worker.id}</h2>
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
    </section>
  );
}

function Workers({ projectId, workers }: { projectId: string; workers: Worker[] }) {
  const [selected, setSelected] = useState("");
  const worker = workers.find((item) => item.id === selected);
  if (worker)
    return (
      <WorkerDetail
        key={worker.id}
        projectId={projectId}
        worker={worker}
        close={() => setSelected("")}
      />
    );
  return (
    <section className="scroll inset" aria-label="Workers">
      {!workers.length && <Empty>No workers yet.</Empty>}
      {workers.map((item) => (
        <button
          type="button"
          className="row worker-row"
          key={item.id}
          onClick={() => setSelected(item.id)}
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
  workers,
  tab,
  setTab,
}: {
  project: ProjectSummary;
  note?: Note;
  closeNote: () => void;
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
      {tab === "workers" && <Workers projectId={project.id} workers={workers} />}
      {tab === "memory" && <Memory projectId={project.id} />}
    </aside>
  );
}
