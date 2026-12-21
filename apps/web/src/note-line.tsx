import {
  formatEeveeRef,
  isNoteDate,
  type NoteId,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import {
  CalendarArrowUp,
  CalendarDays,
  Check,
  ChevronRight,
  Ellipsis,
  FolderRoot,
  Link,
  List,
  ListIndentDecrease,
  ListIndentIncrease,
  ListTodo,
  MessageSquare,
  Pencil,
  Quote,
  Ticket,
  Trash2,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { TicketStatus } from "./board-shared.tsx";
import { insertMention, mentionGroups, type Reference, referenceAt } from "./composer-mentions.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import type { Change, EditableNode, NoteEditor } from "./note-editor.ts";
import { type indentPlacement, linkedNoteParts, nextNoteTodo } from "./note-tree.ts";
import { usePickerPopover } from "./picker-popover.ts";
import { ConfirmDialog, useCopyFeedback } from "./ui.tsx";

type LineProps = {
  node: EditableNode;
  depth: number;
  childrenCount: number;
  tail: boolean;
  empty: boolean;
  editor: NoteEditor;
  tickets: readonly TicketSummary[];
  openTicket: (id: TicketId) => void;
  root: string | null;
  today: string;
  focused: boolean;
  quote: (subtree: boolean) => void;
  zoom: () => void;
  indent: () => ReturnType<typeof indentPlacement>;
  outdent: () => ReturnType<typeof indentPlacement>;
  split: (start: number, end: number) => void;
  backspace: () => void;
};

function LineMenu({
  childrenCount,
  indent,
  outdent,
  root,
  today,
  node,
  quote,
  noteId,
  save,
}: Pick<LineProps, "childrenCount" | "indent" | "outdent" | "root" | "today" | "node" | "quote"> & {
  noteId: NoteId;
  save: (change: Change) => void;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, trigger, popover, position } = usePickerPopover(
    "down",
    224,
    180,
    "end",
  );
  const { copy } = useCopyFeedback("Link copied");
  const [confirm, setConfirm] = useState(false);
  useLayoutEffect(() => {
    if (open) popover.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [open, popover]);
  const remove = () => save({ remove: true, recursive: true });
  function move(container: string | null) {
    close();
    save({ in: container });
  }
  return (
    <>
      <button
        type="button"
        className="icon"
        ref={trigger}
        aria-expanded={open}
        aria-label={t("Note actions")}
        title={t("Note actions")}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis />
      </button>
      {open && (
        <div
          className="picker-surface picker-popover note-menu"
          ref={popover}
          popover="manual"
          style={position}
        >
          {(
            [
              ["Indent", ListIndentIncrease, indent()],
              ["Outdent", ListIndentDecrease, outdent()],
            ] as const
          ).map(([label, Icon, placement]) => (
            <button
              className="picker-row"
              type="button"
              key={label}
              disabled={!placement}
              onClick={() => {
                close(true);
                if (placement) save(placement);
              }}
            >
              <Icon />
              {t(label)}
            </button>
          ))}
          <button
            type="button"
            className="picker-row"
            onClick={() => {
              close(true);
              void copy(`[${noteId}](${formatEeveeRef({ kind: "note", noteId })})`);
            }}
          >
            <Link />
            {t("Copy note link")}
          </button>
          <button
            type="button"
            className="picker-row"
            onClick={() => {
              close();
              quote(true);
            }}
          >
            <MessageSquare />
            {t("Discuss subtree")}
          </button>
          {(node.parentId || root !== null) && (
            <button type="button" className="picker-row" onClick={() => move(null)}>
              <FolderRoot />
              {t("Move to root")}
            </button>
          )}
          {(node.parentId || root !== today) && (
            <button type="button" className="picker-row" onClick={() => move(today)}>
              <CalendarArrowUp />
              {t("Move to today")}
            </button>
          )}
          <form
            className="picker-row note-move-date"
            onSubmit={(event) => {
              event.preventDefault();
              const date = new FormData(event.currentTarget).get("date");
              if (typeof date === "string" && isNoteDate(date)) move(date);
            }}
          >
            <CalendarDays />
            <input
              type="date"
              name="date"
              aria-label={t("Move to date")}
              required
              max="9999-12-31"
            />
            <button type="submit" className="icon" title={t("Confirm")} aria-label={t("Confirm")}>
              <Check />
            </button>
          </form>
          <button
            type="button"
            className="picker-row note-remove"
            onClick={() => {
              close();
              if (childrenCount) setConfirm(true);
              else remove();
            }}
          >
            <Trash2 />
            {t("Delete note")}
          </button>
        </div>
      )}
      {confirm && (
        <ConfirmDialog
          title={t("Delete note")}
          message={t("Delete this note and its children?")}
          confirm={t("Delete")}
          onClose={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            remove();
          }}
        />
      )}
    </>
  );
}

function LinkedText({
  parts,
  source,
  openTicket,
  edit,
}: {
  source?: string;
  parts?: NonNullable<ReturnType<typeof linkedNoteParts<TicketSummary>>>;
  openTicket: (id: TicketId) => void;
  edit: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="note-linked">
      <div>
        {source !== undefined ? (
          <Markdown source={source} />
        ) : (
          parts?.map(({ text, offset, ticket }) => {
            return ticket ? (
              <button
                key={offset}
                type="button"
                className="note-mention"
                title={ticket.title}
                onClick={() => openTicket(ticket.id)}
              >
                <Ticket />
                <span className="truncate">{ticket.title}</span>
                <TicketStatus status={ticket.status} />
              </button>
            ) : (
              <button type="button" key={offset} className="note-fragment" onClick={edit}>
                {text}
              </button>
            );
          })
        )}
      </div>
      <button
        className="icon"
        type="button"
        aria-label={t("Edit note")}
        title={t("Edit note")}
        onClick={edit}
      >
        <Pencil />
      </button>
    </div>
  );
}

function moveCaret(event: KeyboardEvent<HTMLTextAreaElement>) {
  const input = event.currentTarget;
  if (
    event.shiftKey ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    input.selectionStart !== input.selectionEnd
  )
    return;
  const up = event.key === "ArrowUp";
  if (input.selectionStart !== (up ? 0 : input.value.length)) return;
  const row = input.closest(".note-row");
  const next = up ? row?.previousElementSibling : row?.nextElementSibling;
  if (!next) return;
  event.preventDefault();
  const target = next.querySelector("textarea");
  if (!target) {
    next.querySelector<HTMLButtonElement>(".note-linked > .icon")?.click();
    return;
  }
  target.focus();
  const caret = up ? target.value.length : 0;
  target.setSelectionRange(caret, caret);
}

export function NoteLine({
  node,
  depth,
  childrenCount,
  tail,
  empty,
  editor,
  tickets,
  openTicket,
  root,
  today,
  focused,
  quote,
  zoom,
  indent,
  outdent,
  split,
  backspace,
}: LineProps) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [guard] = useState(() => createCompositionGuard());
  const debounce = useRef<number>(undefined);
  const composing = useRef(false);
  const [reference, setReference] = useState<Reference>();
  const [selected, setSelected] = useState(0);
  const listId = useId();
  const picker = usePickerPopover<HTMLDivElement, HTMLTextAreaElement>("down", 320);
  const input = picker.trigger;
  const { id, text, todo } = node;
  const conflict = editor.hasConflict(id);
  const saved = editor.isSaved(id);
  const preview = saved && !editing && !conflict;
  const linked = preview && linkedNoteParts(text, tickets);
  const markdown = preview && (focused || text.includes("eevee:"));
  const matches = reference ? mentionGroups(reference.query, tickets, [])[0].items : [];
  const suggesting = picker.open && matches.length > 0;
  const active = Math.min(selected, matches.length - 1);
  useEffect(() => () => window.clearTimeout(debounce.current), []);
  useLayoutEffect(() => {
    const field = input.current;
    if (editing && field && field !== document.activeElement) field.focus();
  }, [editing, input]);
  function change(patch: Change) {
    editor.change(id, { ...(tail ? { parentId: node.parentId } : {}), ...patch });
  }
  function save(patch: Change) {
    change(patch);
    void editor.flush();
  }
  function suggest(value: string, caret: number) {
    const match = referenceAt(value, caret);
    setReference(match);
    setSelected(0);
    picker.setOpen(!!match && mentionGroups(match.query, tickets, [])[0].items.length > 0);
  }
  function update(value: string, caret: number) {
    change({ text: value });
    window.clearTimeout(debounce.current);
    if (composing.current) return;
    debounce.current = window.setTimeout(() => void editor.flush(), 750);
    suggest(value, caret);
  }
  function choose(index: number) {
    const match = matches[index];
    if (!reference || !match) return;
    const inserted = insertMention(text, reference, { kind: "ticket", token: `@${match.key}` });
    update(inserted.text, inserted.cursor);
    requestAnimationFrame(() => input.current?.setSelectionRange(inserted.cursor, inserted.cursor));
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (guard.swallowKeyDown(event.key)) {
      event.preventDefault();
      return;
    }
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (suggesting && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setSelected(
        (active + matches.length + (event.key === "ArrowDown" ? 1 : -1)) % matches.length,
      );
      return;
    }
    if (suggesting && !event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
      event.preventDefault();
      choose(active);
      return;
    }
    if (event.key === "s" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void editor.flush();
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      moveCaret(event);
      return;
    }
    if (conflict) return;
    if (focused && event.key === "Enter" && !event.metaKey && !event.ctrlKey) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) save({ todo: nextNoteTodo(todo) });
      else if (text.trim())
        split(event.currentTarget.selectionStart, event.currentTarget.selectionEnd);
      else if (todo) save({ todo: null });
      else {
        const placement = outdent();
        if (placement) save(placement);
        else event.currentTarget.blur();
      }
    } else if (event.key === "Tab") {
      const placement = event.shiftKey ? outdent() : indent();
      if (placement) {
        event.preventDefault();
        save(placement);
      }
    } else if (event.key === "Backspace" && !text && !childrenCount) {
      event.preventDefault();
      backspace();
    }
  }
  const todoLabel = t(todo === undefined ? "Make to-do" : "Remove checkbox");
  return (
    <li
      className={`note-row${tail ? " note-tail" : ""}`}
      data-focused={focused || undefined}
      data-done={todo === "done" || undefined}
      data-folded={node.folded}
      data-nested={depth > 0 || undefined}
      style={{ marginInlineStart: `min(${depth * 1.5}rem, 40%)` }}
    >
      {!focused && childrenCount > 0 && (
        <button
          type="button"
          className="note-fold"
          aria-expanded={!node.folded}
          aria-label={t(node.folded ? "Expand" : "Collapse")}
          onClick={() => change({ folded: !node.folded })}
        >
          <ChevronRight />
        </button>
      )}
      <button
        className="note-bullet"
        type="button"
        disabled={!saved || focused}
        aria-label={t("Focus on this note")}
        title={saved ? t("Focus on this note") : undefined}
        onClick={zoom}
      />
      {todo !== undefined && (
        <input
          type="checkbox"
          aria-label={t("Done")}
          checked={todo === "done"}
          onChange={(event) => save({ todo: event.target.checked ? "done" : "todo" })}
        />
      )}
      <div className="note-content">
        {markdown || linked ? (
          <LinkedText
            parts={linked || undefined}
            source={markdown ? text : undefined}
            openTicket={openTicket}
            edit={() => setEditing(true)}
          />
        ) : (
          <textarea
            ref={input}
            className="note-text"
            name={`note-${id}`}
            rows={1}
            aria-label={t(tail ? "New note" : "Note text")}
            placeholder={
              empty && tail ? t("Write a thought, or type @ to link a ticket…") : undefined
            }
            aria-autocomplete="list"
            aria-controls={suggesting ? listId : undefined}
            aria-activedescendant={suggesting ? `${listId}-${active}` : undefined}
            value={text}
            onFocus={() => setEditing(true)}
            onChange={(event) =>
              update(event.currentTarget.value, event.currentTarget.selectionStart)
            }
            onBlur={() => {
              setEditing(false);
              window.clearTimeout(debounce.current);
              picker.close();
              setReference(undefined);
              void editor.finish(id);
            }}
            onCompositionStart={() => {
              composing.current = true;
              window.clearTimeout(debounce.current);
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              guard.markCompositionEnd();
              update(event.currentTarget.value, event.currentTarget.selectionStart);
            }}
            onSelect={(event) => {
              if (suggesting && event.currentTarget.selectionStart !== reference?.end)
                picker.close();
            }}
            onKeyDown={keyDown}
          />
        )}
        {suggesting && (
          <div
            className="picker-surface picker-popover"
            ref={picker.popover}
            popover="manual"
            style={picker.position}
          >
            <div
              className="picker-scroll scroll"
              id={listId}
              role="listbox"
              aria-label={t("Open Tickets")}
            >
              {matches.map((item, index) => (
                <button
                  type="button"
                  className="picker-row"
                  role="option"
                  id={`${listId}-${index}`}
                  key={item.key}
                  aria-selected={active === index}
                  tabIndex={-1}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => setSelected(index)}
                  onClick={() => choose(index)}
                >
                  <Ticket />
                  <span className="truncate">{item.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {conflict && (
          <div className="note-conflict" role="status">
            {t("This note changed elsewhere")}
            <button type="button" onClick={() => editor.discard(id)}>
              {t("Use saved version")}
            </button>
            <button type="button" onClick={() => void editor.keep(id)}>
              {t("Keep mine")}
            </button>
          </div>
        )}
      </div>
      {!conflict && (
        <div className="note-actions">
          <button
            type="button"
            className="icon"
            aria-label={todoLabel}
            title={todoLabel}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              save({ todo: todo === undefined ? "todo" : null });
              if (!saved) input.current?.focus();
            }}
          >
            {todo === undefined ? <ListTodo /> : <List />}
          </button>
          {saved && (
            <>
              <button
                type="button"
                className="icon"
                title={t("Quote in chat")}
                aria-label={t("Quote in chat")}
                disabled={!text.trim()}
                onClick={() => quote(false)}
              >
                <Quote />
              </button>
              <LineMenu
                childrenCount={childrenCount}
                root={root}
                today={today}
                node={node}
                noteId={editor.idOf(id)}
                quote={quote}
                indent={indent}
                outdent={outdent}
                save={save}
              />
            </>
          )}
        </div>
      )}
    </li>
  );
}
