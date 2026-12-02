import {
  AddIcon,
  BarChartIcon,
  CancelIcon,
  CheckCircleIcon,
  ContrastIcon,
  DarkModeIcon,
  ErrorIcon,
  InboxIcon,
  KeyboardIcon,
  LeftPanelCloseIcon,
  LightModeIcon,
  LogoutIcon,
  MemoryIcon,
  MoreHorizIcon,
  SettingsIcon,
  TuneIcon,
} from "@earendil-works/elanor-icons-react";
import { IconButton, Menu } from "@earendil-works/elanor-react";
import type {
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
  TicketId,
  TicketView,
} from "@eevee/protocol";
import { useMemo } from "react";
import { ticketDisplayStatusLabel } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
import type { ProjectSection } from "../../lib/router.ts";
import { modLabel } from "../../lib/shortcuts.ts";
import type { ThemePreference } from "../../lib/theme.ts";
import { routerActivityStage, sortTicketsByPriority } from "../../lib/workbench-state.ts";
import { EvTooltip } from "../EvTooltip.tsx";
import { RouterAvatar } from "../MascotAvatar.tsx";
import { ProjectSwitcher } from "./ProjectSwitcher.tsx";

function ThemeIcon({ preference }: { readonly preference: ThemePreference }) {
  if (preference === "dark") return <DarkModeIcon width={16} height={16} />;
  if (preference === "light") return <LightModeIcon width={16} height={16} />;
  return <ContrastIcon width={16} height={16} />;
}

function TicketStatusGlyph({ view }: { readonly view: TicketView }) {
  if (view.displayStatus === "needs_you") {
    return (
      <span className="ev-ticket-glyph" data-status="needs_you" aria-hidden="true">
        <ErrorIcon width={13} height={13} />
      </span>
    );
  }
  if (view.displayStatus === "done") {
    return (
      <span className="ev-ticket-glyph" data-status="done" aria-hidden="true">
        <CheckCircleIcon width={13} height={13} />
      </span>
    );
  }
  if (view.displayStatus === "cancelled") {
    return (
      <span className="ev-ticket-glyph" data-status="cancelled" aria-hidden="true">
        <CancelIcon width={13} height={13} />
      </span>
    );
  }
  if (view.displayStatus === "draft") {
    return <span className="ev-ticket-draft-ring" aria-hidden="true" />;
  }
  if (view.activity === "running") {
    return <span className="ev-dot" data-stage="working" aria-hidden="true" />;
  }
  if (view.activity === "failed") {
    return (
      <span className="ev-ticket-glyph" data-status="failed" aria-hidden="true">
        <ErrorIcon width={13} height={13} />
      </span>
    );
  }
  if (view.activity === "queued") {
    return <span className="ev-dot" data-stage="queued" aria-hidden="true" />;
  }
  return <span className="ev-dot" data-stage="done" aria-hidden="true" />;
}

