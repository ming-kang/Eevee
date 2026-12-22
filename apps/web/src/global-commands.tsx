import type {
  ProjectId,
  ResolveProjectFileQuery,
  ResolveProjectFileResponse,
  TicketSummary,
  WorkspaceFile,
} from "@eevee/protocol";
import { MessagesSquare, Search } from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import {
  filterCommands,
  filterQuickOpen,
  parseQuickOpen,
  type QuickOpenCandidate,
  rememberRecent,
  withFoundTickets,
  withRecent,
} from "./command-palette.ts";
import { problemText } from "./error-messages.ts";
import { useOverlay } from "./escape-stack.ts";
import { FileIcon } from "./file-icon.tsx";
import { type Command, commandGroups, shortcutLabel } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { readStorageJson, writeStorage } from "./storage.ts";
import { useTicketSearch } from "./ticket-search.ts";
import { ToastHost } from "./toast.tsx";
import { Dialog, useModal } from "./ui.tsx";

export {
  type Command,
  compactConversationCommand,
  settingsCommands,
} from "./global-commands-core.ts";

const RECENT_COMMANDS_KEY = "eevee:recent-commands";

function recentCommands() {
  const stored = readStorageJson(RECENT_COMMANDS_KEY);
  return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
}

export function CommandPalette({
  items,
  tickets,
  searchHistory,
  close,
}: {
  items: readonly Command[];
  searchHistory?: (query: string) => void;
  tickets?: { projectId: ProjectId; command: (ticket: TicketSummary) => Command };
  close: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const search = useTicketSearch(tickets?.projectId, query);
  const found = tickets ? search.tickets.map(tickets.command) : [];
  const [recent] = useState(recentCommands);
  const words = query.trim();
  const listed = words ? items : withRecent(items, recent, t("Recently used"));
  const filtered = withFoundTickets<Command>(filterCommands(listed, query), found, query);
  if (words && searchHistory)
    filtered.push({
      id: "search-history",
      group: t("Conversation"),
      label: t("Search the conversation for “{text}”", { text: words }),
      icon: <MessagesSquare aria-hidden="true" />,
      run: () => searchHistory(words),
    });
  const chosen = filtered.findIndex(({ id }) => id === selectedId);
  const selected = chosen < 0 ? Math.min(0, filtered.length - 1) : chosen;
  const scrollSelected = useRef(false);
  useOverlay(true, close);
  useModal(dialog);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when keyboard selection changes.
  useEffect(() => {
    if (!scrollSelected.current) return;
    scrollSelected.current = false;
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function choose(item: Command | undefined) {
    if (!item) return;
    if (!item.ticketId && item.id !== "search-history")
      writeStorage(RECENT_COMMANDS_KEY, JSON.stringify(rememberRecent(recent, item.id)));
    close();
    item.run();
  }

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      choose(filtered[selected]);
    } else if (filtered.length > 1 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      scrollSelected.current = true;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelectedId(filtered[(selected + step + filtered.length) % filtered.length]?.id);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="modal command-palette"
      aria-label={t("Command palette")}
      onCancel={close}
      onKeyDown={onKeyDown}
    >
      <div className="palette-input">
        <Search aria-hidden="true" />
        <input
          name="commandSearch"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={selected >= 0 ? `${listId}-${selected}` : undefined}
          aria-label={t("Search commands")}
          placeholder={t("Search tickets, projects, or commands…")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedId(undefined);
          }}
        />
        <kbd>Esc</kbd>
      </div>
      <div className="palette-results">
        {!filtered.length && !search.error && (
          <p className="empty" data-pending={search.pending || undefined}>
            {t(search.pending ? "Searching…" : "No matching commands.")}
          </p>
        )}
        <div role="listbox" id={listId} aria-label={t("Command palette")}>
          {commandGroups(filtered).map(({ group, items }) => (
            <fieldset key={items[0]?.item.id} aria-label={group}>
              <h3 role="presentation">{group}</h3>
              {items.map(({ item, row }) => (
                <button
                  key={item.id}
                  ref={row === selected ? activeRow : undefined}
                  type="button"
                  role="option"
                  className="row"
                  tabIndex={-1}
                  id={`${listId}-${row}`}
                  aria-selected={row === selected}
                  onMouseMove={() => setSelectedId(item.id)}
                  onClick={() => choose(item)}
                >
                  {item.icon}
                  <span className="grow truncate">{item.label}</span>
                  {item.detail && <span className="palette-detail">{item.detail}</span>}
                  {item.keys && <kbd>{shortcutLabel(item.keys)}</kbd>}
                </button>
              ))}
            </fieldset>
          ))}
        </div>
        {search.more && (
          <p className="palette-note">
            {t("More tickets match. Add a word to narrow the search.")}
          </p>
        )}
        {search.error && (
          <p className="palette-note" role="alert">
            {t("Couldn’t search older tickets.")} {problemText(search.error, t)}
          </p>
        )}
      </div>
      <ToastHost inDialog />
    </dialog>
  );
}

const QUICK_OPEN_LIMIT = 100;

type QuickOpenFile = QuickOpenCandidate & { id: string; file: WorkspaceFile; detail?: string };

export function QuickOpen({
  projectId,
  openFiles = [],
  openFile,
  openAt,
  resolveFile,
  close,
}: {
  projectId: ProjectId;
  openFiles?: readonly WorkspaceFile[];
  openFile: (file: WorkspaceFile) => void;
  openAt: (file: WorkspaceFile, line: number) => void;
  resolveFile: (ref: ResolveProjectFileQuery) => Promise<ResolveProjectFileResponse>;
  close: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const scrollSelected = useRef(false);
  const { search, line } = useMemo(() => parseQuickOpen(query), [query]);
  useOverlay(true, close);
  useModal(dialog);

  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(search), search ? 100 : 0);
    return () => clearTimeout(timer);
  }, [search]);

  const loadFiles = useCallback(
    async (signal: AbortSignal) => {
      const { files } = await api.listProjectFiles(projectId, {
        ...(settledQuery ? { q: settledQuery } : {}),
        limit: QUICK_OPEN_LIMIT,
        signal,
      });
      return files;
    },
    [projectId, settledQuery],
  );
  const settled = search === settledQuery;
  const fileSearch = useQuery(loadFiles, attempt, settled, {
    cacheKey: `quick-open:${projectId}:${settledQuery}`,
    staleTimeMs: 10_000,
  });
  const found = settled ? fileSearch.data : undefined;
  const [lastFound, setLastFound] = useState<readonly WorkspaceFile[]>();
  if (found && found !== lastFound) setLastFound(found);
  const loadExact = useCallback(async () => {
    const target = await resolveFile({ path: settledQuery }).catch(() => undefined);
    return target && "file" in target ? [target.file] : [];
  }, [resolveFile, settledQuery]);
  const exact = useQuery(loadExact, 0, found?.length === 0 && settledQuery !== "");
  const files = found?.length === 0 ? (exact.data ?? found) : (found ?? lastFound);
  const error = settled && fileSearch.error;
  const loading = !found || (found.length === 0 && settledQuery !== "" && !exact.data);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const fileEntries: QuickOpenFile[] = [];
    for (const file of [...openFiles, ...(files ?? [])]) {
      const id = `file:${file.workspace}:${file.path}`;
      if (seen.has(id)) continue;
      seen.add(id);
      fileEntries.push({
        id,
        name: file.name,
        path: file.label,
        detail: file.dir || undefined,
        file,
      });
    }
    return filterQuickOpen(fileEntries, search);
  }, [files, openFiles, search]);

  const selected = items.length ? Math.min(index, items.length - 1) : -1;

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when keyboard selection changes.
  useEffect(() => {
    if (!scrollSelected.current) return;
    scrollSelected.current = false;
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function choose(item: QuickOpenFile | undefined) {
    if (!item) return;
    close();
    if (line) openAt(item.file, line);
    else openFile(item.file);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      choose(items[selected]);
    } else if (items.length > 1 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      scrollSelected.current = true;
      setIndex((selected + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="modal command-palette"
      aria-label={t("Quick open")}
      onCancel={close}
      onKeyDown={onKeyDown}
    >
      <div className="palette-input">
        <Search aria-hidden="true" />
        <input
          name="quickOpenSearch"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={selected >= 0 ? `${listId}-${selected}` : undefined}
          aria-label={t("Quick open file")}
          placeholder={t("Search files…")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
        />
        <kbd>Esc</kbd>
      </div>
      <div className="palette-results">
        {error && (
          <div className="palette-problem" role="alert">
            <span>{problemText(error, t)}</span>
            <button type="button" className="tab" onClick={() => setAttempt((count) => count + 1)}>
              {t("Retry")}
            </button>
          </div>
        )}
        {!error && !items.length && (
          <p className="empty" data-pending={loading || undefined}>
            {loading ? t("Loading…") : t("No matching files.")}
          </p>
        )}
        <div role="listbox" id={listId} aria-label={t("Quick open")}>
          {items.map((item, row) => (
            <button
              key={item.id}
              ref={row === selected ? activeRow : undefined}
              type="button"
              role="option"
              className="row"
              tabIndex={-1}
              id={`${listId}-${row}`}
              aria-selected={row === selected}
              onMouseMove={() => setIndex(row)}
              onClick={() => choose(item)}
            >
              <FileIcon path={item.name} />
              <span className="truncate">{item.name}</span>
              {line && row === selected && <span className="palette-detail">:{line}</span>}
              {item.detail && (
                <span className="palette-path truncate" title={item.path}>
                  {item.detail}
                </span>
              )}
            </button>
          ))}
        </div>
        {(found?.length ?? 0) >= QUICK_OPEN_LIMIT && (
          <p className="palette-note">
            {t("Showing the first {count} files. Type more to narrow them down.", {
              count: QUICK_OPEN_LIMIT,
            })}
          </p>
        )}
      </div>
      <ToastHost inDialog />
    </dialog>
  );
}

const shortcutGroups: ReadonlyArray<{
  title: LocaleKey;
  rows: ReadonlyArray<readonly [string, LocaleKey]>;
}> = [
  {
    title: "Navigate",
    rows: [
      ["Mod+Shift+P / Mod+K", "Open command palette"],
      ["Mod+P", "Quick open file"],
      ["Alt+1", "Open Router"],
      ["Alt+3", "Open history tree"],
      ["Mod+,", "Open settings"],
      ["Mod+Shift+,", "Open project settings"],
      ["?", "Keyboard shortcuts"],
      ["Mod+F", "Find in conversation or document"],
      ["↑ / ↓", "Navigate results or references"],
      ["Esc", "Close dialog, Find, or drawer"],
    ],
  },
  {
    title: "Layout",
    rows: [
      ["Mod+B", "Toggle sidebar"],
      ["Mod+Alt+B", "Toggle inspector"],
      ["Mod+Shift+E", "Search workspace files"],
      ["Alt+2 / Mod+Shift+B", "Open Board"],
      ["Mod+.", "Focus mode"],
      ["Alt+↑ / Alt+↓", "Move the ticket up or down"],
      ["← / →", "Resize focused divider"],
      ["Enter", "Reset focused divider"],
    ],
  },
  {
    title: "Create",
    rows: [
      ["Mod+I", "Focus composer"],
      ["Mod+Shift+Backspace", "Stop active conversation"],
      ["Alt+Enter", "Send after this turn"],
      ["Enter / Shift+Enter", "Send message / insert a line break"],
      ["Tab", "Choose a composer reference"],
      ["Mod+S", "Save"],
    ],
  },
];

export function ShortcutsDialog({ close }: { close: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog title={t("Keyboard shortcuts")} onClose={close} className="shortcut-sheet">
      {shortcutGroups.map(({ title, rows }) => (
        <section key={title}>
          <h3>{t(title)}</h3>
          <dl>
            {rows.map(([keys, label]) => (
              <div key={label}>
                <dt>{t(label)}</dt>
                <dd>
                  <kbd>{shortcutLabel(keys)}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Dialog>
  );
}
