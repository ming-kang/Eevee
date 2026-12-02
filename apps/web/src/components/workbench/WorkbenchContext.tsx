import type {
  InboxItem,
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
  TicketId,
  TicketView,
} from "@eevee/protocol";
import { createContext, useContext } from "react";
import type { ProjectSection, SettingsSection } from "../../lib/router.ts";
import type { ThemePreference } from "../../lib/theme.ts";
import type { InspectorState, InspectorTab } from "../../lib/workbench-state.ts";

export type WorkbenchContextValue = {
  readonly projects: readonly ProjectSummary[];
  readonly summaries: Readonly<Record<string, ProjectActivitySummary>>;
  readonly project: ProjectSummary;
  readonly projectState: ProjectState | undefined;
  readonly loadingProjectState: boolean;
  readonly section: ProjectSection;
  readonly activeStageTicketId: TicketId | undefined;
  readonly inspector: InspectorState;
  readonly themePreference: ThemePreference;
  readonly selectProject: (projectId: ProjectId) => void;
  readonly selectSection: (section: ProjectSection) => void;
  readonly openTicketInStage: (ticketId: TicketId) => void;
  readonly inspectTicket: (ticketId: TicketId, tab?: InspectorTab) => void;
  readonly focusInspector: (ticketId: TicketId) => void;
  readonly toggleInspector: () => void;
  readonly closeInspector: () => void;
  readonly setInspectorTab: (tab: InspectorTab) => void;
  readonly clearInspectedTicket: () => void;
  readonly applyTicketView: (updated: TicketView) => void;
  readonly applyInboxItem: (updated: InboxItem) => void;
  readonly refreshProjectState: () => Promise<void>;
  readonly deleteTicket: (ticketId: TicketId) => void;
  readonly forkTicket: (forked: TicketView) => void;
  readonly openCreateDraft: () => void;
  readonly openNewProject: () => void;
  readonly openEditProject: () => void;
  readonly openSettings: (section?: SettingsSection) => void;
  readonly toggleNav: () => void;
  readonly setNavTitleWidth: (widthPx: number) => void;
  readonly cycleTheme: () => void;
  readonly openShortcuts: () => void;
  readonly logout: () => void;
};

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

export const WorkbenchProvider = WorkbenchContext.Provider;

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) {
    throw new Error("useWorkbench must be used within WorkbenchProvider");
  }
  return ctx;
}
