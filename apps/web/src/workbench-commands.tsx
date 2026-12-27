import type { ProjectId, ProjectSummary, TicketId, TicketSummary } from "@eevee/protocol";
import { api } from "./api.ts";
import { type BoardSelection, ticketState } from "./board.ts";
import { TicketStateIcon } from "./board-shared.tsx";
import { copyConversation } from "./copy-conversation.ts";
import {
  type Command,
  compactConversationCommand,
  settingsCommands,
  ticketCommands,
} from "./global-commands-core.ts";
import type { Locale, Translate } from "./i18n-core.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { getProjectIcon } from "./project-client.ts";
import type { SettingsSection } from "./settings.tsx";

export const ticketCommand =
  (t: Translate, waiting: ReadonlySet<TicketId>, open: (selection: BoardSelection) => void) =>
  (ticket: TicketSummary): Command => {
    const { id, title } = ticket;
    return {
      id: `ticket:${id}`,
      ticketId: id,
      group: t("Tickets"),
      label: title,
      detail: id,
      icon: <TicketStateIcon state={ticketState(ticket, waiting.has(id))} spoken />,
      run: () => open({ id }),
    };
  };

export function workbenchCommands({
  t,
  locale,
  genui,
  projectId,
  projects,
  tickets,
  waitingTickets,
  commandForTicket,
  shortcuts,
  openRecord,
  reopen,
  appearance,
  compact,
  select,
  create,
  edit,
  settings,
  openOverlay,
}: {
  t: Translate;
  locale: Locale;
  genui: boolean;
  projectId: ProjectId;
  projects: readonly ProjectSummary[];
  tickets: readonly TicketSummary[];
  waitingTickets: ReadonlySet<TicketId>;
  commandForTicket: (ticket: TicketSummary) => Command;
  shortcuts: Record<
    "router" | "files" | "board" | "history" | "tasks" | "sidebar" | "chat",
    () => void
  > & {
    focusMode: false | (() => void);
  };
  openRecord: () => void;
  reopen?: { readonly name: string; readonly run: () => void };
  appearance: readonly Command[];
  compact: () => void;
  select: (id: ProjectId) => void;
  create: () => void;
  edit: () => void;
  settings: (section?: SettingsSection, target?: string) => void;
  openOverlay: (overlay: "quick-open" | "shortcuts") => void;
}): Command[] {
  return [
    {
      id: "quick-open",
      group: t("Navigate"),
      label: t("Quick open file"),
      shortcut: "quickOpen",
      keywords: "quick open file go to",
      run: () => openOverlay("quick-open"),
    },
    ...(
      [
        ["Router", "router"],
        ["Files", "files"],
        ["Board", "board"],
      ] as const
    ).map(([key, shortcut]) => ({
      id: key,
      group: t("Navigate"),
      label: t(key),
      shortcut,
      keywords: key,
      run: shortcuts[shortcut],
    })),
    {
      id: "history",
      group: t("Navigate"),
      label: t("Conversation history"),
      shortcut: "history",
      keywords: "open history mark bookmark 记录 标记",
      run: shortcuts.history,
    },
    {
      id: "full-record",
      group: t("Navigate"),
      label: t("Full record"),
      keywords: "tool calls transcript history 工具调用 历史",
      run: openRecord,
    },
    {
      id: "background-tasks",
      group: t("Navigate"),
      label: t("Background tasks"),
      keywords: "tasks commands logs 命令 日志",
      shortcut: "tasks" as const,
      run: shortcuts.tasks,
    },
    ...(reopen
      ? [
          {
            id: "reopen-tab",
            group: t("Navigate"),
            label: t("Reopen closed tab"),
            detail: reopen.name,
            keywords: "reopen closed tab document 恢复 标签",
            run: reopen.run,
          },
        ]
      : []),
    ...ticketCommands(tickets, waitingTickets, commandForTicket),
    ...projects
      .filter(({ id }) => id !== projectId)
      .map((item) => ({
        id: `project:${item.id}`,
        group: t("Projects"),
        label: item.title,
        keywords: "switch project 项目",
        icon: <ProjectAvatar icon={getProjectIcon(item.id)} />,
        run: () => select(item.id),
      })),
    compactConversationCommand(t, compact),
    {
      id: "copy-conversation",
      group: t("Router"),
      label: t("Copy conversation as Markdown"),
      keywords: "copy conversation export markdown 复制 对话 导出",
      run: () =>
        void copyConversation(
          (options) => api.listAgentEntries(projectId, { kind: "router" }, options),
          t,
          {
            locale,
            genui,
          },
        ),
    },
    {
      id: "project",
      group: t("Create"),
      label: t("New project"),
      keywords: "New Project",
      run: create,
    },
    {
      id: "sidebar",
      group: t("Layout"),
      label: t("Toggle sidebar"),
      shortcut: "sidebar",
      keywords: "Toggle sidebar",
      run: shortcuts.sidebar,
    },
    {
      id: "chat",
      group: t("Layout"),
      label: t("Toggle chat"),
      shortcut: "chat",
      keywords: "Toggle chat Router",
      run: shortcuts.chat,
    },
    ...(shortcuts.focusMode
      ? [
          {
            id: "focus-mode",
            group: t("Layout"),
            label: t("Focus mode"),
            shortcut: "focusMode" as const,
            keywords: "focus zen distraction free 专注 收起",
            run: shortcuts.focusMode,
          },
        ]
      : []),
    ...appearance.map((command) => ({ ...command, searchOnly: true })),
    ...settingsCommands(t, settings),
    {
      id: "project-settings",
      group: t("Settings"),
      label: t("Project settings"),
      shortcut: "projectSettings",
      keywords: "Open Project Settings",
      run: () => edit(),
    },
    {
      id: "shortcuts",
      group: t("Settings"),
      label: t("Keyboard shortcuts"),
      shortcut: "shortcuts",
      keywords: "Keyboard shortcuts",
      run: () => openOverlay("shortcuts"),
    },
  ];
}
