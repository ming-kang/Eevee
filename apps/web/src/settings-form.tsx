import { type ReactNode, useState } from "react";
import { useAction } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { refreshReadiness } from "./readiness.tsx";
import { showToast } from "./toast.tsx";
import { ErrorLine } from "./ui.tsx";

export function SettingsForm({
  save,
  children,
  disabled,
  label = "Save",
  values,
}: {
  save: () => Promise<void>;
  children: ReactNode;
  disabled?: boolean;
  label?: LocaleKey;
  values?: unknown;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [saved, setSaved] = useState<{ values: unknown }>();
  return (
    <form
      className="stack settings-form"
      noValidate
      onChange={() => setSaved(undefined)}
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(async () => {
          await save();
          setSaved({ values });
          refreshReadiness();
          showToast("Settings saved");
        });
      }}
    >
      <fieldset className="stack" disabled={action.busy}>
        {children}
      </fieldset>
      <ErrorLine message={action.error} />
      <div className="flex items-center justify-end gap-2">
        {saved && saved.values === values && (
          <span className="status" role="status">
            {t("Saved")}
          </span>
        )}
        <button className="primary" type="submit" disabled={action.busy || disabled}>
          {t(label)}
        </button>
      </div>
    </form>
  );
}
