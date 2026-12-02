import {
  AddIcon,
  ArrowDownwardIcon,
  ArrowUpwardIcon,
  CheckIcon,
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
  type TicketTodoStatus,
  type TicketView,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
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

export function TicketSpecEditor({
  projectId,
  ticketView,
  compact = false,
  onTicketUpdated,
  onRequestRefresh,
  onSaveStatusChange,
  shortcutId,
}: {
  readonly projectId: ProjectId;
  readonly ticketView: TicketView;
  readonly compact?: boolean;
  readonly onTicketUpdated: (updated: TicketView) => void;
  readonly onRequestRefresh?: () => Promise<void>;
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

  const [baseTicket, setBaseTicket] = useState(ticket);
  const [draft, setDraft] = useState<TicketEditDraft>(() => draftFromTicket(ticket));
  const [bodyMode, setBodyMode] = useState<"edit" | "preview">(canEdit ? "edit" : "preview");
  const [newTodoText, setNewTodoText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [conflictRevision, setConflictRevision] = useState<number | undefined>(undefined);

  const pendingRequest = useMemo(
    () => buildEditTicketRequest(baseTicket, draft, baseTicket.revision),
    [baseTicket, draft],
  );
  const dirty = pendingRequest !== null;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  // Sync cleanly when switching tickets or when the server advances and there are no local unsaved edits.
  const prevTicketIdRef = useRef(ticket.id);
  useEffect(() => {
    if (prevTicketIdRef.current !== ticket.id) {
      prevTicketIdRef.current = ticket.id;
      setBaseTicket(ticket);
      setDraft(draftFromTicket(ticket));
      setNewTodoText("");
      setError(undefined);
      setConflictRevision(undefined);
      setBodyMode(availableTicketActions(ticketView).includes("edit") ? "edit" : "preview");
      return;
    }

    if (ticket.revision !== baseTicket.revision) {
      if (!dirtyRef.current) {
        setBaseTicket(ticket);
        setDraft(draftFromTicket(ticket));
        setConflictRevision(undefined);
      } else {
        setConflictRevision(ticket.revision);
      }
    }
  }, [ticket, ticketView, baseTicket.revision]);

  const latestTicketRef = useRef(ticket);
  latestTicketRef.current = ticket;

  const reloadLatest = useCallback(async () => {
    setError(undefined);
    const current = latestTicketRef.current;
    setBaseTicket(current);
    setDraft(draftFromTicket(current));
    setConflictRevision(undefined);
    if (onRequestRefresh) {
      await onRequestRefresh();
    }
    const latest = latestTicketRef.current;
    setBaseTicket(latest);
    setDraft(draftFromTicket(latest));
    showToast(t("ticket.conflictReloaded"));
  }, [onRequestRefresh, t]);

  const rebaseOnLatest = useCallback(() => {
    setBaseTicket(ticket);
    setConflictRevision(undefined);
    setError(undefined);
  }, [ticket]);

  const save = useCallback(async (): Promise<boolean> => {
    if (!canEdit || saving) return false;
    const req = buildEditTicketRequest(baseTicket, draft, baseTicket.revision);
    if (!req) return true;
    setSaving(true);
    setError(undefined);
    try {
      const res = await api.editTicket(projectId, ticket.id, req);
      setBaseTicket(res.ticket.ticket);
      setDraft(draftFromTicket(res.ticket.ticket));
      setConflictRevision(undefined);
      onTicketUpdated(res.ticket);
      showToast(t("common.saved"));
      return true;
    } catch (err) {
      if (isRevisionConflictError(err)) {
        setConflictRevision(Math.max(ticket.revision, baseTicket.revision + 1));
        setError(t("ticket.revisionConflictBanner"));
        if (onRequestRefresh) void onRequestRefresh();
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      setSaving(false);
    }
  }, [
    canEdit,
    saving,
    baseTicket,
    draft,
    projectId,
    ticket.id,
    ticket.revision,
    onTicketUpdated,
    onRequestRefresh,
    t,
  ]);

  useEffect(() => {
    onSaveStatusChange?.({ dirty, saving, save });
  }, [dirty, saving, save, onSaveStatusChange]);

  useShortcutLayer({
    id: shortcutId ?? `ticket-spec-save:${ticket.id}`,
    active: canEdit && dirty,
    priority: SHORTCUT_PRIORITY.PAGE,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
        return true;
      }
      return false;
    },
  });

  const addTodo = () => {
    const trimmed = newTodoText.trim();
    if (!trimmed || !canEdit) return;
    setDraft((prev) => ({
      ...prev,
      todos: [...prev.todos, createNewEditableTodo(trimmed)],
    }));
    setNewTodoText("");
  };

  const updateTodoContent = (localId: string, content: string) => {
    setDraft((prev) => ({
      ...prev,
      todos: prev.todos.map((item) => (item.localId === localId ? { ...item, content } : item)),
    }));
  };

  const toggleTodoStatus = (localId: string) => {
    setDraft((prev) => ({
      ...prev,
      todos: prev.todos.map((item) =>
        item.localId === localId ? { ...item, status: nextTodoStatus(item.status) } : item,
      ),
    }));
  };

  const removeTodo = (localId: string) => {
    setDraft((prev) => ({
      ...prev,
      todos: prev.todos.filter((item) => item.localId !== localId),
    }));
  };

  const moveTodo = (index: number, direction: -1 | 1) => {
    setDraft((prev) => ({
      ...prev,
      todos: moveEditableTodo(prev.todos, index, direction),
    }));
  };

  const completedTodos = draft.todos.filter((item) => item.status === "completed").length;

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
            disabled={saving}
            aria-label={t("ticket.field.title")}
            placeholder={t("ticket.field.titlePlaceholder")}
            onChange={(event) => setDraft((prev) => ({ ...prev, title: event.target.value }))}
          />
        ) : (
          <div className="ev-spec-readonly-title">{ticket.title}</div>
        )}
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
            disabled={saving}
            aria-label={t("ticket.field.body")}
            placeholder={t("ticket.field.bodyPlaceholder")}
            onChange={(event) => setDraft((prev) => ({ ...prev, body: event.target.value }))}
          />
        ) : (
          <div className="ev-spec-markdown-preview">
            {draft.body.trim().length > 0 ? (
              <Markdown text={draft.body} />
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
            <div className="ev-todo-list">
              {draft.todos.map((item, idx) => (
                <div key={item.localId} className="ev-todo-row" data-status={item.status}>
                  <TodoStatusButton
                    status={item.status}
                    disabled={!canEdit || saving}
                    onClick={() => toggleTodoStatus(item.localId)}
                  />
                  {canEdit ? (
                    <input
                      type="text"
                      className="ev-raw-input ev-todo-input"
                      value={item.content}
                      disabled={saving}
                      aria-label={t("ticket.todos.itemLabel")}
                      onChange={(event) => updateTodoContent(item.localId, event.target.value)}
                    />
                  ) : (
                    <span className="ev-todo-text">{item.content}</span>
                  )}
                  {canEdit && (
                    <div className="ev-todo-row-actions">
                      <IconButton
                        aria-label={t("ticket.todos.moveUp")}
                        disabled={saving || idx === 0}
                        onClick={() => moveTodo(idx, -1)}
                      >
                        <ArrowUpwardIcon width={13} height={13} />
                      </IconButton>
                      <IconButton
                        aria-label={t("ticket.todos.moveDown")}
                        disabled={saving || idx === draft.todos.length - 1}
                        onClick={() => moveTodo(idx, 1)}
                      >
                        <ArrowDownwardIcon width={13} height={13} />
                      </IconButton>
                      <IconButton
                        aria-label={t("common.delete")}
                        disabled={saving}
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
                disabled={saving}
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
                <Button
                  type="button"
                  hierarchy="tertiary"
                  density="compact"
                  disabled={saving}
                  onClick={addTodo}
                >
                  {t("common.add")}
                </Button>
              )}
            </div>
          )}
        </div>
      )}

      {canEdit && (dirty || conflictRevision !== undefined) && (
        <div className="ev-spec-save-bar">
          <Button
            type="button"
            hierarchy="tertiary"
            density="compact"
            disabled={saving}
            onClick={() => {
              setBaseTicket(ticket);
              setDraft(draftFromTicket(ticket));
              setConflictRevision(undefined);
              setError(undefined);
            }}
          >
            {t("config.discard")}
          </Button>
          <Button
            type="button"
            hierarchy="primary"
            density="compact"
            disabled={!dirty || !draft.title.trim() || conflictRevision !== undefined}
            pending={saving}
            onClick={() => void save()}
          >
            {t("ticket.saveChanges")}
          </Button>
        </div>
      )}
    </div>
  );
}
