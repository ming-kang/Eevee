import type { ModelChoice, Ticket } from "@eevee/protocol";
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
import { type ReactNode, useCallback, useId, useLayoutEffect, useMemo, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { TicketStatusChip, TicketToggle } from "./board-shared.tsx";
import { Transcript, useConversation } from "./conversation.tsx";
import { ticketDraftKey } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { thinkingLevelLabel } from "./model-picker-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { showToast } from "./toast.tsx";
import { ConfirmDialog, Empty, ErrorLine } from "./ui.tsx";
import { useDraft } from "./use-draft.ts";
import { RunTasks } from "./worker-tasks.tsx";

function modelLabel(model: ModelChoice, full = false) {
  return [
    full ? `${model.provider}/${model.modelId}` : model.modelId,
    model.thinkingLevel && thinkingLevelLabel(model.thinkingLevel),
  ]
    .filter(Boolean)
    .join(" · ");
}

function RunProfile({ ticket }: { ticket: Ticket }) {
  const { data } = useQuery(api.getModelProfiles, 0, true, {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
  const { t } = useI18n();
  const run = ticket.run;
  const label = run?.profile ?? run?.model?.modelId;
  if (!label) return null;
  const profile = data?.profiles.find(({ id }) => id === run?.profile);
  const title = [label, profile?.description, run?.model && modelLabel(run.model, true)]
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

function TicketComposer({ projectId, ticket }: { projectId: string; ticket: Ticket }) {
  const { t } = useI18n();
  const { draft, store, busy, error, storageError } = useDraft(
    ticketDraftKey(projectId, ticket.id),
  );
  const label = t(ticket.run ? "Send to ticket" : "Send ticket");
  return (
    <>
      <ErrorLine message={error || storageError} />
      <form
        className="worker-composer"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.text.trim()) {
            void store.send((submitted) =>
              api.sendTicket(projectId, ticket.id, { content: submitted.text.trim() }),
            );
          }
        }}
      >
        <input
          type="text"
          name="ticketMessage"
          className="input grow"
          value={draft.text}
          readOnly={busy}
          placeholder={t(ticket.run ? "Message ticket…" : "Instructions to start…")}
          aria-label={label}
          onChange={(event) => {
            const text = event.target.value;
            store.change((current) => ({ ...current, text }));
          }}
        />
        <button
          type="submit"
          className="icon primary"
          aria-label={label}
          title={label}
          disabled={busy || !draft.text.trim()}
        >
          <ArrowUp />
        </button>
      </form>
    </>
  );
}

function TicketTodos({
  projectId,
  ticket,
  action,
}: {
  projectId: string;
  ticket: Ticket;
  action: ReturnType<typeof useAction>;
}) {
  const { t } = useI18n();
  if (!ticket.todos.length) return null;
  return (
    <ul className="ticket-todos" aria-label={t("To-dos")}>
      {ticket.todos.map((todo) => (
        <li key={todo.id}>
          <label>
            <input
              type="checkbox"
              checked={todo.done}
              disabled={action.busy}
              onChange={(event) => {
                const done = event.target.checked;
                void action.run(async () => {
                  await api.updateTicket(projectId, ticket.id, {
                    todos: ticket.todos.map((item) =>
                      item.id === todo.id ? { ...item, done } : item,
                    ),
                    expectedRevision: ticket.revision,
                  });
                });
              }}
            />
            <span>{todo.text}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

function TicketRun({
  projectId,
  ticket,
  quote,
}: {
  projectId: string;
  ticket: Ticket;
  quote: (text: string) => void;
}) {
  const { t } = useI18n();
  const [showTranscript, setShowTranscript] = useState(false);
  const active = ticket.status === "running" || ticket.status === "stopping";
  const report = active ? undefined : ticket.report?.text;
  const connect = useCallback(
    (signal: AbortSignal) => api.streamTicketRun(projectId, ticket.id, { signal }),
    [projectId, ticket.id],
  );
  const { view, error } = useConversation(connect, !report || showTranscript);
  const loadEarlier = useCallback(
    async (before: number) => {
      const result = await api.listTicketRunEntries(projectId, ticket.id, {
        maxEntryId: before - 1,
        order: "descending",
        limit: 60,
      });
      return { entries: [...result.entries].reverse() };
    },
    [projectId, ticket.id],
  );
  const owner = useMemo(() => ({ kind: "ticket" as const, ticketId: ticket.id }), [ticket.id]);

  return (
    <div className="pane worker-execution">
      <ErrorLine message={error} />
      <RunTasks
        key={`${projectId}:${ticket.id}`}
        projectId={projectId}
        owner={owner}
        active={active}
      />
      {report && (
        <nav className="worker-views" aria-label={t("Run views")}>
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
            {t("Run")}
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
          empty={t("No run messages yet.")}
          loadEarlier={loadEarlier}
        />
      )}
    </div>
  );
}

export function BoardDetail({
  projectId,
  ticket,
  expanded,
  inactive,
  start,
  close,
  togglePlacement,
  quote,
}: {
  projectId: string;
  ticket: Ticket;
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
  const [contextOpen, setContextOpen] = useState<boolean>();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const body = ticket.body;
  const hasRun = ticket.run !== undefined;
  const showContext = contextOpen ?? !hasRun;
  const active = ticket.status === "running" || ticket.status === "stopping";
  const failure = ticket.run?.failure;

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
        <TicketStatusChip status={ticket.status} />
        {hasRun ? (
          <RunProfile ticket={ticket} />
        ) : (
          <TicketProfilePicker
            key={ticket.id}
            projectId={projectId}
            ticket={ticket}
            action={action}
          />
        )}
        {!active && (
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
        {confirmingDelete && (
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
        {ticket.status === "running" && (
          <button
            type="button"
            className="icon"
            aria-label={t("Stop ticket")}
            title={t("Stop ticket")}
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                await api.updateTicket(projectId, ticket.id, { status: "stopped" });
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
        <TicketToggle ticket={ticket} projectId={projectId} action={action} />
        <h2>{ticket.title}</h2>
      </div>
      <ErrorLine message={action.error || failure?.detail || failure?.reason} />
      <div className={hasRun ? "board-context board-context-linked" : "board-context scroll"}>
        {body &&
          (hasRun ? (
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
        <TicketTodos projectId={projectId} ticket={ticket} action={action} />
        {ticket.progress?.trim() && <div className="ticket-banner">{ticket.progress}</div>}
        {!hasRun && !body && !ticket.todos.length && !ticket.progress?.trim() && (
          <Empty>{t("No details.")}</Empty>
        )}
      </div>
      {hasRun && (
        <PanelBoundary resetKeys={[projectId, ticket.id]}>
          <TicketRun key={ticket.id} projectId={projectId} ticket={ticket} quote={quote} />
        </PanelBoundary>
      )}
      {ticket.status !== "stopping" && <TicketComposer projectId={projectId} ticket={ticket} />}
    </section>
  );
}
