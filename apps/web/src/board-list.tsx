import type { InboxItem, TicketSummary as Ticket } from "@eevee/protocol";
import {
  ArrowUpRight,
  ChevronDown,
  GripVertical,
  ListChecks,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import {
  type BoardListAction,
  type BoardListMessage,
  boardListActionSelection,
  boardListContent,
  boardTicketGroups,
  ticketTodoProgress,
} from "./board-list-core.ts";
import {
  type BoardOrder,
  loadBoardOrder,
  moveTicket,
  saveBoardOrder,
  stepTicket,
  togglePin,
} from "./board-order.ts";
import { TicketStatus, TicketToggle } from "./board-shared.tsx";
import { createCompositionGuard } from "./composition-guard.ts";
import { useI18n } from "./i18n.tsx";
import { useNow } from "./project-events.tsx";
import { shortAge } from "./project-events-core.ts";
import { showToast } from "./toast.tsx";
import { ErrorLine } from "./ui.tsx";

const AGE_TICK_MS = 30_000;

function BoardMessage({ message }: { message: BoardListMessage }) {
  const { t } = useI18n();
  if (message.kind !== "worker") {
    const text = message.text || (message.kind === "services" && t("Background tasks"));
    return text ? (
      <span className="ticket-preview board-list-item-message" title={text}>
        {text}
      </span>
    ) : null;
  }
  const progress = message.progress ? `: ${message.progress}` : "";
  const more =
    message.more === 1 ? t("1 more Worker") : t("{count} more Workers", { count: message.more });
  return (
    <>
      <span className="ticket-preview board-list-item-message" title={message.title + progress}>
        <span className="board-list-worker-title">{message.title}</span>
        {progress}
      </span>
      {message.more > 0 && <span className="shrink-0 text-subtle">{more}</span>}
    </>
  );
}

export function BoardList({
  projectId,
  tickets,
  inbox,
  selection,
  open,
  openInboxItem,
  creating,
  setCreating,
}: {
  projectId: string;
  tickets: Ticket[];
  inbox: readonly InboxItem[];
  selection?: BoardSelection;
  open: (selection: BoardSelection) => void;
  openInboxItem: (item: InboxItem) => void;
  creating: boolean;
  setCreating: (creating: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [profile, setProfile] = useState("");
  const [earlierOpen, setEarlierOpen] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const [compositionGuard] = useState(() => createCompositionGuard());
  const { data: profilesData } = useQuery(api.getModelProfiles, 0, creating, {
    cacheKey: "model-profiles",
    staleTimeMs: 30_000,
  });
  useEffect(() => {
    if (creating) titleInput.current?.focus({ preventScroll: true });
  }, [creating]);
  const action = useAction();
  const now = useNow(AGE_TICK_MS);
  const [boardOrder, setBoardOrder] = useState<BoardOrder>(() => loadBoardOrder(projectId));
  const [dragId, setDragId] = useState<string>();
  const [dropId, setDropId] = useState<string>();
  function applyOrder(next: BoardOrder) {
    setBoardOrder(next);
    saveBoardOrder(projectId, next);
  }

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
      applyOrder({ order: moveTicket(boardOrder.order, ticket.id, 0), pinned: boardOrder.pinned });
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

  const { ongoing, recent, earlier } = useMemo(
    () => boardTicketGroups(tickets, boardOrder),
    [tickets, boardOrder],
  );

  function actionLabel(item: BoardListAction): string {
    if (item.kind === "services") return t("Manage services");
    if (item.kind === "report") return t("View full report");
    if (item.kind === "link") return t("Open link");
    if (item.item.kind === "question") return t("Answer");
    return t(item.item.kind === "review" ? "Review" : "Handle");
  }

  function runAction(ticketId: string, item: BoardListAction) {
    if (item.kind === "inbox") {
      openInboxItem(item.item);
      return;
    }
    const next = boardListActionSelection(ticketId, item);
    if (next) open(next);
  }

  function ticketCard(ticket: Ticket, reorderable = false) {
    const content = boardListContent(ticket, inbox);
    const todos = ticketTodoProgress(ticket);
    const pinned = boardOrder.pinned.includes(ticket.id);
    return (
      <article
        className="ticket-row board-list-item"
        data-status={ticket.status}
        data-dragging={(reorderable && dragId === ticket.id) || undefined}
        data-drop-target={
          (reorderable && dropId === ticket.id && dragId !== ticket.id) || undefined
        }
        key={ticket.id}
        onDragOver={
          reorderable && dragId && dragId !== ticket.id
            ? (event) => {
                event.preventDefault();
                setDropId(ticket.id);
              }
            : undefined
        }
        onDrop={
          reorderable
            ? (event) => {
                event.preventDefault();
                if (!dragId || dragId === ticket.id) return;
                const ids = ongoing.map((item) => item.id);
                const from = ids.indexOf(dragId);
                const to = ids.indexOf(ticket.id);
                if (from >= 0 && to >= 0)
                  applyOrder({
                    pinned: boardOrder.pinned,
                    order: moveTicket(ids, dragId, to),
                  });
                setDragId(undefined);
                setDropId(undefined);
              }
            : undefined
        }
      >
        {reorderable && (
          <button
            type="button"
            className="icon ticket-grip"
            draggable
            aria-label={t("Drag to reorder ticket")}
            title={t("Drag to reorder ticket")}
            onDragStart={(event) => {
              setDragId(ticket.id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", ticket.id);
            }}
            onDragEnd={() => {
              setDragId(undefined);
              setDropId(undefined);
            }}
            onKeyDown={(event) => {
              if (!event.altKey || event.ctrlKey || event.metaKey) return;
              const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
              if (!step) return;
              event.preventDefault();
              const next = stepTicket(
                boardOrder,
                ongoing.map((item) => item.id),
                ticket.id,
                step,
              );
              if (next === boardOrder) return;
              applyOrder(next);
              const grip = event.currentTarget;
              requestAnimationFrame(() => grip.focus({ preventScroll: true }));
            }}
          >
            <GripVertical />
          </button>
        )}
        <TicketToggle ticket={ticket} projectId={projectId} action={action} />
        <div className="board-list-item-content">
          <button
            type="button"
            className="ticket-open board-list-item-open"
            aria-current={selection?.kind === "ticket" && selection.id === ticket.id}
            onClick={() => open({ kind: "ticket", id: ticket.id })}
          >
            <span className="ticket-head">
              <span className="ticket-title">{ticket.title}</span>
              {todos.total > 0 && (
                <span className="ticket-todo-count" title={t("To-dos")}>
                  <ListChecks aria-hidden="true" />
                  {todos.completed}/{todos.total}
                </span>
              )}
              {pinned && <Pin className="ticket-pinned-mark" aria-hidden="true" />}
              <time className="ticket-age" dateTime={new Date(ticket.updatedAt).toISOString()}>
                {shortAge(ticket.updatedAt, now, locale)}
              </time>
            </span>
          </button>
          <div className="ticket-line board-list-item-line">
            <TicketStatus status={ticket.status} />
            <BoardMessage message={content.message} />
            {content.actions.length > 0 && (
              <span className="board-list-item-actions">
                {content.actions.map((item) => {
                  const label = actionLabel(item);
                  const key =
                    item.kind === "inbox"
                      ? item.item.id
                      : item.kind === "report"
                        ? `report-${item.run}`
                        : item.kind === "link"
                          ? item.href
                          : item.kind;
                  return item.kind === "link" ? (
                    <a
                      key={key}
                      className="board-list-action"
                      href={item.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={label}
                      title={label}
                    >
                      {content.actions.length === 1 && label}
                      <ArrowUpRight aria-hidden="true" />
                    </a>
                  ) : (
                    <button
                      key={key}
                      type="button"
                      className="board-list-action"
                      onClick={() => runAction(ticket.id, item)}
                    >
                      {label}
                    </button>
                  );
                })}
              </span>
            )}
          </div>
        </div>
        {reorderable && (
          <button
            type="button"
            className="icon ticket-pin"
            data-pinned={pinned || undefined}
            aria-pressed={pinned}
            aria-label={t(pinned ? "Unpin ticket" : "Pin ticket")}
            title={t(pinned ? "Unpin ticket" : "Pin ticket")}
            onClick={() =>
              applyOrder({
                order: boardOrder.order,
                pinned: togglePin(boardOrder.pinned, ticket.id),
              })
            }
          >
            {pinned ? <PinOff /> : <Pin />}
          </button>
        )}
      </article>
    );
  }

  return (
    <section className="board-list scroll" aria-label={t("Board")}>
      <form
        className="ticket-form"
        data-expanded={creating}
        onSubmit={(event) => {
          event.preventDefault();
          submitTicket(false);
        }}
        onKeyDownCapture={(event) => {
          if (compositionGuard.swallowKeyDown(event.key)) {
            event.preventDefault();
            return;
          }
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
            if (event.key === "Enter") event.preventDefault();
            return;
          }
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
            placeholder={t("New ticket…")}
            value={title}
            disabled={action.busy}
            onFocus={() => {
              if (!creating) setCreating(true);
            }}
            onChange={(event) => setTitle(event.target.value)}
            onCompositionEnd={() => compositionGuard.markCompositionEnd()}
            onKeyDown={(event) => {
              if (
                event.defaultPrevented ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              ) {
                return;
              }
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submitTicket(true);
              }
            }}
          />
          {!creating && (boardOrder.order.length > 0 || boardOrder.pinned.length > 0) && (
            <button
              type="button"
              className="icon ticket-order-reset"
              aria-label={t("Reset ticket order")}
              title={t("Reset ticket order")}
              onClick={() => applyOrder({ order: [], pinned: [] })}
            >
              <RotateCcw />
            </button>
          )}
        </div>
        {creating && (
          <>
            <textarea
              name="ticketDescription"
              aria-label={t("Ticket description")}
              placeholder={t("Description")}
              rows={2}
              value={body}
              disabled={action.busy}
              onChange={(event) => setBody(event.target.value)}
              onCompositionEnd={() => compositionGuard.markCompositionEnd()}
              onKeyDown={(event) => {
                if (
                  event.defaultPrevented ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                ) {
                  return;
                }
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
      {ongoing.length > 0 && (
        <section className="board-list-section" aria-label={t("In progress")}>
          <h2 className="board-list-heading">
            {t("In progress")}
            <span className="board-group-count">· {ongoing.length}</span>
          </h2>
          {ongoing.map((ticket) => ticketCard(ticket, true))}
        </section>
      )}
      {recent.length > 0 && (
        <section className="board-list-section" aria-label={t("Recent deliveries")}>
          <h2 className="board-list-heading">
            {t("Recent deliveries")}
            <span className="board-group-count">· {recent.length}</span>
          </h2>
          {recent.map((ticket) => ticketCard(ticket))}
        </section>
      )}
      {earlier.length > 0 && (
        <section className="board-list-section board-list-earlier" aria-label={t("Earlier work")}>
          <button
            type="button"
            className="board-group"
            aria-expanded={earlierOpen}
            onClick={() => setEarlierOpen(!earlierOpen)}
          >
            {t("Earlier work")}
            <span className="board-group-count">· {earlier.length}</span>
            <ChevronDown />
          </button>
          {earlierOpen && earlier.map((ticket) => ticketCard(ticket))}
        </section>
      )}
    </section>
  );
}
