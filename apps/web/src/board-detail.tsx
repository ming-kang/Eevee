import type { ModelChoice, Ticket, Worker } from "@eevee/protocol";
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Maximize2,
  Minimize2,
  Square,
  Trash2,
} from "lucide-react";
import { type ReactNode, useCallback, useId, useLayoutEffect, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { TicketToggle, WorkerStatus } from "./board-shared.tsx";
import { Transcript, useConversation } from "./conversation.tsx";
import { workerDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { thinkingLevelLabel } from "./model-picker-core.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { showToast } from "./toast.tsx";
import { ConfirmDialog, Empty, ErrorLine } from "./ui.tsx";
import { useDraft } from "./use-draft.ts";
import { WorkerTasks } from "./worker-tasks.tsx";

function modelLabel(model: ModelChoice, full = false) {
  return [
    full ? `${model.provider}/${model.modelId}` : model.modelId,
    model.thinkingLevel && thinkingLevelLabel(model.thinkingLevel),
  ]
    .filter(Boolean)
    .join(" · ");
}

function WorkerProfile({ worker }: { worker: Worker }) {
  const { data } = useQuery(api.getModelProfiles, 0, true, {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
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
  const { data, error } = useQuery(api.getModelProfiles, 0, true, {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
  const { data: settings } = useQuery(api.getSettings, 0, true, {
    cacheKey: "settings",
    staleTimeMs: 30_000,
  });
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

function WorkerComposer({ projectId, workerId }: { projectId: string; workerId: string }) {
  const { t } = useI18n();
  const { draft, store, busy, error, storageError } = useDraft(workerDraftKey(projectId, workerId));
  return (
    <>
      <ErrorLine message={error || storageError} />
      <form
        className="worker-composer"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.text.trim()) {
            void store.send((submitted) =>
              api.messageWorker(projectId, workerId, { content: submitted.text.trim() }),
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
    </>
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
  const [showTranscript, setShowTranscript] = useState(false);
  const report =
    worker.status === "running" || worker.status === "stopping" ? undefined : worker.report;
  const connect = useCallback(
    (signal: AbortSignal) => api.streamWorker(projectId, worker.id, { signal }),
    [projectId, worker.id],
  );
  const { view, error } = useConversation(connect, !report || showTranscript);
  const loadEarlier = useCallback(
    async (before: number) => {
      const result = await api.listWorkerEntries(projectId, worker.id, {
        maxEntryId: before - 1,
        order: "descending",
        limit: 60,
      });
      return { entries: [...result.entries].reverse() };
    },
    [projectId, worker.id],
  );

  return (
    <div className="pane worker-execution">
      <ErrorLine message={error} />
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
          loadEarlier={loadEarlier}
        />
      )}
      {worker.status !== "stopping" && (
        <WorkerComposer projectId={projectId} workerId={worker.id} />
      )}
    </div>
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
