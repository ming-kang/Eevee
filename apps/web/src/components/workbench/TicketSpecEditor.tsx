import {
  AddIcon,
  ArrowDownwardIcon,
  ArrowUpwardIcon,
  CheckIcon,
  ChevronRightIcon,
  ContentCopyIcon,
  DeleteIcon,
  EditIcon,
  RefreshIcon,
  VisibilityIcon,
  WarningIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton } from "@earendil-works/elanor-react";
import {
  availableTicketActions,
  type ProjectId,
  type TicketId,
  type TicketRecord,
  type TicketTodoStatus,
  type TicketView,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { createSerialSaver, type SyncStatus } from "../../lib/auto-save.ts";
import { compactMiddlePath } from "../../lib/composer-suggestions.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { copyToClipboard } from "../../lib/markdown-utils.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import {
  buildEditTicketRequest,
  createNewEditableTodo,
  draftFromTicket,
  isRevisionConflictError,
  moveEditableTodo,
  nextTodoStatus,
  type TicketEditDraft,
} from "../../lib/ticket-editor.ts";
import { showToast } from "../../lib/toasts.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { Markdown } from "../Markdown.tsx";
import { SyncStatusBadge } from "../SyncStatusBadge.tsx";

const TEXT_AUTOSAVE_DELAY_MS = 650;

function TodoStatusButton({
  status,
  disabled,
  onClick,
}: {
  readonly status: TicketTodoStatus;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const { t } = useI18n();
  const label =
    status === "completed"
      ? t("ticket.todo.completed")
      : status === "in_progress"
        ? t("ticket.todo.inProgress")
        : t("ticket.todo.pending");

  return (
    <EvTooltip content={label} side="top">
      <button
        type="button"
        className="ev-todo-status-btn"
        data-status={status}
        disabled={disabled}
        aria-label={label}
        onClick={onClick}
      >
        {status === "completed" ? (
          <CheckIcon width={12} height={12} />
        ) : status === "in_progress" ? (
          <span className="ev-todo-progress-dot" />
        ) : null}
      </button>
    </EvTooltip>
  );
}

function TicketPropertiesSection({
  ticket,
  onInspectTicket,
}: {
  readonly ticket: TicketRecord;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [copiedCwd, setCopiedCwd] = useState(false);

  const modelLabel = ticket.execution?.model
    ? `${ticket.execution.model.provider}/${ticket.execution.model.modelId}${
        ticket.execution.model.thinkingLevel ? ` (${ticket.execution.model.thinkingLevel})` : ""
      }`
    : ticket.execution?.profile;
  const cwd = ticket.execution?.cwd;

  const handleCopyCwd = async () => {
    if (!cwd) return;
    const ok = await copyToClipboard(cwd);
    if (!ok) return;
    setCopiedCwd(true);
    showToast(t("transcript.copied"));
    window.setTimeout(() => setCopiedCwd(false), 1200);
  };

  return (
    <div className="ev-spec-props">
      <button
        type="button"
        className="ev-spec-props-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronRightIcon
          width={14}
          height={14}
          className={`ev-spec-props-chev${open ? " open" : ""}`}
        />
        <span className="ev-nav-section-title">{t("ticket.props.title")}</span>
      </button>

      {open && (
        <dl className="ev-spec-props-grid">
          <dt>{t("ticket.props.id")}</dt>
          <dd className="ev-mono">{ticket.id}</dd>

          {modelLabel && (
            <>
              <dt>{t("ticket.props.model")}</dt>
              <dd className="ev-mono ev-truncate">{modelLabel}</dd>
            </>
          )}

          {cwd && (
            <>
              <dt>{t("ticket.props.cwd")}</dt>
              <dd className="ev-spec-props-cwd">
                <EvTooltip content={cwd} side="top">
                  <span className="ev-mono ev-truncate">{compactMiddlePath(cwd, 34)}</span>
                </EvTooltip>
                <button
                  type="button"
                  className="ev-spec-copy-btn"
                  aria-label={t("ticket.props.copyCwd")}
                  onClick={() => void handleCopyCwd()}
                >
                  {copiedCwd ? (
                    <CheckIcon width={12} height={12} />
                  ) : (
                    <ContentCopyIcon width={12} height={12} />
                  )}
                </button>
              </dd>
            </>
          )}

          {ticket.sourceTicketId && (
            <>
              <dt>{t("ticket.props.source")}</dt>
              <dd>
                {onInspectTicket ? (
                  <button
                    type="button"
                    className="ev-ticket-mention-pill"
                    onClick={() => onInspectTicket(ticket.sourceTicketId as TicketId)}
                  >
                    @{ticket.sourceTicketId}
                  </button>
                ) : (
                  <span className="ev-mono">@{ticket.sourceTicketId}</span>
                )}
              </dd>
            </>
          )}

          <dt>{t("ticket.props.updated")}</dt>
          <dd className="ev-num">
            {formatRelativeTime(ticket.updatedAt)} · r{ticket.revision}
          </dd>
        </dl>
      )}
    </div>
  );
}

export function TicketSpecEditor({
  projectId,
  ticketView,
  compact = false,
  onTicketUpdated,
  onRequestRefresh,
  onInspectTicket,
  onSaveStatusChange,
  shortcutId,
}: {
  readonly projectId: ProjectId;
  readonly ticketView: TicketView;
  readonly compact?: boolean;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onRequestRefresh?: () => Promise<void>;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onSaveStatusChange?: (status: {
    readonly dirty: boolean;
    readonly saving: boolean;
    readonly save: () => Promise<boolean>;
  }) => void;
  readonly shortcutId?: string;
}) {
  const { t } = useI18n();
  const { ticket } = ticketView;
  const canEdit = availableTicketActions(ticketView).includes("edit");

  const defaultBodyMode = useCallback(
    (rec: TicketRecord, editable: boolean): "edit" | "preview" => {
      if (!editable) return "preview";
      return rec.body.trim().length > 0 && compact ? "preview" : "edit";
    },
    [compact],
  );

  const [baseTicket, setBaseTicket] = useState(ticket);
  const [draft, setDraft] = useState<TicketEditDraft>(() => draftFromTicket(ticket));
  const [bodyMode, setBodyMode] = useState<"edit" | "preview">(() =>
    defaultBodyMode(ticket, canEdit),
  );
  const [newTodoText, setNewTodoText] = useState("");
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");
  const [error, setError] = useState<string | undefined>(undefined);
  const [conflictRevision, setConflictRevision] = useState<number | undefined>(undefined);

  const pendingRequest = useMemo(
    () => buildEditTicketRequest(baseTicket, draft, baseTicket.revision),
    [baseTicket, draft],
  );
  const dirty = pendingRequest !== null;

  const baseTicketRef = useRef(baseTicket);
  baseTicketRef.current = baseTicket;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const conflictRef = useRef(conflictRevision);
  conflictRef.current = conflictRevision;
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const latestTicketRef = useRef(ticket);
  latestTicketRef.current = ticket;
  const onTicketUpdatedRef = useRef(onTicketUpdated);
  onTicketUpdatedRef.current = onTicketUpdated;
  const onRequestRefreshRef = useRef(onRequestRefresh);
  onRequestRefreshRef.current = onRequestRefresh;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  const saverRef = useRef<ReturnType<
    typeof createSerialSaver<TicketEditDraft, TicketView | null>
  > | null>(null);
  if (saverRef.current === null) {
    saverRef.current = createSerialSaver<TicketEditDraft, TicketView | null>({
      merge: (_prev, next) => next,
      save: async (snapshot) => {
        if (!canEditRef.current || conflictRef.current !== undefined) return null;
        const base = baseTicketRef.current;
        if (!snapshot.title.trim()) return null;
        const req = buildEditTicketRequest(base, snapshot, base.revision);
        if (!req) return null;
        const res = await api.editTicket(projectId, base.id, req);
        return res.ticket;
      },
      onSuccess: (updated, savedSnapshot) => {
        if (!updated) return;
        setError(undefined);
        setConflictRevision(undefined);
        setBaseTicket(updated.ticket);
        baseTicketRef.current = updated.ticket;
        // Preserve any newer edits typed while the save was in flight.
        if (draftRef.current === savedSnapshot) {
          const synced = draftFromTicket(updated.ticket);
          setDraft(synced);
          draftRef.current = synced;
        }
        onTicketUpdatedRef.current(updated);
      },
      onError: (err) => {
        if (isRevisionConflictError(err)) {
          const latest = latestTicketRef.current;
          setConflictRevision(Math.max(latest.revision, baseTicketRef.current.revision + 1));
          setError(t("ticket.revisionConflictBanner"));
          void onRequestRefreshRef.current?.();
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
      },
      onStatusChange: setSyncStatus,
    });
  }

  useEffect(() => () => saverRef.current?.cancel(), []);

  // Reset editor cleanly when switching tickets; sync silently on server updates if clean.
  const prevTicketIdRef = useRef(ticket.id);
  useEffect(() => {
    if (prevTicketIdRef.current !== ticket.id) {
      prevTicketIdRef.current = ticket.id;
      saverRef.current?.cancel();
      const nextEditable = availableTicketActions(ticketView).includes("edit");
      setBaseTicket(ticket);
      setDraft(draftFromTicket(ticket));
      setNewTodoText("");
      setError(undefined);
      setConflictRevision(undefined);
      setSyncStatus("idle");
      setBodyMode(defaultBodyMode(ticket, nextEditable));
      return;
    }

    if (ticket.revision !== baseTicket.revision) {
      if (!dirtyRef.current && !saverRef.current?.hasPending()) {
        setBaseTicket(ticket);
        setDraft(draftFromTicket(ticket));
        setConflictRevision(undefined);
      } else if (ticket.revision > baseTicket.revision) {
        setConflictRevision(ticket.revision);
        saverRef.current?.cancel();
      }
    }
  }, [ticket, ticketView, baseTicket.revision, defaultBodyMode]);

  const reloadLatest = useCallback(async () => {
    saverRef.current?.cancel();
    setError(undefined);
    const current = latestTicketRef.current;
    setBaseTicket(current);
    setDraft(draftFromTicket(current));
    setConflictRevision(undefined);
    setSyncStatus("idle");
    if (onRequestRefresh) {
      await onRequestRefresh();
    }
    const latest = latestTicketRef.current;
    setBaseTicket(latest);
    setDraft(draftFromTicket(latest));
    showToast(t("ticket.conflictReloaded"));
  }, [onRequestRefresh, t]);

  const rebaseOnLatest = useCallback(() => {
    const latest = latestTicketRef.current;
    setBaseTicket(latest);
    baseTicketRef.current = latest;
    setConflictRevision(undefined);
    conflictRef.current = undefined;
    setError(undefined);
    saverRef.current?.enqueue(draftRef.current);
  }, []);

  const commitDraft = useCallback((nextDraft: TicketEditDraft, immediate: boolean) => {
    setDraft(nextDraft);
    draftRef.current = nextDraft;
    if (!canEditRef.current || conflictRef.current !== undefined) return;
    if (!nextDraft.title.trim()) return;
    if (immediate) {
      saverRef.current?.enqueue(nextDraft);
    } else {
      saverRef.current?.schedule(nextDraft, TEXT_AUTOSAVE_DELAY_MS);
    }
  }, []);

  const saveNow = useCallback(async (): Promise<boolean> => {
    if (!canEditRef.current || conflictRef.current !== undefined) return false;
    const currentDraft = draftRef.current;
    if (!currentDraft.title.trim()) return false;
    const req = buildEditTicketRequest(
      baseTicketRef.current,
      currentDraft,
      baseTicketRef.current.revision,
    );
    if (!req) {
      await saverRef.current?.flush();
      return conflictRef.current === undefined;
    }
    saverRef.current?.enqueue(currentDraft);
    await saverRef.current?.flush();
    return conflictRef.current === undefined;
  }, []);

  useEffect(() => {
    onSaveStatusChange?.({
      dirty,
      saving: syncStatus === "saving",
      save: saveNow,
    });
  }, [dirty, syncStatus, saveNow, onSaveStatusChange]);

  useShortcutLayer({
    id: shortcutId ?? `ticket-spec-save:${ticket.id}`,
    active: canEdit && dirty && conflictRevision === undefined,
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveNow();
        return true;
      }
      return false;
    },
  });

  const addTodo = () => {
    const trimmed = newTodoText.trim();
    if (!trimmed || !canEdit) return;
    const next = {
      ...draft,
      todos: [...draft.todos, createNewEditableTodo(trimmed)],
    };
    setNewTodoText("");
    commitDraft(next, true);
  };

  const updateTodoContent = (localId: string, content: string) => {
    commitDraft(
      {
        ...draft,
        todos: draft.todos.map((item) => (item.localId === localId ? { ...item, content } : item)),
      },
      false,
    );
  };

  const toggleTodoStatus = (localId: string) => {
    commitDraft(
      {
        ...draft,
        todos: draft.todos.map((item) =>
          item.localId === localId ? { ...item, status: nextTodoStatus(item.status) } : item,
        ),
      },
      true,
    );
  };

  const removeTodo = (localId: string) => {
    commitDraft(
      {
        ...draft,
        todos: draft.todos.filter((item) => item.localId !== localId),
      },
      true,
    );
  };

  const moveTodo = (index: number, direction: -1 | 1) => {
    commitDraft(
      {
        ...draft,
        todos: moveEditableTodo(draft.todos, index, direction),
      },
      true,
    );
  };

  const completedTodos = draft.todos.filter((item) => item.status === "completed").length;
  const todoPct =
    draft.todos.length > 0 ? Math.round((completedTodos / draft.todos.length) * 100) : 0;

  return (
    <div className={`ev-ticket-spec${compact ? " compact" : ""}`}>
      {conflictRevision !== undefined && (
        <div className="ev-warning-banner" role="alert">
          <div className="ev-warning-banner-head">
            <WarningIcon width={15} height={15} />
            <strong>
              {t("ticket.revisionConflictTitle", {
                serverRev: conflictRevision,
                baseRev: baseTicket.revision,
              })}
            </strong>
          </div>
          <p className="ev-inline-hint">{t("ticket.revisionConflictHint")}</p>
          <div className="ev-inline-actions">
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              onClick={() => void reloadLatest()}
            >
              {t("ticket.reloadLatest")}
            </Button>
            {ticket.revision > baseTicket.revision && (
              <Button hierarchy="secondary" density="compact" onClick={rebaseOnLatest}>
                {t("ticket.keepMyDraft")}
              </Button>
            )}
          </div>
        </div>
      )}

      {error && conflictRevision === undefined && (
        <div className="ev-error-banner" role="alert">
          {error}
        </div>
      )}

      <div className="ev-spec-title-row">
        {canEdit ? (
          <input
            type="text"
            className="ev-raw-input ev-spec-title-input"
            value={draft.title}
            aria-label={t("ticket.field.title")}
            placeholder={t("ticket.field.titlePlaceholder")}
            onChange={(event) => commitDraft({ ...draft, title: event.target.value }, false)}
            onBlur={() => {
              if (dirtyRef.current) void saveNow();
            }}
          />
        ) : (
          <div className="ev-spec-readonly-title">{ticket.title}</div>
        )}
        <SyncStatusBadge status={syncStatus} />
        {canEdit && (
          <EvTooltip
            content={bodyMode === "edit" ? t("memory.notes.preview") : t("memory.notes.edit")}
            side="left"
          >
            <IconButton
              aria-label={bodyMode === "edit" ? t("memory.notes.preview") : t("memory.notes.edit")}
              className="ev-spec-mode-btn"
              onClick={() => setBodyMode((prev) => (prev === "edit" ? "preview" : "edit"))}
            >
              {bodyMode === "edit" ? (
                <VisibilityIcon width={15} height={15} />
              ) : (
                <EditIcon width={15} height={15} />
              )}
            </IconButton>
          </EvTooltip>
        )}
      </div>

      <div className="ev-spec-body-wrap">
        {canEdit && bodyMode === "edit" ? (
          <textarea
            rows={compact ? 8 : 11}
            className="ev-raw-input ev-spec-body-input"
            value={draft.body}
            aria-label={t("ticket.field.body")}
            placeholder={t("ticket.field.bodyPlaceholder")}
            onChange={(event) => commitDraft({ ...draft, body: event.target.value }, false)}
            onBlur={() => {
              if (dirtyRef.current) void saveNow();
            }}
          />
        ) : (
          <div className="ev-spec-markdown-preview">
            {draft.body.trim().length > 0 ? (
              <Markdown text={draft.body} onInspectTicket={onInspectTicket} />
            ) : (
              <span className="ev-inline-muted">{t("ticket.field.emptyBody")}</span>
            )}
          </div>
        )}
      </div>

      {(draft.todos.length > 0 || canEdit) && (
        <div className="ev-todo-section">
          <div className="ev-spec-field-head">
            <span className="ev-nav-section-title">
              {t("ticket.todos.title")}
              {draft.todos.length > 0 && (
                <span className="ev-nav-section-count ev-num">
                  {completedTodos}/{draft.todos.length}
                </span>
              )}
            </span>
          </div>

          {draft.todos.length > 0 && (
            <div
              className="ev-todo-progress"
              role="progressbar"
              aria-label={t("ticket.todos.title")}
              aria-valuemin={0}
              aria-valuemax={draft.todos.length}
              aria-valuenow={completedTodos}
            >
              <div
                className="ev-todo-progress-fill"
                data-complete={completedTodos === draft.todos.length || undefined}
                style={{ width: `${todoPct}%` }}
              />
            </div>
          )}

          {draft.todos.length > 0 && (
            <div className="ev-todo-list">
              {draft.todos.map((item, idx) => (
                <div key={item.localId} className="ev-todo-row" data-status={item.status}>
                  <TodoStatusButton
                    status={item.status}
                    disabled={!canEdit}
                    onClick={() => toggleTodoStatus(item.localId)}
                  />
                  {canEdit ? (
                    <input
                      type="text"
                      className="ev-raw-input ev-todo-input"
                      value={item.content}
                      aria-label={t("ticket.todos.itemLabel")}
                      onChange={(event) => updateTodoContent(item.localId, event.target.value)}
                      onBlur={() => {
                        if (dirtyRef.current) void saveNow();
                      }}
                    />
                  ) : (
                    <span className="ev-todo-text">{item.content}</span>
                  )}
                  {canEdit && (
                    <div className="ev-todo-row-actions">
                      <IconButton
                        aria-label={t("ticket.todos.moveUp")}
                        disabled={idx === 0}
                        onClick={() => moveTodo(idx, -1)}
                      >
                        <ArrowUpwardIcon width={13} height={13} />
                      </IconButton>
                      <IconButton
                        aria-label={t("ticket.todos.moveDown")}
                        disabled={idx === draft.todos.length - 1}
                        onClick={() => moveTodo(idx, 1)}
                      >
                        <ArrowDownwardIcon width={13} height={13} />
                      </IconButton>
                      <IconButton
                        aria-label={t("common.delete")}
                        onClick={() => removeTodo(item.localId)}
                      >
                        <DeleteIcon width={13} height={13} />
                      </IconButton>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {canEdit && (
            <div className="ev-todo-add-row">
              <AddIcon width={15} height={15} className="ev-todo-add-icon" aria-hidden="true" />
              <input
                type="text"
                className="ev-raw-input ev-todo-add-input"
                value={newTodoText}
                aria-label={t("ticket.todos.addPlaceholder")}
                placeholder={t("ticket.todos.addPlaceholder")}
                onChange={(event) => setNewTodoText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    addTodo();
                  }
                }}
              />
              {newTodoText.trim().length > 0 && (
                <Button type="button" hierarchy="tertiary" density="compact" onClick={addTodo}>
                  {t("common.add")}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {compact && <TicketPropertiesSection ticket={ticket} onInspectTicket={onInspectTicket} />}
    </div>
  );
}
