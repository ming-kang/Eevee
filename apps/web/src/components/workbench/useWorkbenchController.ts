import type { ProjectId, ProjectSummary, TicketId, TicketView } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWorkbenchLayout } from "../../lib/layout.ts";
import {
  type ProjectSection,
  type Route,
  readLastProjectId,
  resolveFallbackProjectId,
  type SettingsSection,
  useRoute,
  writeLastProjectId,
} from "../../lib/router.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import { useTheme } from "../../lib/theme.ts";
import { useProjectState } from "../../lib/useProjectState.ts";
import { useProjectSummaries } from "../../lib/useProjectSummaries.ts";
import { useReadiness } from "../../lib/useReadiness.ts";
import {
  clearInspectedTicket,
  closeInspector,
  INITIAL_INSPECTOR_STATE,
  type InspectorState,
  type InspectorTab,
  inspectTicketInPanel,
  reconcileInspectorWithTickets,
  setInspectorTab,
  syncInspectorWithRoute,
  toggleInspector,
} from "../../lib/workbench-state.ts";
import { isEditableTarget } from "./dom.ts";
import type { WorkbenchContextValue } from "./WorkbenchContext.tsx";

export function useWorkbenchController({
  authenticated,
  logout,
}: {
  readonly authenticated: boolean;
  readonly logout: () => Promise<void>;
}) {
  const theme = useTheme();
  const { route, navigate } = useRoute();
  const projectsStore = useProjectSummaries(authenticated);
  const readiness = useReadiness(authenticated);

  const [readinessDismissed, setReadinessDismissed] = useState(false);
  const [inspector, setInspector] = useState<InspectorState>(INITIAL_INSPECTOR_STATE);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [createDraftOpen, setCreateDraftOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<ProjectSummary | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [navTitleWidth, setNavTitleWidth] = useState<number | undefined>(undefined);

  const lastSurfaceRouteRef = useRef<Exclude<Route, { readonly name: "settings" }>>({
    name: "root",
  });
  if (route.name !== "settings") lastSurfaceRouteRef.current = route;

  const surfaceRoute = route.name === "settings" ? lastSurfaceRouteRef.current : route;
  const routeProjectId = surfaceRoute.name === "project" ? surfaceRoute.projectId : undefined;

  const activeProject = useMemo(
    () =>
      routeProjectId
        ? projectsStore.projects.find((item) => item.id === routeProjectId)
        : undefined,
    [projectsStore.projects, routeProjectId],
  );

  const projectState = useProjectState(authenticated ? activeProject?.id : undefined);

  useEffect(() => {
    if (!authenticated || !projectsStore.loaded) return;
    if (route.name === "root") {
      const fallbackId = resolveFallbackProjectId(projectsStore.projects, readLastProjectId());
      if (fallbackId) {
        navigate({ name: "project", projectId: fallbackId, section: { kind: "router" } }, true);
      }
      return;
    }
    if (route.name === "project" && !activeProject) {
      const fallbackId = resolveFallbackProjectId(projectsStore.projects, undefined);
      navigate(
        fallbackId
          ? { name: "project", projectId: fallbackId, section: { kind: "router" } }
          : { name: "root" },
        true,
      );
    }
  }, [authenticated, projectsStore.loaded, projectsStore.projects, route, activeProject, navigate]);

  useEffect(() => {
    if (activeProject) writeLastProjectId(activeProject.id);
  }, [activeProject]);

  useEffect(() => {
    if (projectState.removed && activeProject) projectsStore.removeProject(activeProject.id);
  }, [projectState.removed, activeProject, projectsStore]);

  const prevProjectIdRef = useRef<ProjectId | undefined>(undefined);
  useEffect(() => {
    if (prevProjectIdRef.current !== activeProject?.id) {
      prevProjectIdRef.current = activeProject?.id;
      setInspector((prev) => ({
        ...prev,
        ticketId:
          surfaceRoute.name === "project" && surfaceRoute.section.kind === "ticket"
            ? surfaceRoute.section.ticketId
            : null,
      }));
    }
  }, [activeProject?.id, surfaceRoute]);

  useEffect(() => {
    setInspector((prev) => syncInspectorWithRoute(prev, surfaceRoute));
  }, [surfaceRoute]);

  useEffect(() => {
    if (projectState.state) {
      setInspector((prev) =>
        reconcileInspectorWithTickets(prev, projectState.state?.tickets ?? []),
      );
    }
  }, [projectState.state]);

  const layout = useWorkbenchLayout(inspector.open && activeProject !== undefined, navTitleWidth);

  const selectProject = useCallback(
    (projectId: ProjectId) => {
      navigate({ name: "project", projectId, section: { kind: "router" } });
      layout.closeNavDrawer();
    },
    [navigate, layout],
  );

  const selectSection = useCallback(
    (section: ProjectSection) => {
      if (!activeProject) return;
      navigate({ name: "project", projectId: activeProject.id, section });
      layout.closeNavDrawer();
    },
    [activeProject, navigate, layout],
  );

  const openTicketInStage = useCallback(
    (ticketId: TicketId) => {
      if (!activeProject) return;
      navigate({
        name: "project",
        projectId: activeProject.id,
        section: { kind: "ticket", ticketId },
      });
      layout.closeNavDrawer();
    },
    [activeProject, navigate, layout],
  );

  const inspectTicket = useCallback((ticketId: TicketId, tab: InspectorTab = "spec") => {
    setInspector((prev) => inspectTicketInPanel(prev, ticketId, tab));
  }, []);

  const focusInspector = useCallback((ticketId: TicketId) => {
    setInspector((prev) =>
      prev.open && prev.ticketId === ticketId
        ? closeInspector(prev)
        : inspectTicketInPanel(prev, ticketId),
    );
  }, []);

  const handleToggleInspector = useCallback(() => {
    const stageTicketId =
      surfaceRoute.name === "project" && surfaceRoute.section.kind === "ticket"
        ? surfaceRoute.section.ticketId
        : null;
    setInspector((prev) => toggleInspector(prev, stageTicketId));
  }, [surfaceRoute]);

  const openSettings = useCallback(
    (section: SettingsSection = "general") => navigate({ name: "settings", section }),
    [navigate],
  );

  const closeSettings = useCallback(() => {
    setReadinessDismissed(false);
    void readiness.refresh();
    const target = lastSurfaceRouteRef.current;
    if (target.name === "project") {
      navigate(target);
      return;
    }
    const fallbackId = resolveFallbackProjectId(projectsStore.projects, readLastProjectId());
    navigate(
      fallbackId
        ? { name: "project", projectId: fallbackId, section: { kind: "router" } }
        : { name: "root" },
    );
  }, [navigate, projectsStore.projects, readiness]);

  const handleDraftCreated = useCallback(
    (created: TicketView) => {
      projectState.applyTicketView(created);
      openTicketInStage(created.ticket.id);
    },
    [projectState, openTicketInStage],
  );

  const handleTicketDeleted = useCallback(
    (ticketId: TicketId) => {
      projectState.removeTicket(ticketId);
      if (activeProject) {
        navigate({ name: "project", projectId: activeProject.id, section: { kind: "router" } });
      }
    },
    [projectState, activeProject, navigate],
  );

  const handleProjectDeleted = useCallback(
    (removedId: ProjectId) => {
      projectsStore.removeProject(removedId);
      if (activeProject?.id !== removedId) return;
      const nextId = projectsStore.projects.find((p) => p.id !== removedId)?.id;
      navigate(
        nextId
          ? { name: "project", projectId: nextId, section: { kind: "router" } }
          : { name: "root" },
        true,
      );
    },
    [projectsStore, activeProject?.id, navigate],
  );

  useShortcutLayer({
    id: "workbench-global",
    active: authenticated && route.name !== "settings",
    priority: SHORTCUT_PRIORITY.GLOBAL,
    onKeyDown: (event) => {
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && key === "k") {
        event.preventDefault();
        setPaletteOpen((prev) => !prev);
        return true;
      }
      if (mod && event.key === ",") {
        event.preventDefault();
        openSettings("general");
        return true;
      }
      if (mod && key === "b") {
        event.preventDefault();
        if (event.altKey) handleToggleInspector();
        else layout.toggleNav();
        return true;
      }
      if (event.key === "?" && !mod && !event.altKey && !isEditableTarget(event.target)) {
        event.preventDefault();
        setShortcutsOpen((prev) => !prev);
        return true;
      }
      return false;
    },
  });

  const activeSection: ProjectSection =
    surfaceRoute.name === "project" ? surfaceRoute.section : { kind: "router" };
  const activeStageTicketId = activeSection.kind === "ticket" ? activeSection.ticketId : undefined;

  const workbenchValue = useMemo<WorkbenchContextValue | null>(
    () =>
      activeProject
        ? {
            projects: projectsStore.projects,
            summaries: projectsStore.summaries,
            project: activeProject,
            projectState: projectState.state,
            loadingProjectState: projectState.loading,
            section: activeSection,
            activeStageTicketId,
            inspector,
            themePreference: theme.preference,
            selectProject,
            selectSection,
            openTicketInStage,
            inspectTicket,
            focusInspector,
            toggleInspector: handleToggleInspector,
            closeInspector: () => setInspector(closeInspector),
            setInspectorTab: (tab) => setInspector((prev) => setInspectorTab(prev, tab)),
            clearInspectedTicket: () => setInspector(clearInspectedTicket),
            applyTicketView: projectState.applyTicketView,
            applyInboxItem: projectState.applyInboxItem,
            refreshProjectState: projectState.refresh,
            deleteTicket: handleTicketDeleted,
            forkTicket: handleDraftCreated,
            openCreateDraft: () => setCreateDraftOpen(true),
            openNewProject: () => setNewProjectOpen(true),
            openEditProject: () => {
              setEditingProject(activeProject);
              layout.closeNavDrawer();
            },
            openSettings,
            toggleNav: layout.toggleNav,
            setNavTitleWidth,
            cycleTheme: theme.cycle,
            openShortcuts: () => setShortcutsOpen(true),
            logout: () => void logout(),
          }
        : null,
    [
      activeProject,
      projectsStore.projects,
      projectsStore.summaries,
      projectState.state,
      projectState.loading,
      projectState.applyTicketView,
      projectState.applyInboxItem,
      projectState.refresh,
      activeSection,
      activeStageTicketId,
      inspector,
      theme.preference,
      theme.cycle,
      selectProject,
      selectSection,
      openTicketInStage,
      inspectTicket,
      focusInspector,
      handleToggleInspector,
      handleTicketDeleted,
      handleDraftCreated,
      layout,
      openSettings,
      logout,
    ],
  );

  return {
    route,
    navigate,
    theme,
    projectsStore,
    readiness,
    readinessDismissed,
    dismissReadiness: () => setReadinessDismissed(true),
    inspector,
    closeInspectorPanel: () => setInspector(closeInspector),
    layout,
    activeProject,
    activeSection,
    projectState,
    workbenchValue,
    selectProject,
    selectSection,
    openTicketInStage,
    openSettings,
    closeSettings,
    handleToggleInspector,
    handleDraftCreated,
    handleProjectDeleted,
    newProjectOpen,
    setNewProjectOpen,
    createDraftOpen,
    setCreateDraftOpen,
    editingProject,
    setEditingProject,
    paletteOpen,
    setPaletteOpen,
    shortcutsOpen,
    setShortcutsOpen,
  };
}

export type WorkbenchController = ReturnType<typeof useWorkbenchController>;
