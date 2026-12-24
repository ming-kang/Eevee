import {
  type EeveeMessageRef,
  isHistoryMessage,
  MARK_TEXT_LIMIT,
  type ProjectId,
  type TicketId,
  type TreeQuery,
  type TreeRow,
} from "@eevee/protocol";
import { Bookmark, Check, ChevronRight, Link, Search, X } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import {
  canLink,
  editMark,
  type MarkDraft,
  pageQuery,
  toggleReference,
  treeFocus,
  treeGroups,
  treePreview,
  treeSelection,
} from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import type { MessageFocus } from "./quote.ts";
import { formatMessageTime } from "./transcript.ts";
import { Dialog, Empty, ErrorLine, Loading } from "./ui.tsx";

const modes = [
  ["dialogue", "Conversation"],
  ["user", "My messages"],
  ["marked", "Marked"],
  ["all", "All"],
] as const;
const sources = {
  user: "You",
  assistant: "Router",
  worker: "Worker",
  dispatch: "Dispatch",
  reply: "Reply",
  question: "Question",
  tool: "Tool",
  compaction: "Compaction",
  task: "Task",
} as const;

type TreeProps = {
  projectId: ProjectId;
  editEntryId?: number;
  search?: string;
  close: () => void;
  openMessage: (focus: MessageFocus | EeveeMessageRef) => void;
  openTicket: (id: TicketId) => void;
};

