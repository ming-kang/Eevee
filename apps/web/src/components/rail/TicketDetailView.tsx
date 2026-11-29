import {
  AddIcon,
  CheckIcon,
  CloseIcon,
  DeleteIcon,
  EditIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, Field, IconButton, Input, Stack, TextArea } from "@earendil-works/elanor-react";
import type {
  ProjectId,
  TicketId,
  TicketRecordPayload,
  TicketTodoItemPayload,
  TicketTodoStatus,
  WorkerId,
} from "@eevee/protocol";
import { useState } from "react";
import { api } from "../../lib/api.ts";
import { appendChipToDraft } from "../../lib/composer-draft.ts";
import { ticketChip } from "../../lib/composer-value.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { Markdown } from "../Markdown.tsx";

const NEXT_TODO_STATUS: Record<TicketTodoStatus, TicketTodoStatus> = {
  pending: "in_progress",
  in_progress: "completed",
  completed: "pending",
};

export function TicketDetailView({
  projectId,
  ticket,
  activeWorkerId,
  activeWorkerClosed = false,
  onOpenWorker,
  onTicketUpdated,
  onTicketDeleted,
}: {
  readonly projectId: ProjectId;
  readonly ticket: TicketRecordPayload;
  readonly activeWorkerId?: WorkerId;
  readonly activeWorkerClosed?: boolean;
  readonly onOpenWorker: (workerId: WorkerId) => void;
  readonly onTicketUpdated?: (ticket: TicketRecordPayload) => void;
  readonly onTicketDeleted?: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(ticket.title);
  const [editBody, setEditBody] = useState(ticket.body);
  const [editTodos, setEditTodos] = useState<TicketTodoItemPayload[]>(() => [...ticket.todos]);
  const [newTodoText, setNewTodoText] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const isEditableStatus = ticket.status === "draft" || ticket.status === "open";
  const completedCount = ticket.todos.filter((item) => item.status === "completed").length;

  const startEditing = () => {
    setEditTitle(ticket.title);
    setEditBody(ticket.body);
    setEditTodos(ticket.todos.map((item) => ({ ...item })));
    setNewTodoText("");
    setConfirmDelete(false);
    setConfirmClose(false);
    setError(undefined);
    setEditing(true);
  };

  const cancelEditing = () => {
    setEditing(false);
    setError(undefined);
    setNewTodoText("");
  };

  const handleMention = () => {
    const targetDraftKey =
      ticket.status === "draft" || !activeWorkerId || activeWorkerClosed
        ? `router:${projectId}`
        : `worker:${projectId}:${activeWorkerId}`;
    try {
      appendChipToDraft(window.localStorage, targetDraftKey, ticketChip(ticket));
      showToast(t("rail.tickets.mentionedToast", { ticketId: ticket.id }));
      const composerEl = document.querySelector<HTMLElement>(".ev-composer-form [contenteditable]");
      composerEl?.focus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddEditTodo = () => {
    const trimmed = newTodoText.trim();
    if (!trimmed) return;
    setEditTodos((prev) => [...prev, { content: trimmed, status: "pending" }]);
    setNewTodoText("");
  };

  const handleSave = async () => {
    const title = editTitle.trim();
    if (!title || saving) return;
    const pendingNewTodo = newTodoText.trim();
    const finalTodos = pendingNewTodo
      ? [...editTodos, { content: pendingNewTodo, status: "pending" as const }]
      : editTodos;

    setSaving(true);
    setError(undefined);
    try {
      const res = await api.updateTicket(projectId, ticket.id, {
        title,
        body: editBody,
        todos: finalTodos,
      });
      onTicketUpdated?.(res.ticket);
      setNewTodoText("");
      setEditing(false);
      showToast(t("common.saved"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePreviewTodo = async (index: number) => {
    if (!isEditableStatus || busyAction) return;
    const target = ticket.todos[index];
    if (!target) return;
    const nextStatus: TicketTodoStatus = target.status === "completed" ? "pending" : "completed";
    const nextTodos = ticket.todos.map((item, idx) =>
      idx === index ? { ...item, status: nextStatus } : item,
    );
    setBusyAction(true);
    setError(undefined);
    try {
      const res = await api.updateTicket(projectId, ticket.id, { todos: nextTodos });
      onTicketUpdated?.(res.ticket);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleCloseTicket = async (status: "done" | "cancelled") => {
    if (busyAction) return;
    setBusyAction(true);
    setError(undefined);
    try {
      const res = await api.updateTicket(projectId, ticket.id, { status });
      onTicketUpdated?.(res.ticket);
      setConfirmClose(false);
      showToast(t("rail.tickets.closedToast", { ticketId: ticket.id }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(false);
    }
  };

  const handleDeleteDraft = async () => {
    if (busyAction) return;
    setBusyAction(true);
    setError(undefined);
    try {
      await api.deleteTicket(projectId, ticket.id);
      onTicketDeleted?.(ticket.id);
      showToast(t("rail.tickets.deletedToast", { ticketId: ticket.id }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusyAction(false);
    }
  };

  return (
    <div className="ev-task-viewer ev-ticket-viewer">
      <div className="ev-task-toolbar">
        <Stack direction="row" gap="xxSmall" align="center" className="ev-wrap-row">
          <EvTooltip content={t("rail.tickets.mentionTitle")} side="top">
            <Button hierarchy="secondary" density="compact" onClick={handleMention}>
              {t("rail.tickets.mention")}
            </Button>
          </EvTooltip>

          {ticket.workerId && ticket.workerId !== activeWorkerId && (
            <Button
              hierarchy="secondary"
              density="compact"
              onClick={() => {
                if (ticket.workerId) onOpenWorker(ticket.workerId);
              }}
            >
              {t("transcript.openWorker", { workerId: ticket.workerId })}
            </Button>
          )}
        </Stack>

        <Stack direction="row" gap="xxSmall" align="center" className="ev-wrap-row">
          {editing ? (
            <>
              <Button
                hierarchy="secondary"
                density="compact"
                disabled={saving}
                onClick={cancelEditing}
              >
                {t("common.cancel")}
              </Button>
              <Button
                hierarchy="primary"
                density="compact"
                pending={saving}
                disabled={!editTitle.trim()}
                onClick={() => void handleSave()}
              >
                {t("common.save")}
              </Button>
            </>
          ) : (
            <>
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<EditIcon width={14} height={14} />}
                onClick={startEditing}
              >
                {t("common.edit")}
              </Button>

              {ticket.status === "draft" &&
                (confirmDelete ? (
                  <>
                    <Button
                      hierarchy="primary"
                      semantic="negative"
                      density="compact"
                      pending={busyAction}
                      onClick={() => void handleDeleteDraft()}
                    >
                      {t("common.confirm")}
                    </Button>
                    <IconButton
                      aria-label={t("common.cancel")}
                      disabled={busyAction}
                      onClick={() => setConfirmDelete(false)}
                    >
                      <CloseIcon width={14} height={14} />
                    </IconButton>
                  </>
                ) : (
                  <Button
                    hierarchy="secondary"
                    semantic="negative"
                    density="compact"
                    iconStart={<DeleteIcon width={14} height={14} />}
                    onClick={() => setConfirmDelete(true)}
                  >
                    {t("common.delete")}
                  </Button>
                ))}

              {ticket.status === "open" &&
                (confirmClose ? (
                  <>
                    <Button
                      hierarchy="primary"
                      density="compact"
                      pending={busyAction}
                      onClick={() => void handleCloseTicket("done")}
                    >
                      {t("rail.tickets.markDone")}
                    </Button>
                    <Button
                      hierarchy="secondary"
                      semantic="negative"
                      density="compact"
                      disabled={busyAction}
                      onClick={() => void handleCloseTicket("cancelled")}
                    >
                      {t("rail.tickets.markCancelled")}
                    </Button>
                    <IconButton
                      aria-label={t("common.cancel")}
                      disabled={busyAction}
                      onClick={() => setConfirmClose(false)}
                    >
                      <CloseIcon width={14} height={14} />
                    </IconButton>
                  </>
                ) : (
                  <Button
                    hierarchy="secondary"
                    density="compact"
                    onClick={() => setConfirmClose(true)}
                  >
                    {t("common.close")}
                  </Button>
                ))}
            </>
          )}
        </Stack>
      </div>

      {error && <div className="ev-error-banner">{error}</div>}

      {editing ? (
        <div className="ev-ticket-editor">
          <Field.Root>
            <Field.Label>{t("rail.tickets.fieldTitle")}</Field.Label>
            <Input
              type="text"
              value={editTitle}
              placeholder={t("rail.tickets.titlePlaceholder")}
              onValueChange={setEditTitle}
            />
          </Field.Root>

          <Field.Root>
            <Field.Label>{t("rail.tickets.fieldBody")}</Field.Label>
            <TextArea
              rows={6}
              value={editBody}
              placeholder={t("rail.tickets.bodyPlaceholder")}
              onValueChange={setEditBody}
            />
          </Field.Root>

          <div className="ev-ticket-todos-section">
            <div className="ev-ticket-todos-head">
              <span>{t("rail.tickets.todosTitle")}</span>
              {editTodos.length > 0 && (
                <span className="eevee-badge ev-num" data-tone="neutral">
                  {editTodos.filter((item) => item.status === "completed").length}/
                  {editTodos.length}
                </span>
              )}
            </div>

            {editTodos.length > 0 && (
              <div className="ev-ticket-todos-list">
                {editTodos.map((todo, idx) => {
                  const todoKey = `edit-todo-${idx}`;
                  return (
                    <div key={todoKey} className="ev-ticket-todo-edit-row">
                      <button
                        type="button"
                        className="ev-ticket-todo-check"
                        data-status={todo.status}
                        title={todo.status}
                        onClick={() =>
                          setEditTodos((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, status: NEXT_TODO_STATUS[item.status] } : item,
                            ),
                          )
                        }
                      >
                        {todo.status === "completed" ? (
                          <CheckIcon width={12} height={12} />
                        ) : todo.status === "in_progress" ? (
                          <span className="ev-dot" data-stage="working" />
                        ) : null}
                      </button>
                      <Input
                        type="text"
                        value={todo.content}
                        onValueChange={(val) =>
                          setEditTodos((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, content: val } : item)),
                          )
                        }
                      />
                      <IconButton
                        aria-label={t("common.delete")}
                        onClick={() => setEditTodos((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <CloseIcon width={14} height={14} />
                      </IconButton>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="ev-ticket-todo-add-row">
              <Input
                type="text"
                value={newTodoText}
                placeholder={t("rail.tickets.todoAddPlaceholder")}
                onValueChange={setNewTodoText}
                onKeyDown={(event) => {
                  if (!event.nativeEvent.isComposing && event.key === "Enter") {
                    event.preventDefault();
                    handleAddEditTodo();
                  }
                }}
              />
              <Button
                type="button"
                hierarchy="secondary"
                density="compact"
                iconStart={<AddIcon width={14} height={14} />}
                disabled={!newTodoText.trim()}
                onClick={handleAddEditTodo}
              >
                {t("common.add")}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          {ticket.body.trim().length > 0 ? (
            <div className="ev-ticket-body">
              <Markdown text={ticket.body} />
            </div>
          ) : (
            <div className="ev-ticket-body-empty">{t("rail.tickets.emptyBody")}</div>
          )}

          {ticket.todos.length > 0 && (
            <div className="ev-ticket-todos-section">
              <div className="ev-ticket-todos-head">
                <span>{t("rail.tickets.todosTitle")}</span>
                <span
                  className="eevee-badge ev-num"
                  data-tone={completedCount === ticket.todos.length ? "positive" : "info"}
                >
                  {completedCount}/{ticket.todos.length}
                </span>
              </div>
              <div className="ev-ticket-todos-list">
                {ticket.todos.map((todo, idx) => {
                  const todoKey = `${ticket.id}:todo:${idx}:${todo.content}`;
                  return (
                    <button
                      key={todoKey}
                      type="button"
                      className="ev-ticket-todo-row"
                      data-status={todo.status}
                      disabled={!isEditableStatus || busyAction}
                      onClick={() => void handleTogglePreviewTodo(idx)}
                    >
                      <span className="ev-ticket-todo-check" data-status={todo.status}>
                        {todo.status === "completed" ? (
                          <CheckIcon width={12} height={12} />
                        ) : todo.status === "in_progress" ? (
                          <span className="ev-dot" data-stage="working" />
                        ) : null}
                      </span>
                      <span className="ev-ticket-todo-text">{todo.content}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {ticket.note && <div className="ev-ticket-closing-note">{ticket.note}</div>}
        </>
      )}
    </div>
  );
}
