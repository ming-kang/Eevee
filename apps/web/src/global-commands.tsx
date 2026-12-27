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
  useLayoutEffect,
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
  withRecent,
} from "./command-palette.ts";
import { problemText } from "./error-messages.ts";
import { useOverlay } from "./escape-stack.ts";
import { FileIcon } from "./file-icon.tsx";
import { type Command, commandGroups } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import { knownItems, noticeWorkspaces } from "./project-list-refresh.ts";
import { SHORTCUT_SHEET, SHORTCUTS, shortcutKeys, shortcutLabel } from "./shortcuts.ts";
import { readStorageJson, writeStorage } from "./storage.ts";
import { useTicketSearch } from "./ticket-search.ts";
import { ToastHost } from "./toast-host.tsx";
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

function usePaletteScroll(query: string, selected: number) {
  const results = useRef<HTMLDivElement>(null);
  const scrollSelected = useRef(false);
  useLayoutEffect(() => {
    void query;
    results.current?.scrollTo(0, 0);
  }, [query]);
  useLayoutEffect(() => {
    if (!scrollSelected.current) return;
    scrollSelected.current = false;
    if (selected === 0) results.current?.scrollTo(0, 0);
    else
      results.current
        ?.querySelector('[aria-selected="true"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  return { results, scrollSelected };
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
  const listId = useId();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const search = useTicketSearch(tickets?.projectId, query);
  const found = tickets ? search.tickets.map(tickets.command) : [];
  const [recent] = useState(recentCommands);
  const words = query.trim();
  const listed = words ? items : withRecent(items, recent, t("Recently used"));
  const filtered = filterCommands(listed, query, found);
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
  const { results, scrollSelected } = usePaletteScroll(query, selected);
  useOverlay(true, close);
  useModal(dialog);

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

  function renderCommand(item: Command, row: number) {
    const detail = item.detail ?? (words && item.group !== item.label ? item.group : undefined);
    return (
      <button
        key={item.id}
        type="button"
        role="option"
        className="row"
        tabIndex={-1}
        id={`${listId}-${row}`}
        aria-selected={row === selected}
        onPointerMove={(event) => {
          if (event.pointerType !== "touch") setSelectedId(item.id);
        }}
        onClick={() => choose(item)}
      >
        {item.icon}
        <span className="grow truncate">{item.label}</span>
        {detail && <span className="palette-detail truncate">{detail}</span>}
        {item.shortcut && <kbd>{shortcutLabel(SHORTCUTS[item.shortcut][0])}</kbd>}
      </button>
    );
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
          placeholder={t(tickets ? "Search commands and tickets…" : "Search commands")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedId(undefined);
          }}
        />
        <kbd>Esc</kbd>
      </div>
      <div className="palette-results" ref={results}>
        {!filtered.length && !search.error && (
          <p className="empty" data-pending={search.pending || undefined}>
            {t(search.pending ? "Searching…" : "No matching commands.")}
          </p>
        )}
        <div role="listbox" id={listId} aria-label={t("Command palette")}>
          {words
            ? filtered.map(renderCommand)
            : commandGroups(filtered).map(({ group, items }) => (
                <fieldset key={group} aria-label={group}>
                  <h3 role="presentation">{group}</h3>
                  {items.map(({ item, row }) => renderCommand(item, row))}
                </fieldset>
              ))}
        </div>
        {search.more && <p className="palette-note">{t("More tickets match.")}</p>}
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
  workspaces,
  openFiles = [],
  openFile,
  openAt,
  resolveFile,
  close,
}: {
  projectId: ProjectId;
  workspaces: readonly string[];
  openFiles?: readonly WorkspaceFile[];
  openFile: (file: WorkspaceFile) => void;
  openAt: (file: WorkspaceFile, line: number) => void;
  resolveFile: (ref: ResolveProjectFileQuery) => Promise<ResolveProjectFileResponse>;
  close: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [attempt, setAttempt] = useState(0);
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
      noticeWorkspaces(projectId, files);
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
    for (const file of [...openFiles, ...knownItems(workspaces, files ?? [])]) {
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
  }, [files, openFiles, workspaces, search]);

  const selected = items.length ? Math.min(index, items.length - 1) : -1;
  const { results, scrollSelected } = usePaletteScroll(query, selected);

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
      <div className="palette-results" ref={results}>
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
              type="button"
              role="option"
              className="row"
              tabIndex={-1}
              id={`${listId}-${row}`}
              aria-selected={row === selected}
              onPointerMove={(event) => {
                if (event.pointerType !== "touch") setIndex(row);
              }}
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
            {t("Showing the first {count} files.", {
              count: QUICK_OPEN_LIMIT,
            })}
          </p>
        )}
      </div>
      <ToastHost inDialog />
    </dialog>
  );
}

export function ShortcutsDialog({ close }: { close: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog title={t("Keyboard shortcuts")} onClose={close} className="shortcut-sheet">
      {SHORTCUT_SHEET.map(({ title, rows }) => (
        <section key={title}>
          <h3>{t(title)}</h3>
          <dl>
            {rows.map(([shortcut, label]) => (
              <div key={label}>
                <dt>{t(label)}</dt>
                <dd>
                  <kbd>{typeof shortcut === "string" ? shortcutKeys(shortcut) : shortcut.keys}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Dialog>
  );
}
