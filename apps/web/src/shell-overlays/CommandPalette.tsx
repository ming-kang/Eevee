import { type ProjectId, projectFileRoots } from "@eevee/protocol";
import {
  Bookmark,
  CircleDashed,
  CircleX,
  FileSearch,
  FileText,
  FolderPlus,
  History,
  Keyboard,
  Languages,
  MessageCircleQuestionMark,
  MessagesSquare,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  PanelRight,
  PanelsTopLeft,
  RotateCcw,
  Search,
  Settings,
  SquareTerminal,
  Sun,
} from "lucide-react";
import { type KeyboardEvent, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { runAction } from "../lib/workbench-actions.ts";
import type { RouteState } from "../route.ts";
import { getRoute, navigate } from "../router-store.ts";
import { useProject, useProjects } from "../store/projects-store.ts";
import { useThemeSettings } from "../store/settings-store.ts";
import { Button, Dialog, EmptyState, ErrorBanner, IconButton, Spinner } from "../ui/index.ts";
import { ProjectAvatar } from "../workbench/project-icons.tsx";
import { recall, remember } from "../workbench/storage.ts";
import { historyFor } from "../workbench/tabs.ts";
import {
  buildCommandResults,
  type CommandContext,
  type CommandResult,
  type PaletteMode,
  selectionIndex,
  ticketQuery,
} from "./command-results.ts";
import { FileOptionContent } from "./FileOption.tsx";
import { createHighlighter, fileAccessibleLabel, fileHighlightWords } from "./file-rows.ts";
import { labels } from "./labels.ts";
import { bindings, keyLabel } from "./shortcuts.ts";
import { useLookup } from "./use-lookup.ts";
import { searchConversation } from "./use-shortcuts.ts";

const icons = new Map([
  ["quickOpen", FileSearch],
  ["files", Search],
  ["board", PanelsTopLeft],
  ["history", History],
  ["message", MessagesSquare],
  ["marked", Bookmark],
  ["tasks", SquareTerminal],
  ["question", MessageCircleQuestionMark],
  ["composer", MessagesSquare],
  ["sidebar", PanelLeft],
  ["chat", PanelRight],
  ["reopen", RotateCcw],
  ["newProject", FolderPlus],
  ["dark", Moon],
  ["light", Sun],
  ["system", Monitor],
  ["language", Languages],
  ["help", Keyboard],
  ["settings", Settings],
  ["file", FileText],
  ["preset", Palette],
]);

const RECENT = "eevee:commands:recent";
function readRecent() {
  try {
    const ids: unknown = JSON.parse(recall(RECENT) ?? "[]");
    if (Array.isArray(ids))
      return ids.filter((id): id is string => typeof id === "string").slice(0, 3);
  } catch {}
  return [];
}

function ResultIcon({ item }: { item: CommandResult }) {
  const { operation } = item;
  if (operation.kind === "project") return <ProjectAvatar projectId={operation.projectId} />;
  const Icon = icons.get(item.id.split(":")[0] ?? "") ?? CircleDashed;
  return <Icon size={15} aria-hidden="true" />;
}

type Props = {
  route: RouteState;
  mode: PaletteMode;
  close: () => void;
  help: () => void;
  reopenTitle?: string;
};

export function ProjectCommands(props: Props & { projectId: ProjectId }) {
  const { tickets, questions } = useProject(props.projectId);
  const [openFiles] = useState(() => {
    const { open, recent } = historyFor(props.projectId).snapshot();
    const tabs = new Map(open.map((tab) => [tab.id, tab.route]));
    return recent.flatMap((id) => {
      const route = tabs.get(id);
      return route?.view === "file" ? [route] : [];
    });
  });
  return (
    <CommandPalette {...props} tickets={tickets} questions={questions} openFiles={openFiles} />
  );
}

export function CommandPalette({
  route,
  mode,
  close,
  help,
  reopenTitle,
  tickets,
  questions,
  openFiles,
}: Props & Pick<CommandContext, "tickets" | "questions" | "openFiles">) {
  const theme = useThemeSettings();
  const t = labels[theme.locale];
  const [recent] = useState(readRecent);
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [selected, select] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const { projects } = useProjects();
  const { projectId } = route;
  const project = projects.find((project) => project.id === projectId);
  const lookup = useLookup(project?.id, project?.workspaceRevision, mode, query, composing);
  const filesOnly = mode === "quick-open";
  const title = filesOnly ? t.quickOpen : t.commands;
  const words = query.trim();
  const highlight = useMemo(() => createHighlighter(fileHighlightWords(query)), [query]);
  const items = buildCommandResults(
    query,
    {
      mode,
      route,
      scheme: theme.scheme,
      projects,
      tickets,
      questions,
      reopenTitle,
      recent,
      files: lookup.files.data,
      roots: project ? projectFileRoots(project) : undefined,
      openFiles,
      found: lookup.tickets.data?.tickets,
      messages: lookup.messages.data?.rows,
    },
    t,
  );
  const index = selectionIndex(items, selected);
  const current = items[index];
  const scrollToItem = useRef(false);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (!scrollToItem.current || !selected) return;
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    scrollToItem.current = false;
  }, [selected]);

  function choose(item: CommandResult) {
    const { operation } = item;
    if (operation.kind === "run" && operation.action === "quick-open") {
      runAction(operation.action);
      return;
    }
    if (!item.group || item.group === "recent") {
      if (!item.id.startsWith("file:"))
        remember(
          RECENT,
          JSON.stringify([item.id, ...recent.filter((id) => id !== item.id)].slice(0, 3)),
        );
    }
    flushSync(close);
    switch (operation.kind) {
      case "run":
        return runAction(operation.action);
      case "go": {
        navigate(operation.route);
        if (operation.route.view !== "file") return;
        const destination = getRoute();
        const trigger = document.activeElement;
        requestAnimationFrame(() => {
          if (getRoute() !== destination || document.activeElement !== trigger) return;
          document
            .querySelector<HTMLElement>('.wb-tabs .wb-tab-select[aria-current="page"]')
            ?.focus({ preventScroll: true });
        });
        return;
      }
      case "project":
        return navigate(historyFor(operation.projectId).latest());
      case "help":
        return help();
      case "preset":
        return theme.setPreset(operation.value);
      case "scheme":
        return theme.setPreference(operation.value);
      case "language":
        return theme.setLocale(theme.locale === "en" ? "zh-CN" : "en");
    }
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (
      event.key === "Escape" &&
      (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
    ) {
      event.preventDefault();
      return;
    }
    if (
      event.defaultPrevented ||
      composing ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat && current) choose(current);
      return;
    }
    if (!current || (query && (event.key === "Home" || event.key === "End"))) return;
    const target =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? selectionIndex(items, selected, 1)
            : event.key === "ArrowUp"
              ? selectionIndex(items, selected, -1)
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    scrollToItem.current = true;
    select(items[target]?.id);
  }

  return (
    <Dialog open title={title} className="go-palette" onClose={close}>
      <div className="go-search">
        <span className="go-search-lead">
          {lookup.pending ? (
            <Spinner size={15} />
          ) : (
            <Search size={15} aria-hidden="true" className="go-search-icon" />
          )}
        </span>
        <input
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-controls={id}
          aria-autocomplete="list"
          aria-activedescendant={current ? `${id}-${index}` : undefined}
          aria-label={title}
          autoComplete="off"
          spellCheck={false}
          placeholder={filesOnly ? t.fileSearch : projectId ? t.search : t.globalSearch}
          value={query}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => {
            setComposing(false);
            select(undefined);
          }}
          onChange={(event) => {
            list.current?.scrollTo(0, 0);
            setQuery(event.currentTarget.value);
            select(undefined);
          }}
          onKeyDown={keyDown}
        />
        <IconButton
          size="sm"
          className="go-clear"
          aria-label={t.clearSearch}
          disabled={!query || composing}
          data-empty={!query || undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (composing) return;
            list.current?.scrollTo(0, 0);
            setQuery("");
            select(undefined);
            input.current?.focus({ preventScroll: true });
          }}
        >
          <CircleX size={15} aria-hidden="true" />
        </IconButton>
        <button
          type="button"
          className="ui-button go-close"
          aria-label={t.close}
          onMouseDown={(event) => event.preventDefault()}
          onClick={close}
        >
          <span className="go-close-esc" aria-hidden="true">
            Esc
          </span>
          <span className="go-close-cancel" aria-hidden="true">
            {t.cancel}
          </span>
        </button>
      </div>
      <div ref={list} className="go-results">
        <div
          id={id}
          role="listbox"
          className="go-listbox"
          aria-label={title}
          aria-busy={lookup.pending}
        >
          {items.map((item, row) => {
            const file = item.file;
            const optionLabel = file
              ? fileAccessibleLabel(file, item.label)
              : item.detail
                ? `${item.label} · ${item.detail}`
                : item.label;
            return (
              <div key={item.id} role="presentation" className="go-row">
                {!words && item.group && items[row - 1]?.group !== item.group && (
                  <div className="go-group" aria-hidden="true">
                    {t[item.group]}
                  </div>
                )}
                <button
                  type="button"
                  id={`${id}-${row}`}
                  className={`go-option${file ? " go-file" : ""}`}
                  data-file={file ? "true" : undefined}
                  role="option"
                  aria-selected={index === row}
                  aria-label={file ? optionLabel : undefined}
                  tabIndex={-1}
                  title={optionLabel}
                  onPointerMove={(event) => {
                    if (event.pointerType !== "touch" && !composing) select(item.id);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(item)}
                >
                  <ResultIcon item={item} />
                  {file ? (
                    <FileOptionContent file={file} highlight={highlight} />
                  ) : (
                    <>
                      <span className="go-label">{item.label}</span>
                      {item.detail && <span className="go-detail">{item.detail}</span>}
                      {item.shortcut && <kbd>{keyLabel(bindings[item.shortcut])}</kbd>}
                    </>
                  )}
                </button>
              </div>
            );
          })}
        </div>
        {!items.length &&
          !composing &&
          !lookup.files.error &&
          !lookup.tickets.error &&
          !lookup.messages.error && (
            <div className="go-status" role="status">
              <EmptyState title={lookup.pending ? t.loading : t.noMatches} />
            </div>
          )}
        {!filesOnly && lookup.messages.error != null && (
          <ErrorBanner
            title={t.messageError}
            error={lookup.messages.error}
            onRetry={lookup.messages.refresh}
          />
        )}
        {lookup.files.error != null && (
          <ErrorBanner
            title={t.fileError}
            error={lookup.files.error}
            onRetry={lookup.files.refresh}
          />
        )}
        {!filesOnly && lookup.tickets.error != null && (
          <ErrorBanner
            title={t.ticketError}
            error={lookup.tickets.error}
            onRetry={lookup.tickets.refresh}
          />
        )}
        {filesOnly && lookup.files.data?.length === 100 && (
          <div className="go-note">{t.moreFiles}</div>
        )}
        {!filesOnly && projectId && lookup.tickets.data?.more && (
          <Button
            size="sm"
            onClick={() => {
              close();
              navigate({ projectId, view: "board", q: ticketQuery(query) });
            }}
          >
            {t.moreTickets}
          </Button>
        )}
      </div>
      <div className="go-hints">
        <span className="go-hint-key">↑↓ {t.select}</span>
        <span className="go-hint-key">↵ {t.open}</span>
        {filesOnly && !lookup.pending && !composing && items.length > 0 && (
          <span className="go-count">
            {t.fileCount(items.length, lookup.files.data?.length === 100)}
          </span>
        )}
        {!!words && !filesOnly && projectId && (
          <Button
            size="sm"
            onClick={() => {
              flushSync(close);
              searchConversation(route, words);
            }}
          >
            {t.findHistory}
          </Button>
        )}
      </div>
    </Dialog>
  );
}