export function ProjectNav({
  projects,
  summaries,
  project,
  projectState,
  section,
  themePreference,
  onSelectProject,
  onNewProject,
  onSelectSection,
  onCreateDraft,
  onEditProject,
  onToggleNav,
  onTitleWidthChange,
  onCycleTheme,
  onOpenShortcuts,
  onOpenSettings,
  onLogout,
}: {
  readonly projects: readonly ProjectSummary[];
  readonly summaries: Readonly<Record<string, ProjectActivitySummary>>;
  readonly project: ProjectSummary;
  readonly projectState: ProjectState | undefined;
  readonly section: ProjectSection;
  readonly themePreference: ThemePreference;
  readonly onSelectProject: (projectId: ProjectId) => void;
  readonly onNewProject: () => void;
  readonly onSelectSection: (section: ProjectSection) => void;
  readonly onCreateDraft: () => void;
  readonly onEditProject: () => void;
  readonly onToggleNav: () => void;
  readonly onTitleWidthChange: (widthPx: number) => void;
  readonly onCycleTheme: () => void;
  readonly onOpenShortcuts: () => void;
  readonly onOpenSettings: () => void;
  readonly onLogout: () => void;
}) {
  const { t } = useI18n();
  const { mascot } = useMascot();

  const pendingInboxCount = useMemo(
    () => projectState?.inbox.filter((item) => item.status === "pending").length ?? 0,
    [projectState],
  );
  const sortedTickets = useMemo(
    () => sortTicketsByPriority(projectState?.tickets ?? []),
    [projectState],
  );

  const routerStage = routerActivityStage(projectState?.router.activity);
  const themeName = t(`sidebar.theme.${themePreference}` as const);

  return (
    <div className="ev-nav-inner">
      <div className="ev-nav-header">
        <ProjectSwitcher
          projects={projects}
          summaries={summaries}
          activeProject={project}
          onSelectProject={onSelectProject}
          onNewProject={onNewProject}
          onTitleWidthChange={onTitleWidthChange}
        />

        <EvTooltip content={t("app.toggleNav", { shortcut: `${modLabel()}B` })} side="bottom">
          <IconButton
            aria-label={t("app.collapseSide")}
            className="ev-nav-header-collapse"
            onClick={onToggleNav}
          >
            <LeftPanelCloseIcon width={16} height={16} />
          </IconButton>
        </EvTooltip>
      </div>

      <div className="ev-nav-primary">
        <button
          type="button"
          className="ev-nav-row"
          data-active={section.kind === "router" || undefined}
          onClick={() => onSelectSection({ kind: "router" })}
        >
          <RouterAvatar mascot={mascot} size={17} />
          <span className="ev-nav-row-label">{t("nav.router")}</span>
          {routerStage !== "idle" && (
            <span className="ev-dot ev-push-end" data-stage={routerStage} />
          )}
        </button>

        <button
          type="button"
          className="ev-nav-row"
          data-active={section.kind === "inbox" || undefined}
          onClick={() => onSelectSection({ kind: "inbox" })}
        >
          <InboxIcon width={16} height={16} className="ev-nav-row-icon" />
          <span className="ev-nav-row-label">{t("nav.inbox")}</span>
          {pendingInboxCount > 0 && (
            <span className="ev-nav-count-badge" data-tone="warning">
              {pendingInboxCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className="ev-nav-row"
          data-active={section.kind === "memory" || undefined}
          onClick={() => onSelectSection({ kind: "memory" })}
        >
          <MemoryIcon width={16} height={16} className="ev-nav-row-icon" />
          <span className="ev-nav-row-label">{t("project.tab.memory")}</span>
        </button>

        <button
          type="button"
          className="ev-nav-row"
          data-active={section.kind === "usage" || undefined}
          onClick={() => onSelectSection({ kind: "usage" })}
        >
          <BarChartIcon width={16} height={16} className="ev-nav-row-icon" />
          <span className="ev-nav-row-label">{t("project.tab.usage")}</span>
        </button>

        <button type="button" className="ev-nav-row" onClick={onEditProject}>
          <TuneIcon width={16} height={16} className="ev-nav-row-icon" />
          <span className="ev-nav-row-label">{t("sidebar.editProject")}</span>
        </button>
      </div>

      <hr className="ev-nav-divider" />

      <div className="ev-nav-section-head">
        <span className="ev-nav-section-title">
          {t("nav.tickets")}
          {sortedTickets.length > 0 && (
            <span className="ev-nav-section-count ev-num">{sortedTickets.length}</span>
          )}
        </span>
        <EvTooltip content={t("ticket.newDraft")} side="top">
          <IconButton
            aria-label={t("ticket.newDraft")}
            className="ev-nav-add-ticket-btn"
            onClick={onCreateDraft}
          >
            <AddIcon width={15} height={15} />
          </IconButton>
        </EvTooltip>
      </div>

      {sortedTickets.length === 0 ? (
        <div className="ev-nav-tickets">
          <div className="ev-nav-empty-line">{t("nav.noTickets")}</div>
        </div>
      ) : (
        <ul className="ev-nav-tickets" aria-label={t("nav.tickets")}>
          {sortedTickets.map((tv) => {
            const ticketId: TicketId = tv.ticket.id;
            const active = section.kind === "ticket" && section.ticketId === ticketId;
            const ended = tv.displayStatus === "done" || tv.displayStatus === "cancelled";

            return (
              <li key={ticketId}>
                <EvTooltip
                  side="right"
                  content={
                    <span className="ev-tooltip-stack">
                      <span className="ev-tooltip-title">{tv.ticket.title}</span>
                      <span className="ev-tooltip-sub ev-mono">
                        {ticketDisplayStatusLabel(tv.displayStatus)} · {ticketId}
                      </span>
                    </span>
                  }
                >
                  <button
                    type="button"
                    className="ev-nav-ticket-row"
                    data-active={active || undefined}
                    data-ended={ended || undefined}
                    data-status={tv.displayStatus}
                    onClick={() => onSelectSection({ kind: "ticket", ticketId })}
                  >
                    <TicketStatusGlyph view={tv} />
                    <span className="ev-nav-ticket-title ev-truncate">{tv.ticket.title}</span>
                    {tv.pendingInboxCount > 0 && (
                      <span className="ev-nav-count-badge" data-tone="warning">
                        {tv.pendingInboxCount}
                      </span>
                    )}
                  </button>
                </EvTooltip>
              </li>
            );
          })}
        </ul>
      )}

      <div className="ev-nav-footer">
        <button type="button" className="ev-nav-footer-btn" onClick={onOpenSettings}>
          <SettingsIcon width={15} height={15} className="ev-nav-row-icon" />
          <span>{t("sidebar.settings")}</span>
        </button>

        <div className="ev-nav-footer-actions">
          <EvTooltip content={t("sidebar.theme", { theme: themeName })} side="top">
            <IconButton
              aria-label={t("sidebar.theme", { theme: themeName })}
              onClick={onCycleTheme}
            >
              <ThemeIcon preference={themePreference} />
            </IconButton>
          </EvTooltip>

          <Menu.Root>
            <Menu.Trigger
              render={
                <IconButton aria-label={t("nav.systemMenu")}>
                  <MoreHorizIcon width={16} height={16} />
                </IconButton>
              }
            />
            <Menu.Portal>
              <Menu.Positioner
                side="top"
                align="end"
                sideOffset={6}
                className="ev-dropdown-positioner"
              >
                <Menu.Popup className="ev-dropdown-popup">
                  <Menu.Item className="ev-dropdown-item" onClick={onOpenShortcuts}>
                    <KeyboardIcon width={15} height={15} />
                    <span>{t("sidebar.shortcuts")}</span>
                  </Menu.Item>
                  <Menu.Separator />
                  <Menu.Item className="ev-dropdown-item" onClick={onLogout}>
                    <LogoutIcon width={15} height={15} />
                    <span>{t("sidebar.logout")}</span>
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </div>
    </div>
  );
}