export default function HistoryTree({
  projectId,
  editEntryId,
  search = "",
  close,
  openMessage,
  openTicket,
}: TreeProps) {
  const { t, locale } = useI18n();
  const [text, setText] = useState(search);
  const [query, setQuery] = useState<TreeQuery>({
    mode: "dialogue",
    around: editEntryId,
    ...(search && { query: search }),
  });
  const [anchor, setAnchor] = useState<Pick<TreeRow, "entryId" | "workerId"> | undefined>(
    editEntryId ? { entryId: editEntryId } : undefined,
  );
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState<MarkDraft>();
  const [revision, refresh] = useState(0);
  const action = useAction();
  const { data: page, error } = useQuery(
    useCallback(
      (signal: AbortSignal) => api.getRouterTree(projectId, query, signal),
      [projectId, query],
    ),
    revision,
  );
  const { months, visible } = treeGroups(page?.rows ?? [], folded);
  const selected = treeSelection(visible, anchor?.entryId, anchor?.workerId);
  const initial = page?.rows.find((row) => row.entryId === editEntryId);
  useEffect(() => {
    if (initial) setDraft((previous) => previous ?? editMark(initial));
  }, [initial]);
  useEffect(() => {
    if (text.trim() === (query.query ?? "")) return;
    const timer = window.setTimeout(() => {
      setQuery(({ mode, date }) => ({ mode, date, query: text.trim() || undefined }));
      setAnchor(undefined);
      setFolded(new Set());
    }, 160);
    return () => window.clearTimeout(timer);
  }, [text, query.query]);

  function navigate(next: TreeQuery) {
    setQuery(next);
    setAnchor(next.around ? { entryId: next.around } : undefined);
    setFolded(new Set());
  }

  function cancel() {
    if (action.busy) return;
    if (editEntryId || !draft) return close();
    action.clear();
    setDraft(undefined);
  }

  function save(mark: MarkDraft, remove = false) {
    void action.run(async () => {
      const {
        target: { entryId },
        text,
        references,
      } = mark;
      await api.markRouterMessage(
        projectId,
        remove ? { entryId, remove } : { entryId, text, references },
      );
      if (editEntryId) return close();
      setDraft(undefined);
      refresh((n) => n + 1);
    });
  }

  function choose(row: TreeRow) {
    if (draft) {
      if (!action.busy) setDraft(toggleReference(draft, row));
      return;
    }
    if (!page) return;
    close();
    if (row.source === "dispatch" && row.ticketId) openTicket(row.ticketId);
    else openMessage(treeFocus(row, page.conversationId));
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!selected || event.nativeEvent.isComposing || text.trim() !== (query.query ?? "")) return;
    if (event.key === "Enter") {
      event.preventDefault();
      choose(selected);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = visible[visible.indexOf(selected) + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) setAnchor(next);
    }
  }

  function branch(key: string, label: string) {
    return (
      <button
        type="button"
        className="tree-branch"
        aria-expanded={!folded.has(key)}
        onClick={() => {
          const next = new Set(folded);
          if (!next.delete(key)) next.add(key);
          setFolded(next);
        }}
      >
        <ChevronRight aria-hidden="true" />
        {label}
      </button>
    );
  }

  function openRelated(entryId: number) {
    close();
    openMessage({ kind: "message", entryId });
  }

  return (
    <Dialog title={t("History tree")} className="history-tree" onClose={cancel}>
      <div className="tree-controls">
        <div className="segments">
          {modes.map(([mode, label]) => (
            <button
              type="button"
              key={mode}
              className="tab"
              aria-pressed={query.mode === mode}
              onClick={() =>
                navigate({
                  mode,
                  date: query.date,
                  query: query.query,
                  around: anchor?.entryId ?? selected?.entryId,
                })
              }
            >
              {t(label)}
            </button>
          ))}
        </div>
        <input
          type="date"
          aria-label={t("Filter by date")}
          value={query.date ?? ""}
          onChange={(event) =>
            navigate({
              mode: query.mode,
              query: query.query,
              date: event.target.value || undefined,
            })
          }
        />
      </div>
      <div className="palette-input">
        <Search aria-hidden="true" />
        <input
          data-autofocus=""
          type="search"
          maxLength={256}
          placeholder={t("Search messages and marks")}
          aria-label={t("Search messages and marks")}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={keyDown}
        />
      </div>
      <ErrorLine
        message={
          error ||
          (page && editEntryId && !draft && !initial
            ? t("This message is no longer available.")
            : undefined)
        }
      />
      <div className="tree-results scroll">
        {!page && !error && <Loading />}
        {page?.newer && (
          <button
            type="button"
            className="tree-page"
            onClick={() => navigate(pageQuery(query, page, "newer"))}
          >
            {t("Newer")}
          </button>
        )}
        {page && !page.rows.length && <Empty>{t("No matching history.")}</Empty>}
        {months.map(({ month, days }) => (
          <section key={month}>
            {branch(
              month,
              new Date(`${month}-01T00:00`).toLocaleDateString(locale, {
                year: "numeric",
                month: "long",
              }),
            )}
            {!folded.has(month) &&
              days.map(({ date, items }) => (
                <div key={date} className="tree-day">
                  {branch(
                    date,
                    new Date(`${date}T00:00`).toLocaleDateString(locale, {
                      month: "short",
                      day: "numeric",
                      weekday: "short",
                    }),
                  )}
                  {!folded.has(date) && (
                    <ul>
                      {items.map((row) => (
                        <HistoryRow
                          key={`${row.entryId}:${row.workerId ?? row.source}`}
                          row={row}
                          active={row === selected}
                          draft={draft}
                          select={setAnchor}
                          choose={choose}
                          edit={setDraft}
                          openRelated={openRelated}
                        />
                      ))}
                    </ul>
                  )}
                </div>
              ))}
          </section>
        ))}
        {page?.older && (
          <button
            type="button"
            className="tree-page"
            onClick={() => navigate(pageQuery(query, page, "older"))}
          >
            {t("Older")}
          </button>
        )}
      </div>
      {draft && (
        <MarkEditor draft={draft} setDraft={setDraft} action={action} save={save} cancel={cancel} />
      )}
    </Dialog>
  );
}

