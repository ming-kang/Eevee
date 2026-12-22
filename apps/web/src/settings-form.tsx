import { type ReactNode, useState } from "react";
import type { FormAction } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { refreshReadiness } from "./readiness.tsx";
import { showToast } from "./toast.tsx";
import { ErrorLine } from "./ui.tsx";

export function SettingsForm({
  form,
  save,
  children,
  disabled,
  label = "Save",
  values,
}: {
  form: FormAction;
  save: () => Promise<void>;
  children: ReactNode;
  disabled?: boolean;
  label?: LocaleKey;
  values?: unknown;
}) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<{ values: unknown }>();
  return (
    <form
      {...form.props}
      className="stack settings-form"
      onChange={(event) => {
        setSaved(undefined);
        form.props.onChange(event);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void form.run(async () => {
          await save();
          setSaved({ values });
          refreshReadiness();
          showToast("Settings saved");
        });
      }}
    >
      <fieldset className="stack" disabled={form.busy}>
        {children}
      </fieldset>
      <ErrorLine message={form.error} />
      <div className="flex items-center justify-end gap-2">
        {saved && saved.values === values && (
          <span className="status" role="status">
            {t("Saved")}
          </span>
        )}
        <button className="primary" type="submit" disabled={form.busy || disabled}>
          {t(label)}
        </button>
      </div>
    </form>
  );
}
