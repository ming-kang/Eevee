import { type ProjectSummary, parseConversationView } from "@eevee/protocol";
import {
  ChevronDown,
  Columns2,
  Folder,
  History,
  MessageSquareText,
  SquareX,
  X,
} from "lucide-react";
import { type MouseEvent, memo, type ReactNode, useCallback, useMemo } from "react";
import { ActionMenu, type MenuAction, useContextMenu } from "./action-menu.tsx";
import { type DocumentTab, documentTabId, documentTabLabels } from "./document-tabs.ts";
import { fileActions } from "./file-actions.tsx";
import { FileIcon } from "./file-icon.tsx";
import { useI18n } from "./i18n.tsx";
import type { CenterView } from "./place.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { useStableLivePhase } from "./transcript-awareness.tsx";

export type TicketTab = {
  readonly title: string;
  readonly icon: ReactNode;
  readonly open: () => void;
  readonly close: () => void;
};

function RouterTab({
  selected,
  unread,
  pendingQuestions,
  open,
}: {
  selected: boolean;
  unread: boolean;
  pendingQuestions: number;
  open: () => void;
}) {
  const { t } = useI18n();
  const { live } = parseConversationView(useRouterConversation().view);
  const phase = useStableLivePhase(live);
  const presence = live.busy && live.retryAt === undefined ? t(phase) : undefined;
  const waiting = pendingQuestions
    ? t("{count} pending questions", { count: pendingQuestions })
    : undefined;
  const notes = [waiting, unread ? t("New reply") : undefined, presence].filter(Boolean);
  return (
    <button
      type="button"
      className="center-tab router-tab"
      aria-pressed={selected}
      title={[t("Router"), ...notes].join("\n")}
      onClick={open}
    >
      <MessageSquareText aria-hidden="true" />
      <span>{t("Router")}</span>
      {presence && (
        <span className="router-presence">
          <span className="ev-dot" aria-hidden="true" />
          {selected && <span className="router-phase">{presence}</span>}
        </span>
      )}
      {waiting ? (
        <span className="project-pending center-tab-count" aria-hidden="true">
          {pendingQuestions}
        </span>
      ) : (
        unread && <span className="unread-dot" aria-hidden="true" />
      )}
      <span className="sr-only" role="status">
        {notes.join(" · ")}
      </span>
    </button>
  );
}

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
    // biome-ignore lint/a11y/noStaticElementInteractions: a shortcut to actions the buttons inside also offer.
    <div
      className="document-tab"
      data-active={selected}
      ref={selected ? reveal : undefined}
      onContextMenu={showMenu}
    >
      <button
        type="button"
        aria-pressed={selected}
        title={hint}
        onClick={open}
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
      >
        <X />
      </button>
    </div>
  );
}

export const CenterTabs = memo(function CenterTabs({
  project,
  shown,
  split,
  toggleSplit,
  documents,
  active,
  dirty,
  ticket,
  pendingQuestions,
  unreadReply,
  openRouter,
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
  split: boolean;
  toggleSplit?: () => void;
  documents: readonly DocumentTab[];
  active?: string;
  dirty: ReadonlySet<string>;
  ticket?: TicketTab;
  pendingQuestions: number;
  unreadReply: boolean;
  openRouter?: () => void;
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
        {openRouter && (
          <RouterTab
            selected={shown === "router"}
            unread={unreadReply}
            pendingQuestions={pendingQuestions}
            open={openRouter}
          />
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
        {toggleSplit && (
          <button
            type="button"
            className="icon"
            aria-pressed={split}
            aria-label={t("Show Router alongside")}
            title={t("Show Router alongside")}
            onClick={toggleSplit}
          >
            <Columns2 />
          </button>
        )}
        {end}
      </div>
    </header>
  );
});
