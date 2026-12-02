import {
  AddIcon,
  ContrastIcon,
  DarkModeIcon,
  LightModeIcon,
  LogoutIcon,
  SettingsIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, Heading, IconButton } from "@earendil-works/elanor-react";
import { useI18n } from "../../lib/i18n.ts";
import type { ThemePreference } from "../../lib/theme.ts";
import { BrandLogo } from "../BrandLogo.tsx";
import { EvTooltip } from "../EvTooltip.tsx";

export function WelcomeEmptySurface({
  loading,
  themePreference,
  onCycleTheme,
  onOpenSettings,
  onLogout,
  onNewProject,
}: {
  readonly loading: boolean;
  readonly themePreference: ThemePreference;
  readonly onCycleTheme: () => void;
  readonly onOpenSettings: () => void;
  readonly onLogout: () => void;
  readonly onNewProject: () => void;
}) {
  const { t } = useI18n();
  const themeName = t(`sidebar.theme.${themePreference}` as const);
  const themeIcon =
    themePreference === "dark" ? (
      <DarkModeIcon width={16} height={16} />
    ) : themePreference === "light" ? (
      <LightModeIcon width={16} height={16} />
    ) : (
      <ContrastIcon width={16} height={16} />
    );

  return (
    <div className="ev-welcome-surface">
      <div className="ev-welcome-topbar">
        <EvTooltip content={t("sidebar.theme", { theme: themeName })} side="bottom">
          <IconButton aria-label={t("sidebar.theme", { theme: themeName })} onClick={onCycleTheme}>
            {themeIcon}
          </IconButton>
        </EvTooltip>
        <EvTooltip content={t("sidebar.settings")} side="bottom">
          <IconButton aria-label={t("sidebar.settings")} onClick={onOpenSettings}>
            <SettingsIcon width={16} height={16} />
          </IconButton>
        </EvTooltip>
        <EvTooltip content={t("sidebar.logout")} side="bottom">
          <IconButton aria-label={t("sidebar.logout")} onClick={onLogout}>
            <LogoutIcon width={16} height={16} />
          </IconButton>
        </EvTooltip>
      </div>
      <div className="ev-stage-empty ev-empty-welcome">
        <BrandLogo size={40} />
        {loading ? (
          <span className="ev-inline-muted">{t("common.loading")}</span>
        ) : (
          <>
            <Heading level={1} size={4} className="ev-stage-empty-title">
              Eevee
            </Heading>
            <Button
              hierarchy="primary"
              iconStart={<AddIcon width={16} height={16} />}
              onClick={onNewProject}
            >
              {t("sidebar.newProject")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
