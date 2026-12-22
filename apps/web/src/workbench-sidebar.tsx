import type { ProjectId, ProjectSummary } from "@eevee/protocol";
import { PanelLeftClose, Plus, Search, Settings as SettingsIcon } from "lucide-react";
import { ThemeToggle } from "./appearance.tsx";
import type { Problem } from "./error-messages.ts";
import { shortcutHint } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { ProjectActivity } from "./project-activity.ts";
import { ProjectList } from "./project-list.tsx";
import type { ReadinessAttention } from "./readiness-core.ts";
import { ErrorLine } from "./ui.tsx";

export function WorkbenchSidebar({
  project,
  projects,
  activity,
  select,
  create,
  hidden,
  collapse,
  error,
  editProject,
  attention,
  openSettings,
  openPalette,
}: {
  project: ProjectSummary;
  projects: readonly ProjectSummary[];
  activity: ProjectActivity;
  select: (id: ProjectId) => void;
  create: () => void;
  hidden: boolean;
  collapse?: () => void;
  error?: string | Problem;
  editProject: () => void;
  attention?: ReadinessAttention;
  openSettings: () => void;
  openPalette: () => void;
}) {
  const { t } = useI18n();
  return (
    <aside
      id="workbench-sidebar"
      className="sidebar pane"
      aria-label={t("Project navigation")}
      aria-hidden={hidden || undefined}
      inert={hidden}
    >
      <header className="bar sidebar-header">
        <h2>{t("Projects")}</h2>
        <button
          type="button"
          className="icon"
          aria-label={t("New project")}
          title={t("New project")}
          onClick={create}
        >
          <Plus />
        </button>
        {collapse && (
          <button
            type="button"
            className="icon"
            data-pane-control="left-close"
            aria-label={t("Collapse sidebar")}
            title={shortcutHint(t("Collapse sidebar"), "Mod+B")}
            aria-controls="workbench-sidebar"
            onClick={collapse}
          >
            <PanelLeftClose />
          </button>
        )}
      </header>
      <ProjectList
        projects={projects}
        activeId={project.id}
        activity={activity}
        select={select}
        edit={editProject}
      />
      <ErrorLine message={error} />
      <div className="sidebar-footer">
        <SettingsButton attention={attention} open={openSettings} />
        <button
          type="button"
          className="icon"
          aria-label={t("Open command palette")}
          title={shortcutHint(t("Open command palette"), "Mod+K")}
          onClick={openPalette}
        >
          <Search />
        </button>
        <ThemeToggle />
      </div>
    </aside>
  );
}

export function SettingsButton({
  attention,
  open,
  className = "row",
}: {
  attention?: ReadinessAttention;
  open: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  const summary =
    attention &&
    (attention.extra
      ? t("{summary} (+{count} more)", { summary: t(attention.summary), count: attention.extra })
      : t(attention.summary));
  return (
    <button
      className={className}
      type="button"
      title={summary ?? shortcutHint(t("Open settings"), "Mod+,")}
      aria-description={summary}
      onClick={open}
    >
      <SettingsIcon /> {t("Settings")}
      {attention && <span className="attention-dot" aria-hidden="true" />}
    </button>
  );
}
