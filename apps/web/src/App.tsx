import {
  AddIcon,
  ContrastIcon,
  DarkModeIcon,
  LeftPanelOpenIcon,
  LightModeIcon,
  LogoutIcon,
  SettingsIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, Heading, IconButton } from "@earendil-works/elanor-react";
import type { ProjectId, ProjectSummary, TicketId, TicketView } from "@eevee/protocol";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrandLogo } from "./components/BrandLogo.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ConfirmModal } from "./components/ConfirmModal.tsx";
import { EvTooltip } from "./components/EvTooltip.tsx";
import { LoginView } from "./components/LoginView.tsx";
import { MemoryPage } from "./components/MemoryPage.tsx";
import { ProjectModal } from "./components/ProjectModal.tsx";
import { Sash } from "./components/Sash.tsx";
import { SettingsView } from "./components/SettingsView.tsx";
import { ShortcutSheet } from "./components/ShortcutSheet.tsx";
import { ToastHost } from "./components/ToastHost.tsx";
import { UsagePage } from "./components/UsagePage.tsx";
import { CreateDraftModal } from "./components/workbench/CreateDraftModal.tsx";
import { InboxStage } from "./components/workbench/InboxStage.tsx";
import { ProjectEditModal } from "./components/workbench/ProjectEditModal.tsx";
import { ProjectNav } from "./components/workbench/ProjectNav.tsx";
import { ReadinessBanner } from "./components/workbench/ReadinessBanner.tsx";
import { RightInspector } from "./components/workbench/RightInspector.tsx";
import { RouterStage } from "./components/workbench/RouterStage.tsx";
import { TicketStage } from "./components/workbench/TicketStage.tsx";
import { api } from "./lib/api.ts";
import { useI18n } from "./lib/i18n.ts";
import { INSPECTOR_MAX, INSPECTOR_MIN, NAV_MAX, useWorkbenchLayout } from "./lib/layout.ts";
import {
  type ProjectSection,
  type Route,
  readLastProjectId,
  resolveFallbackProjectId,
  type SettingsSection,
  useRoute,
  writeLastProjectId,
} from "./lib/router.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "./lib/shortcut-stack.ts";
import { modLabel } from "./lib/shortcuts.ts";
import { useTheme } from "./lib/theme.ts";
import { showToast } from "./lib/toasts.ts";
import { useAuthSession } from "./lib/useAuthSession.ts";
import { useProjectState } from "./lib/useProjectState.ts";
import { useProjectSummaries } from "./lib/useProjectSummaries.ts";
import { useReadiness } from "./lib/useReadiness.ts";
import { buildWorkbenchPaletteItems } from "./lib/workbench-palette.ts";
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
} from "./lib/workbench-state.ts";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.closest("input, textarea, select, [contenteditable='true']") !== null;
}

