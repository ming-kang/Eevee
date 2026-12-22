import type { ModelChoice } from "@eevee/protocol";
import { useState } from "react";
import { api, useModelCatalog } from "./api.ts";
import { toActionProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { ModelCascader } from "./model-picker.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { showError, showToast } from "./toast.tsx";

export function RouterModel({ model, manage }: { model: ModelChoice; manage: () => void }) {
  const { t } = useI18n();
  const { data } = useModelCatalog("available");
  const [change, setChange] = useState<{ from: ModelChoice; to: ModelChoice }>();
  const [saving, setSaving] = useState(false);

  async function choose(to: ModelChoice | null) {
    if (!to) return;
    setChange({ from: model, to });
    setSaving(true);
    try {
      await api.patchSettings({ models: { router: to } });
      refreshReadiness();
      showToast("Router model changed in every project");
    } catch (error) {
      setChange(undefined);
      showError("Action failed: {message}", toActionProblem(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="router-model">
      <ModelCascader
        label={t("Router model")}
        note="Applies to the Router in every project"
        models={data?.models ?? []}
        value={change?.from === model ? change.to : model}
        disabled={saving}
        manage={manage}
        onChange={(to) => void choose(to)}
      />
    </div>
  );
}
