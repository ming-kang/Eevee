import { useEffect, useId, useSyncExternalStore } from "react";
import { useI18n } from "./i18n.tsx";
import { ConfirmDialog } from "./ui.tsx";
import { createUnsavedForms } from "./unsaved-forms-core.ts";

const forms = createUnsavedForms();

export const leaveForms = forms.leave;

export const useFormsDirty = () => useSyncExternalStore(forms.subscribe, forms.dirty);

export function useUnsavedForm(unsaved: boolean) {
  const id = useId();
  useEffect(() => {
    forms.mark(id, unsaved);
    return () => forms.mark(id, false);
  }, [id, unsaved]);
}

export function UnsavedFormsGuard() {
  const { t } = useI18n();
  const dirty = useFormsDirty();
  const pending = useSyncExternalStore(forms.subscribe, forms.pending);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  if (!pending) return null;
  return (
    <ConfirmDialog
      title={t("Discard unsaved changes?")}
      message={t("What you changed here hasn’t been saved. This can’t be undone.")}
      confirm={t("Discard changes")}
      onClose={() => forms.settle(false)}
      onConfirm={() => forms.settle(true)}
    />
  );
}
