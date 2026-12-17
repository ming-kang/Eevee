import {
  CalendarDays,
  Command as CommandIcon,
  MessageSquare,
  PanelLeftClose,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ThemeToggle } from "./appearance.tsx";
import { shortcutLabel } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { ReadinessAttention } from "./readiness-core.ts";
import { localTodayDate } from "./today-tree.ts";
import { ErrorLine } from "./ui.tsx";

export function WorkbenchSidebar({
  projectMenu,
  hidden,
  collapse,
  routerCurrent,
  showRouter,
  openToday,
  openTodos,
  removed,
  error,
  editProject,
  attention,
  openSettings,
  openPalette,
}: {
  projectMenu: ReactNode;
  hidden: boolean;
  collapse?: () => void;
  routerCurrent: boolean;
  showRouter: () => void;
  openToday: () => void;
  openTodos: number;
  removed: boolean;
  error?: string;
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
        {projectMenu}
        {collapse && (
          <button
            type="button"
            className="icon"
            data-pane-control="left-close"
            aria-label={t("Collapse sidebar")}
            title={t("Collapse sidebar")}
            aria-controls="workbench-sidebar"
            onClick={collapse}
          >
            <PanelLeftClose />
          </button>
        )}
      </header>
      <div className="sidebar-content scroll">
        <nav className="side-nav" aria-label={t("Conversation")}>
          <button className="row" type="button" aria-current={routerCurrent} onClick={showRouter}>
            <MessageSquare /> {t("Router")}
          </button>
          <button
            className="row"
            type="button"
            aria-haspopup="dialog"
            aria-keyshortcuts="Alt+3"
            title={`${t("Open Today")} · ${shortcutLabel("Alt+3")}`}
            disabled={removed}
            onClick={openToday}
          >
            <CalendarDays /> {t("Today")}
            {openTodos > 0 && <span className="badge">{openTodos}</span>}
          </button>
        </nav>
        <ErrorLine message={error} />
      </div>
      <div className="sidebar-footer">
        <button className="row" type="button" onClick={editProject}>
          <SlidersHorizontal /> {t("Project settings")}
        </button>
        <div className="flex items-center gap-1">
          <SettingsButton attention={attention} open={openSettings} />
          <button
            type="button"
            className="icon"
            aria-label={t("Open command palette")}
            title={t("Open command palette")}
            onClick={openPalette}
          >
            <CommandIcon />
          </button>
          <ThemeToggle />
        </div>
      </div>
    </aside>
  );
}

export function useTodayDate() {
  const [date, setDate] = useState(localTodayDate);
  useEffect(() => {
    const update = () => setDate(localTodayDate());
    const next = new Date(`${date}T00:00`);
    next.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(update, next.getTime() - Date.now());
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [date]);
  return date;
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
      title={summary}
      aria-description={summary}
      onClick={open}
    >
      <SettingsIcon /> {t("Settings")}
      {attention && <span className="attention-dot" aria-hidden="true" />}
    </button>
  );
}
