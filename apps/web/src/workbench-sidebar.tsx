import {
  Command as CommandIcon,
  ListTree,
  MessageSquare,
  PanelLeftClose,
  Settings as SettingsIcon,
  SlidersHorizontal,
} from "lucide-react";
import type { ReactNode } from "react";
import { ThemeToggle } from "./appearance.tsx";
import { shortcutHint } from "./global-commands-core.ts";
import { useI18n } from "./i18n.tsx";
import type { ReadinessAttention } from "./readiness-core.ts";
import { ErrorLine } from "./ui.tsx";

export function WorkbenchSidebar({
  projectMenu,
  hidden,
  collapse,
  routerCurrent,
  showRouter,
  openTree,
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
  openTree?: () => void;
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
            title={shortcutHint(t("Collapse sidebar"), "Mod+B")}
            aria-controls="workbench-sidebar"
            onClick={collapse}
          >
            <PanelLeftClose />
          </button>
        )}
      </header>
      <div className="sidebar-content scroll">
        <nav className="side-nav" aria-label={t("Conversation")}>
          <button
            className="row"
            type="button"
            aria-current={routerCurrent}
            title={shortcutHint(t("Open Router"), "Alt+1")}
            onClick={showRouter}
          >
            <MessageSquare /> {t("Router")}
          </button>
          <button
            className="row"
            type="button"
            aria-haspopup="dialog"
            aria-keyshortcuts="Alt+3"
            title={shortcutHint(t("Open history tree"), "Alt+3")}
            disabled={!openTree}
            onClick={openTree}
          >
            <ListTree /> {t("Tree")}
          </button>
        </nav>
        <ErrorLine message={error} />
      </div>
      <div className="sidebar-footer">
        <button
          className="row"
          type="button"
          title={shortcutHint(t("Open project settings"), "Mod+Shift+,")}
          onClick={editProject}
        >
          <SlidersHorizontal /> {t("Project settings")}
        </button>
        <div className="flex items-center gap-1">
          <SettingsButton attention={attention} open={openSettings} />
          <button
            type="button"
            className="icon"
            aria-label={t("Open command palette")}
            title={shortcutHint(t("Open command palette"), "Mod+K")}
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
