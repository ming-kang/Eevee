import {
  CloseIcon,
  RefreshIcon,
  SettingsIcon,
  WarningIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, IconButton } from "@earendil-works/elanor-react";
import type { ReadinessArea, ReadinessReport } from "@eevee/protocol";
import { useI18n } from "../../lib/i18n.ts";
import type { SettingsSection } from "../../lib/router.ts";

function settingsSectionForArea(area: ReadinessArea | undefined): SettingsSection {
  switch (area) {
    case "auth":
      return "providers";
    case "router_model":
    case "worker_model":
      return "config";
    default:
      return "system";
  }
}

export function ReadinessBanner({
  report,
  loading,
  onOpenSettings,
  onRefresh,
  onDismiss,
}: {
  readonly report: ReadinessReport;
  readonly loading: boolean;
  readonly onOpenSettings: (section: SettingsSection) => void;
  readonly onRefresh: () => void;
  readonly onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (report.ready || report.issues.length === 0) return null;

  const first = report.issues[0];
  const extraCount = report.issues.length - 1;
  const targetSection = settingsSectionForArea(first?.area);

  return (
    <div className="ev-readiness-banner" role="status">
      <WarningIcon width={16} height={16} className="ev-readiness-icon" />
      <div className="ev-readiness-copy">
        <strong className="ev-readiness-title">{t("readiness.bannerTitle")}</strong>
        <span className="ev-readiness-msg">
          {first?.message}
          {extraCount > 0 ? ` ${t("readiness.moreIssues", { count: extraCount })}` : ""}
        </span>
      </div>
      <div className="ev-readiness-actions">
        <Button
          hierarchy="secondary"
          density="compact"
          iconStart={<SettingsIcon width={14} height={14} />}
          onClick={() => onOpenSettings(targetSection)}
        >
          {t("readiness.openSettings")}
        </Button>
        <IconButton aria-label={t("common.refresh")} disabled={loading} onClick={onRefresh}>
          <RefreshIcon width={15} height={15} />
        </IconButton>
        <IconButton aria-label={t("common.close")} onClick={onDismiss}>
          <CloseIcon width={15} height={15} />
        </IconButton>
      </div>
    </div>
  );
}
