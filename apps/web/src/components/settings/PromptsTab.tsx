import { Field, PageHeader, Section, TextArea } from "@earendil-works/elanor-react";
import { useI18n } from "../../lib/i18n.ts";
import { SyncStatusBadge } from "../SyncStatusBadge.tsx";
import {
  buildPromptsSettingsPatch,
  INITIAL_PROMPTS_FORM,
  isPromptsFormDirty,
  promptsFormFromSettings,
} from "./config-form.ts";
import { useSettingsSliceForm } from "./useSettingsSliceForm.ts";

export function PromptsTab() {
  const { t } = useI18n();
  const { settings, loading, form, patchForm, flushNow, syncStatus, error } = useSettingsSliceForm({
    shortcutId: "prompts-tab-save",
    initial: INITIAL_PROMPTS_FORM,
    fromSettings: promptsFormFromSettings,
    isDirty: isPromptsFormDirty,
    buildPatch: buildPromptsSettingsPatch,
    debounceMs: 600,
  });

  if (loading && !settings) {
    return <div className="ev-empty-note">{t("common.loading")}</div>;
  }

  return (
    <div className="ev-settings-stack ev-settings-narrow">
      {error && <div className="ev-error-banner">{error}</div>}

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("prompts.instructions.title")}
            </PageHeader.Title>
            <PageHeader.Actions>
              <SyncStatusBadge status={syncStatus} />
            </PageHeader.Actions>
          </PageHeader.Row>
        </PageHeader.Root>
        <div className="ev-settings-body">
          <Field.Root>
            <TextArea
              rows={8}
              value={form.routerInstructions}
              onValueChange={(routerInstructions) => patchForm({ routerInstructions })}
              onBlur={flushNow}
              placeholder={t("prompts.instructions.placeholder")}
            />
          </Field.Root>
        </div>
      </Section.Root>
    </div>
  );
}