function HistoryRow({
  row,
  active,
  draft,
  select,
  choose,
  edit,
  openRelated,
}: {
  row: TreeRow;
  active: boolean;
  draft?: MarkDraft;
  select: (row: TreeRow) => void;
  choose: (row: TreeRow) => void;
  edit: (mark: MarkDraft) => void;
  openRelated: (id: number) => void;
}) {
  const { t } = useI18n();
  const current = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (active) current.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const { entryId, source, marks } = row;
  const mine = marks.some((mark) => mark.author === "user");
  const link = draft && isHistoryMessage(row) && draft.target.entryId !== entryId;
  const linked = draft?.references.includes(entryId);
  const label = t(mine ? "Edit mark" : "Mark message");
  return (
    <li ref={current} className="tree-entry" data-active={active}>
      <div className="tree-line">
        <button
          type="button"
          className="tree-main"
          onClick={() => choose(row)}
          onFocus={() => select(row)}
          aria-current={active}
          aria-pressed={link ? linked : undefined}
          disabled={!!draft && !canLink(draft, row)}
        >
          {link && (
            <span className="tree-check">
              <span className="sr-only">{t("Link message {id}", { id: entryId })}</span>
              {linked ? <Check aria-hidden="true" /> : <Link aria-hidden="true" />}
            </span>
          )}
          <span className="tree-time">{formatMessageTime(row.at)}</span>
          <span className="tree-source">
            {t(sources[source])}
            {row.ticketId && ` · ${row.ticketId}`}
            {row.workerId && ` · ${row.workerId}`}
          </span>
          <span className="tree-preview">{treePreview(row)}</span>
        </button>
        {!draft && isHistoryMessage(row) && (
          <button
            type="button"
            className="icon"
            title={label}
            aria-label={label}
            onClick={() => {
              select(row);
              edit(editMark(row));
            }}
          >
            <Bookmark fill={mine ? "currentColor" : "none"} />
          </button>
        )}
      </div>
      {marks.map(({ author, text, references }) => (
        <div className="tree-mark" key={author}>
          <Bookmark aria-hidden="true" />
          <div>
            <strong>{t(author === "user" ? "You" : "Router")}</strong>
            {text && ` · ${text}`}
            {references.map((id) => (
              <button
                type="button"
                key={id}
                disabled={!!draft}
                aria-label={t("Open message {id}", { id })}
                onClick={() => openRelated(id)}
              >
                m-{id}
              </button>
            ))}
          </div>
        </div>
      ))}
    </li>
  );
}

function MarkEditor({
  draft,
  setDraft,
  action,
  save,
  cancel,
}: {
  draft: MarkDraft;
  setDraft: (draft: MarkDraft) => void;
  action: ReturnType<typeof useAction>;
  save: (mark: MarkDraft, remove?: boolean) => void;
  cancel: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="mark-editor">
      <div className="truncate">{treePreview(draft.target)}</div>
      <textarea
        ref={focusEditor}
        rows={2}
        maxLength={MARK_TEXT_LIMIT}
        disabled={action.busy}
        aria-label={t("Edit mark")}
        placeholder={t("Add a note")}
        value={draft.text}
        onChange={(event) => setDraft({ ...draft, text: event.target.value })}
      />
      {draft.references.length > 0 && (
        <div className="mark-links">
          {draft.references.map((id) => (
            <button
              type="button"
              key={id}
              disabled={action.busy}
              aria-label={t("Remove {name}", { name: `m-${id}` })}
              onClick={() =>
                setDraft({
                  ...draft,
                  references: draft.references.filter((value) => value !== id),
                })
              }
            >
              m-{id}
              <X />
            </button>
          ))}
        </div>
      )}
      <ErrorLine message={action.error} />
      <div className="flex justify-end gap-2">
        {draft.target.marks.some((mark) => mark.author === "user") && (
          <button
            type="button"
            className="button mr-auto"
            disabled={action.busy}
            onClick={() => save(draft, true)}
          >
            {t("Remove mark")}
          </button>
        )}
        <button type="button" className="button" disabled={action.busy} onClick={cancel}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={action.busy}
          onClick={() => save(draft)}
        >
          {t("Save")}
        </button>
      </div>
    </div>
  );
}

function focusEditor(element: HTMLTextAreaElement | null) {
  element?.focus();
}
