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
import type {
  ProjectId,
  TicketId,
  TicketRecord,
  TicketTodoStatus,
  TicketView,
} from "@eevee/protocol";
import { useEffect, useRef, useState } from "react";
import { compactMiddlePath } from "../../lib/composer-suggestions.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { copyToClipboard } from "../../lib/markdown-utils.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import {
  createNewEditableTodo,
  moveEditableTodo,
  nextTodoStatus,
} from "../../lib/ticket-editor.ts";
import { showToast } from "../../lib/toasts.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { Markdown } from "../Markdown.tsx";
import { SyncStatusBadge } from "../SyncStatusBadge.tsx";
import { useTicketSpecDraft } from "./useTicketSpecDraft.ts";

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
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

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
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedCwd(false), 1200);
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
  const spec = useTicketSpecDraft({
    projectId,
    ticketView,
    onTicketUpdated,
    onRequestRefresh,
  });
  const [bodyMode, setBodyMode] = useState<"edit" | "preview">(() =>
    !spec.canEdit || (ticket.body.trim().length > 0 && compact) ? "preview" : "edit",
  );
  const [newTodoText, setNewTodoText] = useState("");

  const { dirty, syncStatus, saveNow } = spec;
  useEffect(() => {
    onSaveStatusChange?.({ dirty, saving: syncStatus === "saving", save: saveNow });
  }, [dirty, syncStatus, saveNow, onSaveStatusChange]);

  useShortcutLayer({
    id: shortcutId ?? `ticket-spec-save:${ticket.id}`,
    active: spec.canEdit && dirty && spec.conflictRevision === undefined,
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
    if (!trimmed || !spec.canEdit) return;
    setNewTodoText("");
    spec.commitDraft(
      { ...spec.draft, todos: [...spec.draft.todos, createNewEditableTodo(trimmed)] },
      true,
    );
  };

  const updateTodoContent = (localId: string, content: string) => {
    spec.commitDraft(
      {
        ...spec.draft,
        todos: spec.draft.todos.map((item) =>
          item.localId === localId ? { ...item, content } : item,
        ),
      },
      false,
    );
  };

  const toggleTodoStatus = (localId: string) => {
    spec.commitDraft(
      {
        ...spec.draft,
        todos: spec.draft.todos.map((item) =>
          item.localId === localId ? { ...item, status: nextTodoStatus(item.status) } : item,
        ),
      },
      true,
    );
  };

  const removeTodo = (localId: string) => {
    spec.commitDraft(
      { ...spec.draft, todos: spec.draft.todos.filter((item) => item.localId !== localId) },
      true,
    );
  };

  const moveTodo = (index: number, direction: -1 | 1) => {
    spec.commitDraft(
      { ...spec.draft, todos: moveEditableTodo(spec.draft.todos, index, direction) },
      true,
    );
  };

  const completedTodos = spec.draft.todos.filter((item) => item.status === "completed").length;
  const todoPct =
    spec.draft.todos.length > 0 ? Math.round((completedTodos / spec.draft.todos.length) * 100) : 0;

  return (
    <div className={`ev-ticket-spec${compact ? " compact" : ""}`}>
      {spec.conflictRevision !== undefined && (
        <div className="ev-warning-banner" role="alert">
          <div className="ev-warning-banner-head">
            <WarningIcon width={15} height={15} />
            <strong>
              {t("ticket.revisionConflictTitle", {
                serverRev: spec.conflictRevision,
                baseRev: spec.baseTicket.revision,
              })}
            </strong>
          </div>
          <p className="ev-inline-hint">{t("ticket.revisionConflictHint")}</p>
          <div className="ev-inline-actions">
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              onClick={() => void spec.reloadLatest()}
            >
              {t("ticket.reloadLatest")}
            </Button>
            {ticket.revision > spec.baseTicket.revision && (
              <Button hierarchy="secondary" density="compact" onClick={spec.rebaseOnLatest}>
                {t("ticket.keepMyDraft")}
              </Button>
            )}
          </div>
        </div>
      )}

      {spec.error && spec.conflictRevision === undefined && (
        <div className="ev-error-banner" role="alert">
          {spec.error}
        </div>
      )}

      <div className="ev-spec-title-row">
        {spec.canEdit ? (
          <input
            type="text"
            className="ev-raw-input ev-spec-title-input"
            value={spec.draft.title}
            aria-label={t("ticket.field.title")}
            placeholder={t("ticket.field.titlePlaceholder")}
            onChange={(event) =>
              spec.commitDraft({ ...spec.draft, title: event.target.value }, false)
            }
            onBlur={() => {
              if (dirty) void saveNow();
            }}
          />
        ) : (
          <div className="ev-spec-readonly-title">{ticket.title}</div>
        )}
        <SyncStatusBadge status={syncStatus} />
        {spec.canEdit && (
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
        {spec.canEdit && bodyMode === "edit" ? (
          <textarea
            rows={compact ? 8 : 11}
            className="ev-raw-input ev-spec-body-input"
            value={spec.draft.body}
            aria-label={t("ticket.field.body")}
            placeholder={t("ticket.field.bodyPlaceholder")}
            onChange={(event) =>
              spec.commitDraft({ ...spec.draft, body: event.target.value }, false)
            }
            onBlur={() => {
              if (dirty) void saveNow();
            }}
          />
        ) : (
          <div className="ev-spec-markdown-preview">
            {spec.draft.body.trim().length > 0 ? (
              <Markdown text={spec.draft.body} onInspectTicket={onInspectTicket} />
            ) : (
              <span className="ev-inline-muted">{t("ticket.field.emptyBody")}</span>
            )}
          </div>
        )}
      </div>

      {(spec.draft.todos.length > 0 || spec.canEdit) && (
        <div className="ev-todo-section">
          <div className="ev-spec-field-head">
            <span className="ev-nav-section-title">
              {t("ticket.todos.title")}
              {spec.draft.todos.length > 0 && (
                <span className="ev-nav-section-count ev-num">
                  {completedTodos}/{spec.draft.todos.length}
                </span>
              )}
            </span>
          </div>

          {spec.draft.todos.length > 0 && (
            <div
              className="ev-todo-progress"
              role="progressbar"
              aria-label={t("ticket.todos.title")}
              aria-valuemin={0}
              aria-valuemax={spec.draft.todos.length}
              aria-valuenow={completedTodos}
            >
              <div
                className="ev-todo-progress-fill"
                data-complete={completedTodos === spec.draft.todos.length || undefined}
                style={{ width: `${todoPct}%` }}
              />
            </div>
          )}

          {spec.draft.todos.length > 0 && (
            <div className="ev-todo-list">
              {spec.draft.todos.map((item, idx) => (
                <div key={item.localId} className="ev-todo-row" data-status={item.status}>
                  <TodoStatusButton
                    status={item.status}
                    disabled={!spec.canEdit}
                    onClick={() => toggleTodoStatus(item.localId)}
                  />
                  {spec.canEdit ? (
                    <input
                      type="text"
                      className="ev-raw-input ev-todo-input"
                      value={item.content}
                      aria-label={t("ticket.todos.itemLabel")}
                      onChange={(event) => updateTodoContent(item.localId, event.target.value)}
                      onBlur={() => {
                        if (dirty) void saveNow();
                      }}
                    />
                  ) : (
                    <span className="ev-todo-text">{item.content}</span>
                  )}
                  {spec.canEdit && (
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
                        disabled={idx === spec.draft.todos.length - 1}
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

          {spec.canEdit && (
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
