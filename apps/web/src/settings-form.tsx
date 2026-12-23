import { deepEqualJson } from "@eevee/protocol";
import { type ReactNode, useState } from "react";
import type { FormAction } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { refreshReadiness } from "./readiness.tsx";
import { showToast } from "./toast.ts";
import { ErrorLine } from "./ui.tsx";
import { useUnsavedForm } from "./unsaved-forms.tsx";

export function SettingsForm<Values>({
  form,
  save,
  children,
  disabled,
  label = "Save",
  reset,
  values,
}: {
  form: FormAction;
  save: () => Promise<void>;
  children: ReactNode;
  disabled?: boolean;
  label?: LocaleKey;
  reset?: (saved: Values) => void;
  values: Values;
}) {
  const { t } = useI18n();
  const [baseline, setBaseline] = useState(values);
  const dirty = !deepEqualJson(values, baseline);
  useUnsavedForm(dirty);
  return (
    <form
      {...form.props}
      className="stack settings-form"
      onSubmit={(event) => {
        event.preventDefault();
        void form.run(async () => {
          await save();
          setBaseline(values);
          refreshReadiness();
          showToast("Settings saved");
        });
      }}
    >
      <fieldset className="stack" disabled={form.busy}>
        {children}
      </fieldset>
      <ErrorLine message={form.error} />
      <div className="flex gap-2 self-end">
        {reset && dirty && (
          <button
            className="button"
            type="button"
            disabled={form.busy}
            onClick={() => {
              reset(baseline);
              form.reset();
            }}
          >
            {t("Reset")}
          </button>
        )}
        <button className="primary" type="submit" disabled={form.busy || disabled || !dirty}>
          {t(label)}
        </button>
      </div>
    </form>
  );
}
