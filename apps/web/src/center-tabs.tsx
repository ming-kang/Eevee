import type { ProjectSummary, TicketId, TicketSummary } from "@eevee/protocol";
import {
  ChevronDown,
  Folder,
  History,
  KanbanSquare,
  NotepadText,
  SquareTerminal,
  SquareX,
  X,
} from "lucide-react";
import { type MouseEvent, memo, type ReactNode, useMemo } from "react";
import { ActionMenu, type MenuAction, useContextMenu } from "./action-menu.tsx";
import { type CenterTab, documentTabLabels, isTabBound, tabId } from "./document-tabs.ts";
import { fileActions } from "./file-actions.tsx";
import { FileIcon } from "./file-icon.tsx";
import { useI18n } from "./i18n.tsx";
import { type CenterView, readerTitle } from "./place.ts";
import { shortcutHint } from "./shortcuts.ts";
import { workspacePath } from "./workspace-path.ts";

function revealSelectedTab(node: HTMLDivElement | null) {
  if (!node?.parentElement) return;
  const observer = new ResizeObserver(() =>
    node.scrollIntoView({ inline: "nearest", block: "nearest" }),
  );
  observer.observe(node.parentElement);
  observer.observe(node);
  return () => observer.disconnect();
}

function ClosableTab({
  title,
  hint = title,
  name = title,
  folder,
  icon,
  selected,
  dirty,
  open,
  close,
  showMenu,
}: {
  title: string;
  hint?: string;
  name?: string;
  folder?: string;
  icon?: ReactNode;
  selected: boolean;
  dirty?: boolean;
  open: () => void;
  close: () => void;
  showMenu?: (event: MouseEvent) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="document-tab"
      data-active={selected}
      ref={selected ? revealSelectedTab : undefined}
    >
      <button
        type="button"
        aria-pressed={selected}
        title={hint}
        onClick={open}
        onContextMenu={showMenu}
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault();
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          close();
        }}
      >
        {icon}
        <span className="truncate">{name}</span>
        {folder && <span className="document-tab-folder truncate">{folder}</span>}
        {dirty && (
          <span
            className="document-dirty"
            title={t("Unsaved changes")}
            aria-label={t("Unsaved changes")}
            role="img"
          />
        )}
      </button>
      <button
        type="button"
        className="document-tab-close"
        aria-label={t("Close tab: {name}", { name: title })}
        title={t("Close tab")}
        onClick={close}
        onContextMenu={showMenu}
      >
        <X />
      </button>
    </div>
  );
}

export const CenterTabs = memo(function CenterTabs({
  project,
  shown,
  openBoard,
  tabs,
  tickets,
  active,
  dirty,
  browse,
  openTab,
  closeTab,
  closeOthers,
  reopen,
  inert,
  start,
  actions,
  summary,
  end,
}: {
  project: ProjectSummary;
  shown: CenterView;
  openBoard?: () => void;
  tabs: readonly CenterTab[];
  tickets: ReadonlyMap<TicketId, TicketSummary>;
  active?: string;
  dirty: ReadonlySet<string>;
  browse?: () => void;
  openTab: (tab: CenterTab) => void;
  closeTab: (id: string, name: string) => void;
  closeOthers: (kept?: string) => void;
  reopen?: () => void;
  inert: boolean;
  start?: ReactNode;
  actions?: ReactNode;
  summary?: () => void;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const labels = useMemo(() => documentTabLabels(tabs.filter((tab) => "file" in tab)), [tabs]);
  const title = (tab: CenterTab) => {
    if ("reader" in tab) return t(readerTitle(tab.reader));
    return "ticketId" in tab
      ? tickets.get(tab.ticketId)?.title || tab.ticketId
      : (labels.get(tabId(tab))?.title ?? tab.file.name);
  };
  const icon = (tab: CenterTab) => {
    if ("reader" in tab)
      return tab.reader === "history" ? (
        <History aria-hidden="true" />
      ) : (
        <SquareTerminal aria-hidden="true" />
      );
    return "ticketId" in tab ? (
      <NotepadText aria-hidden="true" />
    ) : (
      <FileIcon path={tab.file.path} />
    );
  };
  const { show, menu } = useContextMenu();
  const closing = (kept?: string): MenuAction[] =>
    tabs.length > 1
      ? [
          ...(kept
            ? [
                {
                  label: "Close other tabs" as const,
                  icon: <X />,
                  run: () => closeOthers(kept),
                },
              ]
            : []),
          { label: "Close all tabs", icon: <SquareX />, run: () => closeOthers() },
        ]
      : [];
  return (
    <header className="center-tabs" inert={inert}>
      {start}
      <nav className="center-tab-list" aria-label={t("Open tabs")}>
        {openBoard && (
          <button
            type="button"
            className="center-tab board-tab"
            aria-pressed={!summary && shown === "board"}
            title={shortcutHint(t("Board"), "board")}
            onClick={openBoard}
          >
            <KanbanSquare aria-hidden="true" />
            <span>{t("Board")}</span>
          </button>
        )}
        {browse && (
          <button
            type="button"
            className="center-tab"
            aria-pressed={!summary && active === undefined}
            title={t("Files")}
            onClick={browse}
          >
            <Folder aria-hidden="true" /> <span>{t("Files")}</span>
          </button>
        )}
        <div className="document-tab-strip">
          {tabs.map((tab) => {
            const id = tabId(tab);
            const name = title(tab);
            const close = () => closeTab(id, name);
            return (
              <ClosableTab
                key={id}
                title={name}
                name={"file" in tab ? tab.file.name : name}
                folder={labels.get(id)?.folder}
                hint={
                  "file" in tab
                    ? workspacePath(tab.root.path, tab.file.path)
                    : "ticketId" in tab
                      ? `${name} · ${tab.ticketId}`
                      : name
                }
                icon={icon(tab)}
                selected={!summary && active === id}
                dirty={dirty.has(id)}
                open={() => openTab(tab)}
                close={close}
                showMenu={(event) =>
                  show(event, name, [
                    [{ label: "Close tab", icon: <X />, run: close }, ...closing(id)],
                    "file" in tab && isTabBound(project.workspaces, tab)
                      ? fileActions({
                          projectId: project.id,
                          directory: tab.root,
                          file: tab.file,
                        })
                      : [],
                  ])
                }
              />
            );
          })}
          {summary && (
            <ClosableTab
              title={t("Conversation summary")}
              selected
              open={() => document.querySelector<HTMLElement>(".summary-scroll")?.focus()}
              close={summary}
            />
          )}
        </div>
        {(tabs.length > 1 || reopen) && (
          <ActionMenu
            className="tabs-menu"
            label={t("Tab actions")}
            icon={ChevronDown}
            groups={[
              tabs.length > 1
                ? tabs.map((tab) => ({
                    label: "Open tabs" as const,
                    text: title(tab),
                    icon: icon(tab),
                    run: () => openTab(tab),
                  }))
                : [],
              [
                ...closing(active),
                ...(reopen
                  ? [{ label: "Reopen closed tab" as const, icon: <History />, run: reopen }]
                  : []),
              ],
            ]}
          />
        )}
        {menu}
      </nav>
      <div className="header-actions">
        {actions}
        {end}
      </div>
    </header>
  );
});
