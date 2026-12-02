import type {
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
  TicketId,
} from "@eevee/protocol";
import type { PaletteItem } from "../components/CommandPalette.tsx";
import { ticketDisplayStatusLabel } from "./format.ts";
import { t as defaultTranslate, type TranslateFn } from "./i18n.ts";
import { modLabel } from "./shortcuts.ts";
import type { ThemePreference } from "./theme.ts";
import {
  projectActivityStage,
  routerActivityStage,
  sortTicketsByPriority,
  ticketVisualStage,
} from "./workbench-state.ts";

export function buildWorkbenchPaletteItems({
  t = defaultTranslate,
  projects,
  summaries,
  activeProject,
  activeState,
  themePreference,
  onSelectProject,
  onSelectRouter,
  onSelectInbox,
  onSelectTicket,
  onSelectMemory,
  onSelectUsage,
  onEditProject,
  onCreateDraft,
  onNewProject,
  onOpenSettings,
  onCycleTheme,
  onOpenShortcuts,
  onToggleNav,
  onToggleInspector,
}: {
  readonly t?: TranslateFn;
  readonly projects: readonly ProjectSummary[];
  readonly summaries: Readonly<Record<string, ProjectActivitySummary>>;
  readonly activeProject: ProjectSummary | undefined;
  readonly activeState: ProjectState | undefined;
  readonly themePreference: ThemePreference;
  readonly onSelectProject: (projectId: ProjectId) => void;
  readonly onSelectRouter: () => void;
  readonly onSelectInbox: () => void;
  readonly onSelectTicket: (ticketId: TicketId) => void;
  readonly onSelectMemory: () => void;
  readonly onSelectUsage: () => void;
  readonly onEditProject?: () => void;
  readonly onCreateDraft: () => void;
  readonly onNewProject: () => void;
  readonly onOpenSettings: () => void;
  readonly onCycleTheme: () => void;
  readonly onOpenShortcuts: () => void;
  readonly onToggleNav: () => void;
  readonly onToggleInspector: () => void;
}): PaletteItem[] {
  const mod = modLabel();
  const items: PaletteItem[] = [];

  if (activeProject) {
    const pendingCount = activeState?.inbox.filter((i) => i.status === "pending").length ?? 0;
    items.push(
      {
        id: "nav:router",
        group: t("palette.group.nav"),
        label: t("nav.router"),
        meta: activeProject.title,
        stage: routerActivityStage(activeState?.router.activity),
        run: onSelectRouter,
      },
      {
        id: "nav:inbox",
        group: t("palette.group.nav"),
        label: t("nav.inbox"),
        meta: pendingCount > 0 ? String(pendingCount) : activeProject.title,
        stage: pendingCount > 0 ? "answer" : "idle",
        run: onSelectInbox,
      },
      {
        id: "nav:memory",
        group: t("palette.group.nav"),
        label: t("project.tab.memory"),
        meta: activeProject.title,
        run: onSelectMemory,
      },
      {
        id: "nav:usage",
        group: t("palette.group.nav"),
        label: t("project.tab.usage"),
        meta: activeProject.title,
        run: onSelectUsage,
      },
    );

    const sortedTickets = sortTicketsByPriority(activeState?.tickets ?? []);
    for (const tv of sortedTickets) {
      items.push({
        id: `ticket:${tv.ticket.id}`,
        group: t("palette.group.tickets"),
        label: tv.ticket.title,
        meta: `${tv.ticket.id} · ${ticketDisplayStatusLabel(tv.displayStatus, t)}`,
        stage: ticketVisualStage(tv),
        keywords: `${tv.ticket.id} ${tv.ticket.status} ${tv.displayStatus}`,
        run: () => onSelectTicket(tv.ticket.id),
      });
    }
  }

  for (const project of projects) {
    const summary = summaries[project.id];
    items.push({
      id: `project:${project.id}`,
      group: t("palette.group.projects"),
      label: project.title,
      meta: project.id,
      stage: projectActivityStage(summary),
      keywords: project.workspaces.join(" "),
      run: () => onSelectProject(project.id),
    });
  }

  items.push(
    ...(activeProject
      ? [
          {
            id: "act:new-draft",
            group: t("palette.group.actions"),
            label: t("ticket.newDraft"),
            run: onCreateDraft,
          },
          ...(onEditProject
            ? [
                {
                  id: "act:edit-project",
                  group: t("palette.group.actions"),
                  label: t("sidebar.editProject"),
                  meta: activeProject.title,
                  run: onEditProject,
                },
              ]
            : []),
        ]
      : []),
    {
      id: "act:new-project",
      group: t("palette.group.actions"),
      label: t("palette.newProject"),
      run: onNewProject,
    },
    {
      id: "act:settings",
      group: t("palette.group.actions"),
      label: t("palette.openSettings"),
      keys: [mod, ","],
      run: onOpenSettings,
    },
    {
      id: "act:theme",
      group: t("palette.group.actions"),
      label: t("palette.cycleTheme", { theme: t(`sidebar.theme.${themePreference}` as const) }),
      run: onCycleTheme,
    },
    {
      id: "act:toggle-nav",
      group: t("palette.group.actions"),
      label: t("palette.toggleNav"),
      keys: [mod, "B"],
      run: onToggleNav,
    },
    {
      id: "act:toggle-inspector",
      group: t("palette.group.actions"),
      label: t("palette.toggleInspector"),
      keys: [mod, "Alt", "B"],
      run: onToggleInspector,
    },
    {
      id: "act:shortcuts",
      group: t("palette.group.actions"),
      label: t("palette.openShortcuts"),
      keys: ["?"],
      run: onOpenShortcuts,
    },
  );

  return items;
}
