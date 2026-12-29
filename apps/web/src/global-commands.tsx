import type {
  ProjectId,
  ResolveProjectFileQuery,
  ResolveProjectFileResponse,
  TicketSummary,
  Workspace,
  WorkspaceFile,
} from "@eevee/protocol";
import { ChevronDown, MessagesSquare, Search, X } from "lucide-react";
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
  paletteSelection,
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
import { MatchedText } from "./matched-text.tsx";
import { knownItems, noticeWorkspaces, workspaceCacheKey } from "./project-list-refresh.ts";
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

type FileSearch = {
  projectId: ProjectId;
  workspaces: readonly Workspace[];
  openFiles: readonly WorkspaceFile[];
  openFile: (file: WorkspaceFile) => void;
  openAt: (file: WorkspaceFile, line: number) => void;
  resolveFile: (ref: ResolveProjectFileQuery) => Promise<ResolveProjectFileResponse>;
};
type PaletteScope = "palette" | "quick-open";
type PaletteItem = Command & { path?: string; line?: number };

const QUICK_OPEN_LIMIT = 100;

type QuickOpenFile = QuickOpenCandidate & { id: string; file: WorkspaceFile; detail?: string };

function useFileResults(options: FileSearch | undefined, query: string) {
  const { t } = useI18n();
  const { projectId, resolveFile } = options ?? {};
  const { search, line } = parseQuickOpen(options ? query : "");
  const [settledQuery, setSettledQuery] = useState(search);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!projectId || search === settledQuery) return;
    const timer = setTimeout(() => setSettledQuery(search), search ? 100 : 0);
    return () => clearTimeout(timer);
  }, [projectId, search, settledQuery]);

  const loadFiles = useCallback(
    async (signal: AbortSignal) => {
      if (!projectId) return [];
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
  const settled = !!projectId && search === settledQuery;
  const folders = workspaceCacheKey(options?.workspaces ?? []);
  const fileSearch = useQuery(loadFiles, attempt, settled, {
    cacheKey: projectId ? `quick-open:${projectId}:${folders}:${settledQuery}` : undefined,
    staleTimeMs: 10_000,
  });
  const found = settled ? fileSearch.data : undefined;
  const loadExact = useCallback(async () => {
    if (!resolveFile) return [];
    const target = await resolveFile({ path: settledQuery }).catch(() => undefined);
    return target && "file" in target ? [target.file] : [];
  }, [resolveFile, settledQuery]);
  const exact = useQuery(loadExact, folders, found?.length === 0 && settledQuery !== "");
  const files = found?.length === 0 ? (exact.data ?? found) : found;
  const error = settled && fileSearch.error;
  const loading = !found || (found.length === 0 && settledQuery !== "" && !exact.data);

  const items = useMemo(() => {
    if (!options) return [];
    const { workspaces, openFiles, openFile, openAt } = options;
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
    return filterQuickOpen(fileEntries, search).map(
      ({ id, name, path, detail, file }): PaletteItem => ({
        id,
        label: name,
        group: "",
        icon: <FileIcon path={name} />,
        path,
        detail,
        line,
        run: () => (line ? openAt(file, line) : openFile(file)),
      }),
    );
  }, [files, options, search, line]);

  const problem = error && (
    <div className="palette-problem" role="alert">
      <span>{problemText(error, t)}</span>
      <button type="button" className="tab" onClick={() => setAttempt((count) => count + 1)}>
        {t("Retry")}
      </button>
    </div>
  );
  const note = (found?.length ?? 0) >= QUICK_OPEN_LIMIT && (
    <p className="palette-note">
      {t("Showing the first {count} files.", { count: QUICK_OPEN_LIMIT })}
    </p>
  );
  return {
    items,
    problem,
    note,
    loading,
    empty: error ? null : t(loading ? "Loading…" : "No matching files."),
  };
}

type PaletteProps = {
  items: readonly Command[];
  files?: FileSearch;
  scope?: PaletteScope;
  changeScope?: (scope: PaletteScope) => void;
  searchHistory?: (query: string) => void;
  tickets?: { projectId: ProjectId; command: (ticket: TicketSummary) => Command };
  close: () => void;
};

function useActionResults(options: PaletteProps | undefined, query: string) {
  const { t } = useI18n();
  const search = useTicketSearch(options?.tickets?.projectId, options ? query : "");
  const active = !!options;
  const recent = useMemo(() => (active ? recentCommands() : []), [active]);
  if (!options) return;
  const { items, tickets, searchHistory } = options;
  const found = tickets ? search.tickets.map(tickets.command) : [];
  const words = query.trim();
  const listed = words ? items : withRecent(items, recent, t("Recently used"));
  const filtered: PaletteItem[] = filterCommands(listed, query, found);
  if (words && searchHistory)
    filtered.push({
      id: "search-history",
      group: t("Conversation"),
      label: t("Search the conversation for “{text}”", { text: words }),
      icon: <MessagesSquare aria-hidden="true" />,
      run: () => searchHistory(words),
    });

  const note = (
    <>
      {search.more && <p className="palette-note">{t("More tickets match.")}</p>}
      {search.error && (
        <p className="palette-note" role="alert">
          {t("Couldn’t search older tickets.")} {problemText(search.error, t)}
        </p>
      )}
    </>
  );
  function remember(item: Command) {
    if (!item.ticketId && item.id !== "search-history")
      writeStorage(RECENT_COMMANDS_KEY, JSON.stringify(rememberRecent(recent, item.id)));
  }
  return {
    items: filtered,
    note,
    loading: search.pending,
    problem: null,
    empty: search.error ? null : t(search.pending ? "Searching…" : "No matching commands."),
    remember,
  };
}

export function CommandPalette(props: PaletteProps) {
  const { files, scope = "palette", changeScope, tickets, close } = props;
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();

  const input = useRef<HTMLInputElement>(null);
  const fileMode = scope === "quick-open";
  const fileResults = useFileResults(fileMode ? files : undefined, query);

  const actions = useActionResults(fileMode ? undefined : props, query);
  const { items: filtered, note, loading, problem, empty } = actions ?? fileResults;
  const words = query.trim();
  const highlight = fileMode ? parseQuickOpen(words).search : words;
  const selected = paletteSelection(filtered, selectedId);
  const { results, scrollSelected } = usePaletteScroll(scope + query, selected);
  useOverlay(true, close);
  useModal(dialog, () => input.current?.focus());
  useLayoutEffect(() => {
    void scope;
    setSelectedId(undefined);
    input.current?.focus();
  }, [scope]);

  function choose(item: Command | undefined) {
    if (!item) return;
    actions?.remember(item);
    if (item.id !== "quick-open") close();
    item.run();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      choose(filtered[selected]);
    } else if (filtered.length > 1 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      scrollSelected.current = true;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelectedId(filtered[paletteSelection(filtered, selectedId, step)]?.id);
    }
  }

  function renderCommand(item: PaletteItem, row: number) {
    const detail =
      item.detail ?? (!fileMode && words && item.group !== item.label ? item.group : undefined);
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
        <span className={fileMode ? "truncate" : "grow truncate"}>
          <MatchedText text={item.label} query={highlight} />
        </span>
        {item.line && row === selected && <span className="palette-detail">:{item.line}</span>}
        {detail &&
          (fileMode ? (
            <span className="palette-path truncate" title={item.path}>
              <MatchedText text={detail} query={highlight} />
            </span>
          ) : (
            <span className="palette-detail truncate">
              <MatchedText text={detail} query={highlight} />
            </span>
          ))}
        {item.shortcut && <kbd>{shortcutLabel(SHORTCUTS[item.shortcut][0])}</kbd>}
      </button>
    );
  }

  return (
    <dialog
      ref={dialog}
      className="modal command-palette"
      aria-label={t(fileMode ? "Quick open" : "Command palette")}
      onCancel={close}
    >
      <div className="palette-input">
        {files && changeScope ? (
          <div className="palette-scope">
            <select
              aria-label={t("Search scope")}
              value={scope}
              onChange={(event) =>
                changeScope(event.target.value === "quick-open" ? "quick-open" : "palette")
              }
            >
              <option value="palette">{t("Actions")}</option>
              <option value="quick-open">{t("Files")}</option>
            </select>
            <ChevronDown aria-hidden="true" />
          </div>
        ) : (
          <Search aria-hidden="true" />
        )}
        <input
          ref={input}
          onKeyDown={onKeyDown}
          name={fileMode ? "quickOpenSearch" : "commandSearch"}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={selected >= 0 ? `${listId}-${selected}` : undefined}
          aria-label={t(fileMode ? "Quick open file" : "Search commands")}
          placeholder={t(
            fileMode
              ? "Search files…"
              : tickets
                ? "Search commands and tickets…"
                : "Search commands",
          )}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedId(undefined);
          }}
        />
        <button
          className="icon palette-close"
          type="button"
          aria-label={t("Close")}
          onClick={close}
        >
          <kbd>Esc</kbd>
          <X aria-hidden="true" />
        </button>
      </div>
      <div className="palette-results" ref={results}>
        {problem}
        {!filtered.length && empty && (
          <p className="empty" data-pending={loading || undefined}>
            {empty}
          </p>
        )}
        <div role="listbox" id={listId} aria-label={t(fileMode ? "Quick open" : "Command palette")}>
          {fileMode || words
            ? filtered.map(renderCommand)
            : commandGroups(filtered).map(({ group, items }) => (
                <fieldset key={group} aria-label={group}>
                  <h3 role="presentation">{group}</h3>
                  {items.map(({ item, row }) => renderCommand(item, row))}
                </fieldset>
              ))}
        </div>
        {note}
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
