import { LeftPanelOpenIcon } from "@earendil-works/elanor-icons-react";
import { IconButton } from "@earendil-works/elanor-react";
import type { CSSProperties } from "react";
import { BrandLogo } from "./components/BrandLogo.tsx";
import { EvTooltip } from "./components/EvTooltip.tsx";
import { LoginView } from "./components/LoginView.tsx";
import { MemoryPage } from "./components/MemoryPage.tsx";
import { Sash } from "./components/Sash.tsx";
import { ToastHost } from "./components/ToastHost.tsx";
import { UsagePage } from "./components/UsagePage.tsx";
import { InboxStage } from "./components/workbench/InboxStage.tsx";
import { ProjectNav } from "./components/workbench/ProjectNav.tsx";
import { ReadinessBanner } from "./components/workbench/ReadinessBanner.tsx";
import { RightInspector } from "./components/workbench/RightInspector.tsx";
import { RouterStage } from "./components/workbench/RouterStage.tsx";
import { TicketStage } from "./components/workbench/TicketStage.tsx";
import { useWorkbenchController } from "./components/workbench/useWorkbenchController.ts";
import { WelcomeEmptySurface } from "./components/workbench/WelcomeEmptySurface.tsx";
import { WorkbenchProvider } from "./components/workbench/WorkbenchContext.tsx";
import { WorkbenchOverlays } from "./components/workbench/WorkbenchOverlays.tsx";
import { useI18n } from "./lib/i18n.ts";
import { INSPECTOR_MAX, INSPECTOR_MIN, NAV_MAX } from "./lib/layout.ts";
import { modLabel } from "./lib/shortcuts.ts";
import { useAuthSession } from "./lib/useAuthSession.ts";

export function App() {
  const { t } = useI18n();
  const { auth, login, logout } = useAuthSession();
  const authenticated = auth.kind === "authenticated";
  const controller = useWorkbenchController({ authenticated, logout });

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

  const {
    activeProject,
    activeSection,
    inspector,
    layout,
    projectsStore,
    readiness,
    readinessDismissed,
    dismissReadiness,
    openSettings,
    selectSection,
    theme,
    workbenchValue,
  } = controller;

  const showNav = activeProject !== undefined;
  const showInspector = activeProject !== undefined && inspector.open;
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

  const shellBody = (
    <div className={shellClassName} style={shellStyle}>
      {showNav && (
        <aside
          className={`ev-nav-col${layout.navDrawerOpen ? " drawer-open" : ""}`}
          aria-label={t("app.mainNav")}
        >
          <ProjectNav />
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
            onDismiss={dismissReadiness}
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
              <EvTooltip content={t("app.toggleNav", { shortcut: `${modLabel()}B` })} side="bottom">
                <IconButton aria-label={t("app.expandSide")} onClick={layout.toggleNav}>
                  <LeftPanelOpenIcon width={16} height={16} />
                </IconButton>
              </EvTooltip>
            </div>
          )}

          {!activeProject ? (
            <WelcomeEmptySurface
              loading={!projectsStore.loaded && projectsStore.loading}
              themePreference={theme.preference}
              onCycleTheme={theme.cycle}
              onOpenSettings={() => openSettings("general")}
              onLogout={() => void logout()}
              onNewProject={() => controller.setNewProjectOpen(true)}
            />
          ) : activeSection.kind === "router" ? (
            <RouterStage />
          ) : activeSection.kind === "inbox" ? (
            <InboxStage />
          ) : activeSection.kind === "ticket" ? (
            <TicketStage ticketId={activeSection.ticketId} />
          ) : activeSection.kind === "memory" ? (
            <MemoryPage
              key={activeProject.id}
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
          {showInspector && <RightInspector />}
        </aside>
      )}

      <button
        type="button"
        className={`ev-drawer-backdrop${backdropOn ? " on" : ""}`}
        aria-label={t("common.close")}
        tabIndex={backdropOn ? 0 : -1}
        onClick={() => {
          layout.closeNavDrawer();
          if (layout.inspectorDrawerMode) controller.closeInspectorPanel();
        }}
      />
    </div>
  );

  return (
    <div className="ev-viewport">
      {workbenchValue ? (
        <WorkbenchProvider value={workbenchValue}>{shellBody}</WorkbenchProvider>
      ) : (
        shellBody
      )}
      <WorkbenchOverlays controller={controller} />
    </div>
  );
}
