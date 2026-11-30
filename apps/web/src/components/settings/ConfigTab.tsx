import { UndoIcon } from "@earendil-works/elanor-icons-react";
import { Button, Field, Input, PageHeader, Section } from "@earendil-works/elanor-react";
import { useI18n } from "../../lib/i18n.ts";
import { isMacPlatform } from "../../lib/shortcuts.ts";
import { ModelChoiceMenu } from "../ModelChoiceMenu.tsx";
import {
  buildRunPolicySettingsPatch,
  INITIAL_RUN_POLICY_FORM,
  runPolicyFormFromSettings,
  useSettingsSliceForm,
  validateRunPolicyForm,
} from "./config-form.ts";
import { ToolsSettingsEditor } from "./ToolsSettingsEditor.tsx";

export function ConfigTab() {
  const { t } = useI18n();
  const {
    availableModels,
    refreshSharedModels,
    form,
    patchForm,
    fieldErrors,
    invalid,
    dirty,
    saving,
    error,
    saveSettings,
    discardChanges,
  } = useSettingsSliceForm({
    shortcutId: "config-tab-save",
    initial: INITIAL_RUN_POLICY_FORM,
    fromSettings: runPolicyFormFromSettings,
    validate: validateRunPolicyForm,
    buildPatch: buildRunPolicySettingsPatch,
  });

  return (
    <div className="ev-settings-stack ev-settings-narrow">
      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("config.modelsTitle")}
            </PageHeader.Title>
            <PageHeader.Actions>
              {dirty && (
                <Button
                  hierarchy="tertiary"
                  density="compact"
                  iconStart={<UndoIcon width={14} height={14} />}
                  disabled={saving}
                  onClick={discardChanges}
                >
                  {t("config.discard")}
                </Button>
              )}
              <Button
                hierarchy="primary"
                density="compact"
                disabled={!dirty || invalid}
                pending={saving}
                onClick={() => void saveSettings()}
              >
                {t("common.save")}
              </Button>
            </PageHeader.Actions>
          </PageHeader.Row>
        </PageHeader.Root>

        {error && <div className="ev-error-banner">{error}</div>}

        <div className="ev-settings-card">
          <div className="ev-settings-grid-2">
            <Field.Root>
              <Field.Label>{t("config.routerModel")}</Field.Label>
              <ModelChoiceMenu
                value={form.routerModel}
                models={availableModels}
                placeholder={t("modelMenu.choose")}
                variant="field"
                ariaLabel={t("config.routerModel")}
                onOpen={() => void refreshSharedModels(false)}
                onChange={(routerModel) => patchForm({ routerModel })}
              />
            </Field.Root>
            <Field.Root>
              <Field.Label>{t("config.workerModel")}</Field.Label>
              <ModelChoiceMenu
                value={form.workerModel}
                models={availableModels}
                placeholder={t("modelMenu.followRouter")}
                clearLabel={t("modelMenu.followRouter")}
                variant="field"
                align="end"
                ariaLabel={t("config.workerModel")}
                onOpen={() => void refreshSharedModels(false)}
                onChange={(workerModel) => patchForm({ workerModel })}
              />
            </Field.Root>
          </div>
        </div>
      </Section.Root>

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("config.runPolicyTitle")}
            </PageHeader.Title>
          </PageHeader.Row>
        </PageHeader.Root>

        <div className="ev-settings-card">
          <div className="ev-settings-grid-2">
            <Field.Root>
              <Field.Label>{t("config.maxActiveWorkers")}</Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="numeric"
                  aria-invalid={fieldErrors.maxActiveWorkers ? true : undefined}
                  value={form.maxActiveWorkers}
                  onValueChange={(maxActiveWorkers) => patchForm({ maxActiveWorkers })}
                />
                <span className="ev-unit-suffix" aria-hidden="true">
                  {t("config.unit.workers")}
                </span>
              </div>
              {fieldErrors.maxActiveWorkers && (
                <p className="ev-inline-error">{fieldErrors.maxActiveWorkers}</p>
              )}
            </Field.Root>

            <Field.Root>
              <Field.Label>{t("config.backgroundAfter")}</Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={fieldErrors.backgroundAfterSec ? true : undefined}
                  value={form.backgroundAfterSec}
                  onValueChange={(backgroundAfterSec) => patchForm({ backgroundAfterSec })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  s
                </span>
              </div>
              {fieldErrors.backgroundAfterSec && (
                <p className="ev-inline-error">{fieldErrors.backgroundAfterSec}</p>
              )}
            </Field.Root>

            <Field.Root>
              <Field.Label>{t("config.idleHibernate")}</Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={fieldErrors.idleHibernateMin ? true : undefined}
                  value={form.idleHibernateMin}
                  onValueChange={(idleHibernateMin) => patchForm({ idleHibernateMin })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  min
                </span>
              </div>
              {fieldErrors.idleHibernateMin && (
                <p className="ev-inline-error">{fieldErrors.idleHibernateMin}</p>
              )}
            </Field.Root>
          </div>
        </div>
      </Section.Root>

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("config.toolsTitle")}
            </PageHeader.Title>
          </PageHeader.Row>
        </PageHeader.Root>
        <Section.Content>
          <div className="ev-settings-card">
            <ToolsSettingsEditor
              variant="global"
              value={form.tools}
              onChange={(tools) => patchForm({ tools })}
              inlineBudget={form.inlineBudget}
              onInlineBudgetChange={(inlineBudget) => patchForm({ inlineBudget })}
              inlineBudgetError={fieldErrors.inlineBudget}
            />
          </div>
        </Section.Content>
      </Section.Root>

      {dirty && (
        <div className="ev-sticky-save-bar" role="status" aria-live="polite">
          <div className="ev-sticky-save-status">
            <span className="ev-sticky-save-dot" aria-hidden="true" />
            <span>{t("config.unsavedChanges")}</span>
          </div>
          <div className="ev-inline-actions">
            <Button
              hierarchy="tertiary"
              density="compact"
              disabled={saving}
              onClick={discardChanges}
            >
              {t("config.discard")}
            </Button>
            <Button
              hierarchy="primary"
              density="compact"
              disabled={invalid}
              pending={saving}
              onClick={() => void saveSettings()}
            >
              {t("config.saveWithShortcut", { shortcut: isMacPlatform() ? "⌘S" : "Ctrl+S" })}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
