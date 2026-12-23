import type { ProjectSummary } from "@eevee/protocol";
import { ChevronDown, Folder, History, KanbanSquare, SquareX, X } from "lucide-react";
import { type MouseEvent, memo, type ReactNode, useCallback, useMemo } from "react";
import { ActionMenu, type MenuAction, useContextMenu } from "./action-menu.tsx";
import { type DocumentTab, documentTabId, documentTabLabels } from "./document-tabs.ts";
import { fileActions } from "./file-actions.tsx";
import { FileIcon } from "./file-icon.tsx";
import { useI18n } from "./i18n.tsx";
import type { CenterView } from "./place.ts";
import { shortcutHint } from "./shortcuts.ts";

export type TicketTab = {
  readonly title: string;
  readonly icon: ReactNode;
  readonly open: () => void;
  readonly close: () => void;
};

function ClosableTab({
  title,
  hint = title,
  icon,
  selected,
  dirty,
  open,
  close,
  showMenu,
}: {
  title: string;
  hint?: string;
  icon: ReactNode;
  selected: boolean;
  dirty?: boolean;
  open: () => void;
  close: () => void;
  showMenu: (event: MouseEvent) => void;
}) {
  const { t } = useI18n();
  const reveal = useCallback((node: HTMLDivElement | null) => {
    node?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, []);
  return (
    <div className="document-tab" data-active={selected} ref={selected ? reveal : undefined}>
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
        <span className="truncate">{title}</span>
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
        aria-label={t("Close {name}", { name: title })}
        title={t("Close {name}", { name: title })}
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
  documents,
  active,
  dirty,
  ticket,
  browse,
  openDocument,
  closeDocument,
  closeOthers,
  reopen,
  inert,
  start,
  actions,
  end,
}: {
  project: ProjectSummary;
  shown: CenterView;
  openBoard?: () => void;
  documents: readonly DocumentTab[];
  active?: string;
  dirty: ReadonlySet<string>;
  ticket?: TicketTab;
  browse?: () => void;
  openDocument: (tab: DocumentTab) => void;
  closeDocument: (id: string, name: string) => void;
  closeOthers: (kept?: string) => void;
  reopen?: () => void;
  inert: boolean;
  start?: ReactNode;
  actions?: ReactNode;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const labels = useMemo(() => documentTabLabels(documents), [documents]);
  const current = shown === "document" ? active : undefined;
  const { show, menu } = useContextMenu();
  const closing = (kept?: string): MenuAction[] =>
    documents.length > 1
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
            aria-pressed={shown === "board"}
            title={shortcutHint(t("Board"), "board")}
            onClick={openBoard}
          >
            <KanbanSquare aria-hidden="true" />
            {t("Board")}
          </button>
        )}
        {browse && (
          <button
            type="button"
            className="center-tab"
            aria-pressed={active === undefined}
            onClick={browse}
          >
            <Folder /> {t("Files")}
          </button>
        )}
        <div className="document-tab-strip">
          {ticket && (
            <ClosableTab
              title={ticket.title}
              icon={ticket.icon}
              selected={shown === "ticket"}
              open={ticket.open}
              close={ticket.close}
              showMenu={(event) =>
                show(event, ticket.title, [[{ label: "Close", icon: <X />, run: ticket.close }]])
              }
            />
          )}
          {documents.map((tab) => {
            const id = documentTabId(tab);
            return (
              <ClosableTab
                key={id}
                title={labels.get(id) ?? tab.file.name}
                hint={tab.file.label}
                icon={<FileIcon path={tab.file.path} />}
                selected={shown === "document" && active === id}
                dirty={dirty.has(id)}
                open={() => openDocument(tab)}
                close={() => closeDocument(id, tab.file.name)}
                showMenu={(event) =>
                  show(event, tab.file.name, [
                    [
                      {
                        label: "Close",
                        icon: <X />,
                        run: () => closeDocument(id, tab.file.name),
                      },
                      ...closing(id),
                    ],
                    fileActions({
                      projectId: project.id,
                      directory: tab.workspaceId,
                      file: {
                        ...tab.file,
                        workspace: project.workspaces.indexOf(tab.workspaceId),
                      },
                    }),
                  ])
                }
              />
            );
          })}
        </div>
        {(documents.length > 1 || reopen) && (
          <ActionMenu
            className="tabs-menu"
            label={t("Tab actions")}
            icon={ChevronDown}
            width={260}
            groups={[
              documents.length > 1
                ? documents.map((tab) => ({
                    label: "Open tabs" as const,
                    text: labels.get(documentTabId(tab)) ?? tab.file.name,
                    icon: <FileIcon path={tab.file.path} />,
                    run: () => openDocument(tab),
                  }))
                : [],
              [
                ...closing(current),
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
