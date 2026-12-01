import {
  AddIcon,
  ContrastIcon,
  DarkModeIcon,
  KeyboardIcon,
  LightModeIcon,
  LogoutIcon,
  SettingsIcon,
} from "@earendil-works/elanor-icons-react";
import type { ProjectActivitySummary, ProjectId, ProjectSummary } from "@eevee/protocol";
import { projectInitials } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import type { ThemePreference } from "../../lib/theme.ts";
import { BrandLogo } from "../BrandLogo.tsx";
import { EvTooltip } from "../EvTooltip.tsx";

function ThemeIcon({ preference }: { readonly preference: ThemePreference }) {
  if (preference === "dark") return <DarkModeIcon width={18} height={18} />;
  if (preference === "light") return <LightModeIcon width={18} height={18} />;
  return <ContrastIcon width={18} height={18} />;
}

export function ProjectRail({
  projects,
  summaries,
  activeProjectId,
  themePreference,
  onSelectProject,
  onNewProject,
  onCycleTheme,
  onOpenShortcuts,
  onOpenSettings,
  onLogout,
  onBrandClick,
}: {
  readonly projects: readonly ProjectSummary[];
  readonly summaries: Readonly<Record<string, ProjectActivitySummary>>;
  readonly activeProjectId: ProjectId | undefined;
  readonly themePreference: ThemePreference;
  readonly onSelectProject: (projectId: ProjectId) => void;
  readonly onNewProject: () => void;
  readonly onCycleTheme: () => void;
  readonly onOpenShortcuts: () => void;
  readonly onOpenSettings: () => void;
  readonly onLogout: () => void;
  readonly onBrandClick: () => void;
}) {
  const { t } = useI18n();
  const themeName = t(`sidebar.theme.${themePreference}` as const);

  return (
    <nav className="ev-project-rail" aria-label={t("rail.projectsAria")}>
      <div className="ev-rail-top">
        <EvTooltip content={t("palette.title")} side="right">
          <button
            type="button"
            className="ev-rail-brand-btn"
            aria-label="Eevee"
            onClick={onBrandClick}
          >
            <BrandLogo size={24} />
          </button>
        </EvTooltip>
      </div>

      <div className="ev-rail-projects">
        {projects.map((project) => {
          const summary = summaries[project.id];
          const active = project.id === activeProjectId;
          const pending = summary?.pendingInboxCount ?? 0;
          const running =
            (summary?.runningTicketCount ?? 0) > 0 || summary?.routerActivity === "running";
          const failed = (summary?.failedCount ?? 0) > 0 || summary?.routerActivity === "failed";

          const statusParts: string[] = [];
          if (pending > 0) statusParts.push(t("rail.projectPending", { count: pending }));
          if (running) {
            statusParts.push(
              t("rail.projectRunning", { count: Math.max(1, summary?.runningTicketCount ?? 0) }),
            );
          }
          if (failed) statusParts.push(t("rail.projectFailed"));

          const tooltipText =
            statusParts.length > 0
              ? `${project.title} · ${statusParts.join(" · ")}`
              : project.title;

          return (
            <EvTooltip key={project.id} content={tooltipText} side="right">
              <button
                type="button"
                className="ev-rail-project-pill"
                data-active={active || undefined}
                aria-label={project.title}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelectProject(project.id)}
              >
                <span className="ev-rail-project-initials">{projectInitials(project.title)}</span>
                {pending > 0 ? (
                  <span className="ev-rail-badge" data-tone="warning" aria-hidden="true">
                    {pending > 9 ? "9+" : pending}
                  </span>
                ) : failed ? (
                  <span className="ev-rail-badge" data-tone="danger" aria-hidden="true">
                    !
                  </span>
                ) : null}
                {running && (
                  <span className="ev-rail-running-dot" aria-hidden="true">
                    <span className="ev-dot" data-stage="working" />
                  </span>
                )}
              </button>
            </EvTooltip>
          );
        })}

        <EvTooltip content={t("sidebar.newProject")} side="right">
          <button
            type="button"
            className="ev-rail-action-btn ev-rail-add-btn"
            aria-label={t("sidebar.newProject")}
            onClick={onNewProject}
          >
            <AddIcon width={18} height={18} />
          </button>
        </EvTooltip>
      </div>

      <div className="ev-rail-bottom">
        <EvTooltip content={t("sidebar.theme", { theme: themeName })} side="right">
          <button
            type="button"
            className="ev-rail-action-btn"
            aria-label={t("sidebar.theme", { theme: themeName })}
            onClick={onCycleTheme}
          >
            <ThemeIcon preference={themePreference} />
          </button>
        </EvTooltip>

        <EvTooltip content={t("sidebar.shortcuts")} side="right">
          <button
            type="button"
            className="ev-rail-action-btn"
            aria-label={t("sidebar.shortcuts")}
            onClick={onOpenShortcuts}
          >
            <KeyboardIcon width={18} height={18} />
          </button>
        </EvTooltip>

        <EvTooltip content={t("sidebar.settings")} side="right">
          <button
            type="button"
            className="ev-rail-action-btn"
            aria-label={t("sidebar.settings")}
            onClick={onOpenSettings}
          >
            <SettingsIcon width={18} height={18} />
          </button>
        </EvTooltip>

        <EvTooltip content={t("sidebar.logout")} side="right">
          <button
            type="button"
            className="ev-rail-action-btn"
            aria-label={t("sidebar.logout")}
            onClick={onLogout}
          >
            <LogoutIcon width={18} height={18} />
          </button>
        </EvTooltip>
      </div>
    </nav>
  );
}
