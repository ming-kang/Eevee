import {
  type EeveeMessageRef,
  NoteId,
  type ProjectId,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import { BookOpen, CalendarDays, ChevronDown, Copy, Keyboard, Link, Search, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import type { BoardSelection } from "./board.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { shortcutLabel } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { useReadingMemory } from "./navigation.ts";
import { createNotebook } from "./note-editor.ts";
import { NoteOutlineView } from "./note-outline.tsx";
import { NoteBacklinks, NoteSearch } from "./note-results.tsx";
import { formatDay, messageNote, noteTitle } from "./note-tree.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import type { Quote } from "./quote.ts";
import { ToastHost } from "./toast.tsx";
import type { CollectMessage } from "./transcript.ts";
import { Empty, ErrorLine } from "./ui.tsx";

export type NotesRequest = {
  capture?: boolean;
  id?: NoteId;
  excerpt?: string;
  message?: Parameters<CollectMessage>[0];
};
const EARLIER_DAYS_STEP = 7;

function NotesShortcuts() {
  const { t } = useI18n();
  const { open, setOpen, popover, trigger, position } = usePickerPopover<HTMLDListElement>(
    "down",
    300,
    180,
    "center",
  );
  return (
    <>
      <button
        type="button"
        className="icon note-help"
        ref={trigger}
        aria-expanded={open}
        aria-label={t("Keyboard shortcuts")}
        title={t("Keyboard shortcuts")}
        onClick={() => setOpen(!open)}
      >
        <Keyboard />
      </button>
      {open && (
        <dl
          ref={popover}
          popover="manual"
          className="picker-surface picker-popover note-keys"
          style={position}
        >
          {(
            [
              ["New note", "Enter"],
              ["Line break", "Shift+Enter"],
              ["Indent", "Tab"],
              ["Outdent", "Shift+Tab"],
              ["Toggle to-do", "Mod+Enter"],
              ["Mention a ticket", "@"],
              ["Open Notes", "Alt+3"],
            ] as const
          ).map(([label, key]) => (
            <div key={label}>
              <dt>{t(label)}</dt>
              <dd>
                <kbd>{shortcutLabel(key)}</kbd>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

function DatePicker({ date, jump }: { date: string; jump: (date: string) => void }) {
  const { t } = useI18n();
  return (
    <span className="note-calendar" title={t("Go to date")}>
      <CalendarDays />
      <input
        type="date"
        name="notesJump"
        aria-label={t("Go to date")}
        value={date}
        max="9999-12-31"
        onChange={(event) => {
          const next = event.target.value;
          if (/^\d{4}-\d{2}-\d{2}$/.test(next)) jump(next);
        }}
      />
    </span>
  );
}

function Collect({
  message,
  projectId,
  destination,
  label,
  finish,
}: {
  message: NonNullable<NotesRequest["message"]>;
  projectId: ProjectId;
  destination: string | null;
  label: string;
  finish: () => void;
}) {
  const { t } = useI18n();
  const { run, busy, error } = useAction();
  function save(mode: "copy" | "link") {
    void run(async () => {
      await api.editNote(projectId, { in: destination, text: messageNote(message, mode) });
      finish();
    });
  }
  return (
    <div className="note-collect">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm">{noteTitle(message.text)}</div>
        <div className="truncate text-xs text-muted">
          {t("Note destination")} · {label}
        </div>
      </div>
      <button className="button" type="button" disabled={busy} onClick={() => save("link")}>
        <Link />
        {t("Save link")}
      </button>
      <button className="button primary" type="button" disabled={busy} onClick={() => save("copy")}>
        <Copy />
        {t("Save a copy")}
      </button>
      <ErrorLine message={error} />
    </div>
  );
}

export default memo(function NotesView({
  projectId,
  today,
  revision,
  tickets,
  request,
  close,
  openTicket,
  openMessage,
  quote,
}: {
  projectId: ProjectId;
  today: string;
  revision: number;
  tickets: readonly TicketSummary[];
  request: NotesRequest | null;
  close: () => void;
  openTicket: (selection: BoardSelection) => void;
  openMessage: (ref: EeveeMessageRef) => void;
  quote: Quote;
}) {
  const { t, locale } = useI18n();
  const [notebook] = useState(() =>
    createNotebook((root) => ({
      read: () => api.getNotes(projectId, root),
      write: (input) => api.editNote(projectId, input),
    })),
  );
  useEffect(() => {
    function guard(event: BeforeUnloadEvent) {
      if (notebook.unsaved()) event.preventDefault();
    }
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [notebook]);
  const dialog = useRef<HTMLDialogElement>(null);
  const stream = useRef<HTMLDivElement>(null);
  const reader = useReadingMemory<HTMLDivElement>("notes");
  const streamRef = useCallback(
    (element: HTMLDivElement | null) => {
      stream.current = element;
      reader(element);
    },
    [reader],
  );
  const [target, setTarget] = useState<string | null>();
  const [search, setSearch] = useState(false);
  const [capture, setCapture] = useState(false);
  const [shown, setShown] = useState(0);
  const focus = NoteId.is(target) ? target : undefined;
  const open = !!request;
  const loadDates = useCallback(
    (signal: AbortSignal) => api.listNoteDates(projectId, signal),
    [projectId],
  );
  const dates = useQuery(loadDates, revision, open && !focus && !search);
  const resolve = useCallback(
    async (signal: AbortSignal) => (focus ? api.getNote(projectId, focus, signal) : undefined),
    [projectId, focus],
  );
  const location = useQuery(resolve, revision, open && !!focus);
  const root = focus ? location.data?.root : target === undefined ? today : target;
  const earlier = focus
    ? []
    : (dates.data?.dates ?? []).filter((day) => root === null || (root && day < root));
  const sections = root === undefined ? [] : [root, ...earlier.slice(0, shown)];
  const visit = useCallback(
    (next: string | null) => {
      setSearch(false);
      setCapture(false);
      setTarget(next === today ? undefined : next);
      setShown(next === null ? EARLIER_DAYS_STEP : 0);
      if (stream.current) stream.current.scrollTop = 0;
    },
    [today],
  );
  const zoom = useCallback((id?: NoteId) => visit(id ?? root ?? null), [visit, root]);
  const visitTicket = useCallback(
    (id: TicketId) => openTicket({ kind: "ticket", id }),
    [openTicket],
  );
  const dismiss = useCallback(() => {
    dialog.current?.close();
    close();
  }, [close]);
  useEscapeLayer(open, () => {
    const input = document.activeElement;
    if (input instanceof HTMLTextAreaElement && input.value) input.blur();
    else if (search) setSearch(false);
    else if (focus) zoom();
    else dismiss();
  });
  useLayoutEffect(() => {
    const panel = dialog.current;
    if (!panel) return;
    if (!request) {
      panel.close();
      return;
    }
    if (!panel.open) panel.showModal();
    setSearch(false);
    if (request.id || request.capture || request.message) visit(request.id ?? today);
    setCapture(!!request.capture);
  }, [request, visit, today]);
  const offer = request?.message;
  return (
    <dialog
      ref={dialog}
      className="modal note-view"
      closedby="any"
      aria-label={t("Notes")}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLTextAreaElement) setCapture(false);
      }}
    >
      <header className="note-toolbar">
        <h1>
          <BookOpen />
          {t("Notes")}
        </h1>
        <button
          className="note-return"
          type="button"
          aria-pressed={!search && target === undefined}
          onClick={() => visit(today)}
        >
          {t("Today")}
        </button>
        <button
          className="note-return"
          type="button"
          aria-pressed={!search && target === null}
          onClick={() => visit(null)}
        >
          {t("All notes")}
        </button>
        <DatePicker date={root ?? today} jump={visit} />
        <button
          className="icon"
          type="button"
          aria-pressed={search}
          title={t("Search notes")}
          aria-label={t("Search notes")}
          onClick={() => setSearch(!search)}
        >
          <Search />
        </button>
        <NotesShortcuts />
        <button
          className="icon note-close"
          type="button"
          title={t("Close")}
          aria-label={t("Close")}
          onClick={dismiss}
        >
          <X />
        </button>
      </header>
      <div ref={streamRef} className="note-stream scroll">
        <div className="note-paper">
          {search && <NoteSearch projectId={projectId} revision={revision} visit={visit} />}
          {!search && (
            <>
              {focus && location.error ? (
                <Empty>{t("Quoted source is unavailable")}</Empty>
              ) : root === undefined ? (
                <Empty>{t("Loading…")}</Empty>
              ) : (
                sections.map((section, index) => (
                  <section
                    className="note-section"
                    key={section ?? "root"}
                    data-primary={index === 0}
                  >
                    {!focus && (
                      <header className="note-heading">
                        <h2>
                          <button type="button" onClick={() => visit(section)}>
                            {section === today && <span>{t("Today")}</span>}
                            {section ? (
                              <time dateTime={section}>
                                {formatDay(section, locale, { today, weekday: true })}
                              </time>
                            ) : (
                              t("Notes at root")
                            )}
                          </button>
                        </h2>
                      </header>
                    )}
                    <PanelBoundary resetKeys={[projectId, section, focus]}>
                      <NoteOutlineView
                        notebook={notebook}
                        projectId={projectId}
                        root={section}
                        today={today}
                        revision={revision}
                        open={open}
                        capture={capture && index === 0}
                        focusId={focus}
                        excerpt={focus === request?.id ? request?.excerpt : undefined}
                        zoom={zoom}
                        tickets={tickets}
                        openTicket={visitTicket}
                        quote={quote}
                      />
                    </PanelBoundary>
                  </section>
                ))
              )}
              {focus && open && location.data && !location.error && (
                <NoteBacklinks
                  projectId={projectId}
                  revision={revision}
                  id={focus}
                  visit={visit}
                  openMessage={openMessage}
                />
              )}
              {!focus && <ErrorLine message={dates.error} />}
              {earlier.length > shown && (
                <button
                  type="button"
                  className="note-more"
                  onClick={() => setShown(shown + EARLIER_DAYS_STEP)}
                >
                  <ChevronDown />
                  {t("Show earlier days")}
                </button>
              )}
              <button
                type="button"
                className="note-space"
                tabIndex={-1}
                aria-label={t("New note")}
                onClick={() =>
                  stream.current?.querySelector<HTMLTextAreaElement>(".note-tail textarea")?.focus()
                }
              />
            </>
          )}
        </div>
      </div>
      {offer && !search && root !== undefined && !location.error && (
        <Collect
          message={offer}
          projectId={projectId}
          destination={focus ?? root}
          label={location.data ? noteTitle(location.data.note.text) : (root ?? t("Notes at root"))}
          finish={dismiss}
        />
      )}
      <ToastHost inDialog />
    </dialog>
  );
});
