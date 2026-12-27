import { PanelLeftClose, Search, Settings as SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";
import { ThemeToggle } from "./appearance.tsx";
import type { Problem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { ReadinessAttention } from "./readiness-core.ts";
import { shortcutHint } from "./shortcuts.ts";
import { ErrorLine } from "./ui.tsx";

export function WorkbenchSidebar({
  header,
  children,
  hidden,
  collapse,
  error,
  attention,
  openSettings,
  openPalette,
}: {
  header: ReactNode;
  children: ReactNode;
  hidden: boolean;
  collapse?: () => void;
  error?: string | Problem;
  attention?: ReadinessAttention;
  openSettings: () => void;
  openPalette?: () => void;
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
        {header}
        {collapse && (
          <button
            type="button"
            className="icon"
            data-pane-control="left-close"
            aria-label={t("Collapse sidebar")}
            title={shortcutHint(t("Collapse sidebar"), "sidebar")}
            aria-controls="workbench-sidebar"
            onClick={collapse}
          >
            <PanelLeftClose />
          </button>
        )}
      </header>
      {children}
      <ErrorLine message={error} />
      <div className="sidebar-footer">
        <SettingsButton attention={attention} open={openSettings} />
        {openPalette && (
          <button
            type="button"
            className="icon"
            aria-label={t("Open command palette")}
            title={shortcutHint(t("Open command palette"), "palette")}
            onClick={openPalette}
          >
            <Search />
          </button>
        )}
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
      title={summary ?? shortcutHint(t("Open settings"), "settings")}
      aria-description={summary}
      onClick={open}
    >
      <SettingsIcon /> {t("Settings")}
      {attention && <span className="attention-dot" aria-hidden="true" />}
    </button>
  );
}
