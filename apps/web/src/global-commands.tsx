import type { Note, WorkspaceFile } from "@eevee/protocol";
import { File, FileText, Search } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import { filterCommands, filterQuickOpen, type QuickOpenCandidate } from "./command-palette.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey, Translate } from "./i18n-core.ts";
import { previewKind } from "./preview.ts";
import type { SettingsSection } from "./settings.tsx";
import { ToastHost } from "./toast.tsx";
import { Dialog } from "./ui.tsx";

export type Command = {
  id: string;
  label: string;
  group: string;
  keywords?: string;
  icon?: ReactNode;
  keys?: string;
  run: () => void;
};

export function compactConversationCommand(t: Translate, run: () => void): Command {
  return {
    id: "compact-conversation",
    group: t("Router"),
    label: t("Compact conversation"),
    keywords: "compact conversation context",
    run,
  };
}

export function settingsCommands(t: Translate, open: (tab: SettingsSection) => void): Command[] {
  return (
    [
      ["general", "settings-general", "Open settings", "general settings"],
      ["providers", "settings-providers", "Open provider settings", "providers api key oauth"],
      ["models", "settings-models", "Open model settings", "models router worker dreamer"],
      ["models", "settings-profiles", "Open profile settings", "profiles worker custom profile"],
      ["mcp", "settings-mcp", "Open MCP settings", "mcp servers tools"],
      ["skills", "settings-skills", "Open skills settings", "skills"],
      ["usage", "settings-usage", "Open usage settings", "usage tokens cost"],
    ] as const
  ).map(([tab, id, label, keywords]) => ({
    id,
    group: t("Settings"),
    label: t(label),
    keywords: `${label} ${keywords}`,
    run: () => open(tab),
  }));
}

export function CommandPalette({ items, close }: { items: readonly Command[]; close: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const filtered = filterCommands(items, query);
  const selected = Math.min(index, filtered.length - 1);
  const scrollSelected = useRef(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when keyboard selection changes.
  useEffect(() => {
    if (!scrollSelected.current) return;
    scrollSelected.current = false;
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function choose(item: Command | undefined) {
    if (!item) return;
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
      setIndex(
        (selected + (event.key === "ArrowDown" ? 1 : -1) + filtered.length) % filtered.length,
      );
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
          placeholder={t("Search projects or commands…")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
        />
        <kbd>Esc</kbd>
      </div>
      <div className="palette-results" role="listbox" id={listId} aria-label={t("Command palette")}>
        {!filtered.length && <p className="empty">{t("No matching commands.")}</p>}
        {filtered.map((item, row) => (
          <div key={item.id} role="presentation">
            {filtered[row - 1]?.group !== item.group && <h3>{item.group}</h3>}
            <button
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
              {item.icon}
              <span className="grow truncate">{item.label}</span>
              {item.keys && <kbd>{item.keys}</kbd>}
            </button>
          </div>
        ))}
      </div>
      <ToastHost inDialog />
    </dialog>
  );
}

type QuickOpenEntry = QuickOpenCandidate &
  (
    | { kind: "file"; id: string; file: WorkspaceFile; detail?: string }
    | { kind: "note"; id: string; note: Note }
  );

export function QuickOpen({
  projectId,
  notes,
  openFile,
  openNote,
  close,
}: {
  projectId: string;
  notes: readonly Note[];
  openFile: (file: WorkspaceFile) => void;
  openNote: (note: Note) => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [index, setIndex] = useState(0);
  const scrollSelected = useRef(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    const timer = setTimeout(() => setSettledQuery(trimmed), trimmed ? 100 : 0);
    return () => clearTimeout(timer);
  }, [query]);

  const loadFiles = useCallback(
    async (signal: AbortSignal) => {
      const { files } = await api.listProjectFiles(projectId, {
        ...(settledQuery ? { q: settledQuery } : {}),
        limit: 100,
        signal,
      });
      return files;
    },
    [projectId, settledQuery],
  );
  const { data: files, error } = useQuery(loadFiles);

  const items = useMemo<QuickOpenEntry[]>(() => {
    const noteEntries: QuickOpenEntry[] = notes.map((note) => ({
      kind: "note",
      id: `note:${note.id}`,
      name: note.title,
      note,
    }));
    const fileEntries: QuickOpenEntry[] = (files ?? []).map((file) => ({
      kind: "file",
      id: `file:${file.workspace}:${file.path}`,
      name: file.name,
      path: file.label,
      detail: file.dir || undefined,
      file,
    }));
    return filterQuickOpen([...fileEntries, ...noteEntries], query);
  }, [files, notes, query]);

  const selected = items.length ? Math.min(index, items.length - 1) : -1;

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when keyboard selection changes.
  useEffect(() => {
    if (!scrollSelected.current) return;
    scrollSelected.current = false;
    activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function choose(item: QuickOpenEntry | undefined) {
    if (!item) return;
    close();
    if (item.kind === "note") openNote(item.note);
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
          aria-label={t("Quick open file or note")}
          placeholder={t("Search files and notes…")}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
        />
        <kbd>Esc</kbd>
      </div>
      <div className="palette-results" role="listbox" id={listId} aria-label={t("Quick open")}>
        {error && <p className="empty">{error}</p>}
        {!error && !items.length && (
          <p className="empty">
            {files === undefined ? t("Loading…") : t("No matching files or notes.")}
          </p>
        )}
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
            {item.kind === "note" ? (
              <FileText aria-hidden="true" />
            ) : previewKind(item.file.mimeType) === "download" ? (
              <File aria-hidden="true" />
            ) : (
              <FileText aria-hidden="true" />
            )}
            <span className="truncate">{item.name}</span>
            {item.kind === "file" && item.detail && (
              <span className="palette-path truncate" title={item.path}>
                {item.detail}
              </span>
            )}
            <span className="palette-badge">{item.kind === "note" ? t("Note") : t("File")}</span>
          </button>
        ))}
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
      ["Mod+P", "Quick open file or note"],
      ["?", "Keyboard shortcuts"],
      ["Mod+F", "Find in conversation"],
      ["↑ / ↓", "Navigate results or references"],
      ["Esc", "Close dialog, Find, or drawer"],
    ],
  },
  {
    title: "Layout",
    rows: [
      ["Mod+B", "Toggle sidebar"],
      ["Mod+Alt+B", "Toggle inspector"],
      ["← / →", "Resize focused divider"],
      ["Enter", "Reset focused divider"],
    ],
  },
  {
    title: "Create",
    rows: [
      ["Enter / Shift+Enter", "Send message / insert a line break"],
      ["Tab", "Choose a composer reference"],
      ["Mod+S", "Save note"],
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
                  <kbd>{keys}</kbd>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </Dialog>
  );
}