export function App() {
  const { t } = useI18n();
  const theme = useTheme();
  const { auth, login, logout } = useAuthSession();
  const authenticated = auth.kind === "authenticated";

  const { route, navigate } = useRoute();
  const projectsStore = useProjectSummaries(authenticated);
  const readiness = useReadiness(authenticated);

  const [readinessDismissed, setReadinessDismissed] = useState(false);
  const [inspector, setInspector] = useState<InspectorState>(INITIAL_INSPECTOR_STATE);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [createDraftOpen, setCreateDraftOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<ProjectSummary | undefined>(undefined);
  const [deletingProject, setDeletingProject] = useState<ProjectSummary | undefined>(undefined);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [navTitleWidth, setNavTitleWidth] = useState<number | undefined>(undefined);

  const lastSurfaceRouteRef = useRef<Exclude<Route, { readonly name: "settings" }>>({
    name: "root",
  });
  if (route.name !== "settings") {
    lastSurfaceRouteRef.current = route;
  }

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
      if (fallbackId) {
        navigate({ name: "project", projectId: fallbackId, section: { kind: "router" } }, true);
      } else {
        navigate({ name: "root" }, true);
      }
    }
  }, [authenticated, projectsStore.loaded, projectsStore.projects, route, activeProject, navigate]);

  useEffect(() => {
    if (activeProject) {
      writeLastProjectId(activeProject.id);
    }
  }, [activeProject]);

  useEffect(() => {
    if (!projectState.removed || !activeProject) return;
    projectsStore.removeProject(activeProject.id);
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
    if (!projectState.state) return;
    setInspector((prev) => reconcileInspectorWithTickets(prev, projectState.state?.tickets ?? []));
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

  const handleInspectTicket = useCallback((ticketId: TicketId, tab: InspectorTab = "spec") => {
    setInspector((prev) => inspectTicketInPanel(prev, ticketId, tab));
  }, []);

  const handleFocusInspector = useCallback((ticketId: TicketId) => {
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
    (section: SettingsSection = "general") => {
      navigate({ name: "settings", section });
    },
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
    if (fallbackId) {
      navigate({ name: "project", projectId: fallbackId, section: { kind: "router" } });
    } else {
      navigate({ name: "root" });
    }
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
        navigate({
          name: "project",
          projectId: activeProject.id,
          section: { kind: "router" },
        });
      }
    },
    [projectState, activeProject, navigate],
  );

  const handleConfirmDeleteProject = async () => {
    if (!deletingProject) return;
    setDeletingBusy(true);
    setDeleteError(undefined);
    try {
      await api.deleteProject(deletingProject.id);
      const removedId = deletingProject.id;
      const removedTitle = deletingProject.title;
      projectsStore.removeProject(removedId);
      setDeletingProject(undefined);
      showToast(t("project.delete.deleted", { title: removedTitle }));
      if (activeProject?.id === removedId) {
        const remaining = projectsStore.projects.filter((p) => p.id !== removedId);
        const nextId = remaining[0]?.id;
        if (nextId) {
          navigate({ name: "project", projectId: nextId, section: { kind: "router" } }, true);
        } else {
          navigate({ name: "root" }, true);
        }
      }
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingBusy(false);
    }
  };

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
      if (mod && key === "b" && event.altKey) {
        event.preventDefault();
        handleToggleInspector();
        return true;
      }
      if (mod && key === "b" && !event.altKey) {
        event.preventDefault();
        layout.toggleNav();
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

  const paletteItems = useMemo(
    () =>
      buildWorkbenchPaletteItems({
        projects: projectsStore.projects,
        summaries: projectsStore.summaries,
        activeProject,
        activeState: projectState.state,
        themePreference: theme.preference,
        onSelectProject: selectProject,
        onSelectRouter: () => selectSection({ kind: "router" }),
        onSelectInbox: () => selectSection({ kind: "inbox" }),
        onSelectTicket: openTicketInStage,
        onSelectMemory: () => selectSection({ kind: "memory" }),
        onSelectUsage: () => selectSection({ kind: "usage" }),
        onEditProject: activeProject ? () => setEditingProject(activeProject) : undefined,
        onCreateDraft: () => setCreateDraftOpen(true),
        onNewProject: () => setNewProjectOpen(true),
        onOpenSettings: () => openSettings("general"),
        onCycleTheme: theme.cycle,
        onOpenShortcuts: () => setShortcutsOpen(true),
        onToggleNav: layout.toggleNav,
        onToggleInspector: handleToggleInspector,
      }),
    [
      projectsStore.projects,
      projectsStore.summaries,
      activeProject,
      projectState.state,
      theme.preference,
      theme.cycle,
      selectProject,
      selectSection,
      openTicketInStage,
      openSettings,
      layout.toggleNav,
      handleToggleInspector,
    ],
  );

  if (auth.kind === "loading") {
    return (
      <div className="ev-login-page">
        <div className="ev-connecting">
          <BrandLogo size={32} />
          <span className="ev-inline-muted">{t("app.connecting")}</span>
        </div>
      </div>
    );
  }

  if (auth.kind === "login" || auth.kind === "error") {
    return (
      <>
        <LoginView
          initialError={auth.kind === "error" ? auth.error : undefined}
          onAuthenticated={() => void login()}
        />
        <ToastHost />
      </>
    );
  }

  const showNav = activeProject !== undefined;
  const showInspector = activeProject !== undefined && inspector.open;
  const activeSection: ProjectSection =
    surfaceRoute.name === "project" ? surfaceRoute.section : { kind: "router" };
  const activeStageTicketId = activeSection.kind === "ticket" ? activeSection.ticketId : undefined;
  const showNavToggle = showNav && (layout.navDrawerMode || layout.navCollapsed);
  const backdropOn =
    (layout.navDrawerMode && layout.navDrawerOpen) || (layout.inspectorDrawerMode && showInspector);

  const shellStyle = {
    "--ev-nav-w": `${layout.effectiveNavWidth}px`,
    "--ev-inspector-w": `${layout.effectiveInspectorWidth}px`,
  } as CSSProperties;

  const shellClassName = [
    "ev-workbench",
    showNav ? "has-nav" : "no-nav",
    showNav && layout.navCollapsed ? "nav-collapsed" : "",
    showInspector ? "inspector-open" : "inspector-closed",
  ]
    .filter(Boolean)
    .join(" ");

  const themeName = t(`sidebar.theme.${theme.preference}` as const);
  const welcomeThemeIcon =
    theme.preference === "dark" ? (
      <DarkModeIcon width={16} height={16} />
    ) : theme.preference === "light" ? (
      <LightModeIcon width={16} height={16} />
    ) : (
      <ContrastIcon width={16} height={16} />
    );

  return (
    <div className="ev-viewport">
      <div className={shellClassName} style={shellStyle}>
        {showNav && (
          <aside
            className={`ev-nav-col${layout.navDrawerOpen ? " drawer-open" : ""}`}
            aria-label={t("app.mainNav")}
          >
            <ProjectNav
              projects={projectsStore.projects}
              summaries={projectsStore.summaries}
              project={activeProject}
              projectState={projectState.state}
              section={activeSection}
              themePreference={theme.preference}
              onSelectProject={selectProject}
              onNewProject={() => setNewProjectOpen(true)}
              onSelectSection={selectSection}
              onCreateDraft={() => setCreateDraftOpen(true)}
              onEditProject={() => {
                setEditingProject(activeProject);
                layout.closeNavDrawer();
              }}
              onToggleNav={layout.toggleNav}
              onTitleWidthChange={setNavTitleWidth}
              onCycleTheme={theme.cycle}
              onOpenShortcuts={() => setShortcutsOpen(true)}
              onOpenSettings={() => openSettings("general")}
              onLogout={() => void logout()}
            />
          </aside>
        )}

        {showNav && !layout.navCollapsed && !layout.navDrawerMode && (
          <Sash
            side="left"
            label={t("app.resizeSide")}
            min={layout.effectiveNavMin}
            max={NAV_MAX}
            now={layout.effectiveNavWidth}
            onResize={layout.setNavWidth}
            onReset={layout.resetNavWidth}
          />
        )}

        <main className="ev-stage-col">
          {readiness.report && !readiness.report.ready && !readinessDismissed && (
            <ReadinessBanner
              report={readiness.report}
              loading={readiness.loading}
              onOpenSettings={openSettings}
              onRefresh={() => void readiness.refresh()}
              onDismiss={() => setReadinessDismissed(true)}
            />
          )}

          {projectsStore.error && (
            <div className="ev-page-banner">
              <div className="ev-error-banner">
                {t("app.projectsRefreshError", { error: projectsStore.error })}
              </div>
            </div>
          )}

          <div className="ev-stage-surface">
            {showNavToggle && (
              <div className="ev-nav-toggle-float">
                <EvTooltip
                  content={t("app.toggleNav", { shortcut: `${modLabel()}B` })}
                  side="bottom"
                >
                  <IconButton aria-label={t("app.expandSide")} onClick={layout.toggleNav}>
                    <LeftPanelOpenIcon width={16} height={16} />
                  </IconButton>
                </EvTooltip>
              </div>
            )}

            {!activeProject ? (
              <div className="ev-welcome-surface">
                <div className="ev-welcome-topbar">
                  <EvTooltip content={t("sidebar.theme", { theme: themeName })} side="bottom">
                    <IconButton
                      aria-label={t("sidebar.theme", { theme: themeName })}
                      onClick={theme.cycle}
                    >
                      {welcomeThemeIcon}
                    </IconButton>
                  </EvTooltip>
                  <EvTooltip content={t("sidebar.settings")} side="bottom">
                    <IconButton
                      aria-label={t("sidebar.settings")}
                      onClick={() => openSettings("general")}
                    >
                      <SettingsIcon width={16} height={16} />
                    </IconButton>
                  </EvTooltip>
                  <EvTooltip content={t("sidebar.logout")} side="bottom">
                    <IconButton aria-label={t("sidebar.logout")} onClick={() => void logout()}>
                      <LogoutIcon width={16} height={16} />
                    </IconButton>
                  </EvTooltip>
                </div>
                <div className="ev-stage-empty ev-empty-welcome">
                  <BrandLogo size={40} />
                  {!projectsStore.loaded && projectsStore.loading ? (
                    <span className="ev-inline-muted">{t("common.loading")}</span>
                  ) : (
                    <>
                      <Heading level={1} size={4} className="ev-stage-empty-title">
                        Eevee
                      </Heading>
                      <Button
                        hierarchy="primary"
                        iconStart={<AddIcon width={16} height={16} />}
                        onClick={() => setNewProjectOpen(true)}
                      >
                        {t("sidebar.newProject")}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            ) : activeSection.kind === "router" ? (
              <RouterStage
                project={activeProject}
                projectState={projectState.state}
                inspectorOpen={inspector.open}
                onInspectTicket={handleInspectTicket}
                onToggleInspector={handleToggleInspector}
              />
            ) : activeSection.kind === "inbox" ? (
              <InboxStage
                projectId={activeProject.id}
                projectState={projectState.state}
                inspectorOpen={inspector.open}
                onToggleInspector={handleToggleInspector}
                onInboxUpdated={projectState.applyInboxItem}
                onTicketUpdated={projectState.applyTicketView}
                onOpenTicket={openTicketInStage}
                onInspectTicket={handleInspectTicket}
              />
            ) : activeSection.kind === "ticket" ? (
              <TicketStage
                project={activeProject}
                projectState={projectState.state}
                ticketId={activeSection.ticketId}
                loadingState={projectState.loading}
                inspectorOpen={inspector.open}
                onInspectTicket={handleInspectTicket}
                onFocusInspector={handleFocusInspector}
                onToggleInspector={handleToggleInspector}
                onTicketUpdated={projectState.applyTicketView}
                onTicketDeleted={handleTicketDeleted}
                onForked={handleDraftCreated}
                onOpenRouter={() => selectSection({ kind: "router" })}
                onOpenInbox={() => selectSection({ kind: "inbox" })}
                onRequestRefresh={projectState.refresh}
                onOpenSettings={openSettings}
              />
            ) : activeSection.kind === "memory" ? (
              <MemoryPage
                project={activeProject}
                onBackToRouter={() => selectSection({ kind: "router" })}
                onProjectUpdated={projectsStore.upsertProject}
                onOpenMemorySettings={() => openSettings("memory")}
              />
            ) : (
              <UsagePage
                project={activeProject}
                onBackToRouter={() => selectSection({ kind: "router" })}
              />
            )}
          </div>
        </main>

        {showInspector && !layout.inspectorDrawerMode && (
          <Sash
            side="right"
            label={t("app.resizeRail")}
            min={INSPECTOR_MIN}
            max={INSPECTOR_MAX}
            now={layout.effectiveInspectorWidth}
            onResize={layout.setInspectorWidth}
            onReset={layout.resetInspectorWidth}
          />
        )}

        {activeProject && (
          <aside
            className={`ev-inspector-col${showInspector && layout.inspectorDrawerMode ? " drawer-open" : ""}`}
            aria-label={t("inspector.title")}
            aria-hidden={!showInspector || undefined}
          >
            {showInspector && (
              <RightInspector
                projectId={activeProject.id}
                tickets={projectState.state?.tickets ?? []}
                inbox={projectState.state?.inbox ?? []}
                inspectedTicketId={inspector.ticketId}
                activeStageTicketId={activeStageTicketId}
                tab={inspector.tab}
                onTabChange={(nextTab) => setInspector((prev) => setInspectorTab(prev, nextTab))}
                onSelectInspectedTicket={(tid) =>
                  setInspector((prev) => inspectTicketInPanel(prev, tid))
                }
                onBackToOverview={() => setInspector(clearInspectedTicket)}
                onOpenTicketInStage={openTicketInStage}
                onInboxUpdated={projectState.applyInboxItem}
                onTicketUpdated={projectState.applyTicketView}
                onRequestRefresh={projectState.refresh}
                onClose={() => setInspector(closeInspector)}
              />
            )}
          </aside>
        )}

        <button
          type="button"
          className={`ev-drawer-backdrop${backdropOn ? " on" : ""}`}
          aria-label={t("common.close")}
          tabIndex={backdropOn ? 0 : -1}
          onClick={() => {
            layout.closeNavDrawer();
            if (layout.inspectorDrawerMode) setInspector(closeInspector);
          }}
        />
      </div>

      {route.name === "settings" && (
        <SettingsView
          section={route.section}
          onSelectSection={(next) => navigate({ name: "settings", section: next })}
          onClose={closeSettings}
        />
      )}

      <ProjectModal
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        onCreated={(created) => {
          projectsStore.upsertProject(created);
          selectProject(created.id);
        }}
      />

      <ProjectEditModal
        project={editingProject}
        onClose={() => setEditingProject(undefined)}
        onUpdated={(updated) => {
          projectsStore.upsertProject(updated);
          setEditingProject((prev) => (prev?.id === updated.id ? updated : prev));
        }}
        onRequestDelete={(target) => {
          setEditingProject(undefined);
          setDeleteError(undefined);
          setDeletingProject(target);
        }}
      />

      <CreateDraftModal
        open={createDraftOpen}
        projectId={activeProject?.id}
        onOpenChange={setCreateDraftOpen}
        onCreated={handleDraftCreated}
      />

      <ConfirmModal
        open={deletingProject !== undefined}
        onOpenChange={(next) => {
          if (!next) setDeletingProject(undefined);
        }}
        title={t("project.delete.title", { title: deletingProject?.title ?? "" })}
        description={
          <span>
            {t("project.delete.bodyPrefix")}
            <strong>{t("project.delete.bodyStrong")}</strong>
            {t("project.delete.bodySuffix")}
          </span>
        }
        confirmLabel={t("project.delete.confirm")}
        tone="danger"
        pending={deletingBusy}
        error={deleteError}
        onConfirm={handleConfirmDeleteProject}
      />

      <CommandPalette
        open={paletteOpen}
        items={paletteItems}
        onClose={() => setPaletteOpen(false)}
      />

      <ShortcutSheet open={shortcutsOpen} onOpenChange={setShortcutsOpen} />

      <ToastHost />
    </div>
  );
}
