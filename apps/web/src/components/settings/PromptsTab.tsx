import { Button, Field, Heading, TextArea } from "@earendil-works/elanor-react";
import { useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import {
  setCachedEngineSettings,
  useEngineSettingsAndModels,
} from "../../lib/useEngineSettings.ts";

export function PromptsTab() {
  const { t } = useI18n();
  const { settings, loading, error, refresh } = useEngineSettingsAndModels(true);
  const [instructions, setInstructions] = useState("");
  const [instructionsDirty, setInstructionsDirty] = useState(false);
  const [savingInstructions, setSavingInstructions] = useState(false);

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  useEffect(() => {
    if (!settings) return;
    if (!instructionsDirty) {
      setInstructions(settings.routerInstructions ?? "");
    }
  }, [settings, instructionsDirty]);

  const saveInstructions = async () => {
    setSavingInstructions(true);
    try {
      const next = instructions.trim();
      const updated = await api.patchSettings({
        routerInstructions: next.length > 0 ? instructions : null,
      });
      setCachedEngineSettings(updated);
      setInstructionsDirty(false);
      showToast(t("common.saved"));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "danger");
    } finally {
      setSavingInstructions(false);
    }
  };

  if (loading && !settings) {
    return <div className="ev-empty-note">{t("common.loading")}</div>;
  }

  return (
    <div className="ev-settings-stack ev-settings-narrow">
      {error && <div className="ev-error-banner">{error}</div>}

      <section className="ev-card">
        <div className="ev-card-head">
          <Heading level={3}>{t("prompts.instructions.title")}</Heading>
          <Button
            type="button"
            hierarchy="primary"
            density="compact"
            disabled={!instructionsDirty}
            pending={savingInstructions}
            onClick={() => void saveInstructions()}
          >
            {t("common.save")}
          </Button>
        </div>
        <Field.Root>
          <TextArea
            rows={8}
            value={instructions}
            onValueChange={(value) => {
              setInstructions(value);
              setInstructionsDirty(true);
            }}
            placeholder={t("prompts.instructions.placeholder")}
          />
        </Field.Root>
      </section>
    </div>
  );
}
