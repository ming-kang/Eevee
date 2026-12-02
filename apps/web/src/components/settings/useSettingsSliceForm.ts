import type { EngineSettings, EngineSettingsPatch } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import type { SerialSaver } from "../../lib/auto-save.ts";
import { type TranslateFn, useI18n } from "../../lib/i18n.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import {
  setCachedEngineSettings,
  useEngineSettingsAndModels,
} from "../../lib/useEngineSettings.ts";
import { useSerialSaver } from "../../lib/useSerialSaver.ts";
import { hasFormErrors, isFormDirty } from "./config-form.ts";

export type SettingsSliceCommitContext<
  TForm,
  TErrors extends Record<string, string | undefined>,
> = {
  readonly next: TForm;
  readonly saved: TForm;
  readonly immediate: boolean;
  readonly debounceMs: number;
  readonly isDirty: (current: TForm, saved: TForm) => boolean;
  readonly validate: (form: TForm) => TErrors;
  readonly saver: Pick<SerialSaver<TForm>, "enqueue" | "schedule" | "cancel">;
};

export function commitSettingsSliceCandidate<
  TForm,
  TErrors extends Record<string, string | undefined>,
>(ctx: SettingsSliceCommitContext<TForm, TErrors>): { readonly dirty: boolean } {
  const dirty = ctx.isDirty(ctx.next, ctx.saved);
  if (!dirty || hasFormErrors(ctx.validate(ctx.next))) {
    ctx.saver.cancel();
    return { dirty };
  }
  if (ctx.immediate) {
    ctx.saver.enqueue(ctx.next);
  } else {
    ctx.saver.schedule(ctx.next, ctx.debounceMs);
  }
  return { dirty };
}

export function flushSettingsSliceCandidate<
  TForm,
  TErrors extends Record<string, string | undefined>,
>(ctx: {
  readonly current: TForm;
  readonly saved: TForm;
  readonly isDirty: (current: TForm, saved: TForm) => boolean;
  readonly validate: (form: TForm) => TErrors;
  readonly saver: Pick<SerialSaver<TForm>, "enqueue" | "flush" | "cancel" | "hasPending">;
}): Promise<void> {
  if (!ctx.isDirty(ctx.current, ctx.saved) || hasFormErrors(ctx.validate(ctx.current))) {
    ctx.saver.cancel();
    return Promise.resolve();
  }
  if (ctx.saver.hasPending()) {
    return ctx.saver.flush();
  }
  ctx.saver.enqueue(ctx.current);
  return Promise.resolve();
}

const EMPTY_ERRORS: Record<string, string | undefined> = {};

function defaultValidate<TErrors extends Record<string, string | undefined>>(): TErrors {
  return EMPTY_ERRORS as TErrors;
}

export type UseSettingsSliceFormOptions<
  TForm extends Record<string, unknown>,
  TErrors extends Record<string, string | undefined> = Record<string, never>,
> = {
  readonly shortcutId: string;
  readonly initial: TForm;
  readonly fromSettings: (settings: EngineSettings) => TForm;
  readonly validate?: (form: TForm, translate: TranslateFn) => TErrors;
  readonly buildPatch: (form: TForm, translate: TranslateFn) => EngineSettingsPatch;
  readonly isDirty?: (current: TForm, saved: TForm) => boolean;
  readonly debounceMs?: number;
};

export function useSettingsSliceForm<
  TForm extends Record<string, unknown>,
  TErrors extends Record<string, string | undefined> = Record<string, never>,
>(options: UseSettingsSliceFormOptions<TForm, TErrors>) {
  const {
    shortcutId,
    initial,
    fromSettings,
    validate = defaultValidate,
    buildPatch,
    isDirty = isFormDirty,
    debounceMs = 500,
  } = options;
  const { t } = useI18n();
  const {
    settings,
    availableModels,
    loading,
    error: loadError,
    refresh: refreshSharedModels,
  } = useEngineSettingsAndModels(true);

  const [form, setForm] = useState<TForm>(() => (settings ? fromSettings(settings) : initial));
  const [saveError, setSaveError] = useState<string | undefined>(undefined);

  const initialForm = settings ? fromSettings(settings) : initial;
  const formRef = useRef<TForm>(initialForm);
  const savedFormRef = useRef<TForm>(initialForm);
  const dirtyRef = useRef(false);

  const fromSettingsRef = useRef(fromSettings);
  fromSettingsRef.current = fromSettings;
  const validateRef = useRef(validate);
  validateRef.current = validate;
  const buildPatchRef = useRef(buildPatch);
  buildPatchRef.current = buildPatch;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const translateRef = useRef(t);
  translateRef.current = t;

  const saver = useSerialSaver<TForm, EngineSettings>({
    onUnmount: "flush",
    save: (nextForm) => api.patchSettings(buildPatchRef.current(nextForm, translateRef.current)),
    onSuccess: (updated, _patch, meta) => {
      setCachedEngineSettings(updated);
      const nextSaved = fromSettingsRef.current(updated);
      savedFormRef.current = nextSaved;
      if (!meta.mounted) return;
      setSaveError(undefined);
      if (!meta.hasPending) {
        dirtyRef.current = false;
      }
    },
    onError: (err, _patch, meta) => {
      if (!meta.mounted) return;
      setSaveError(err instanceof Error ? err.message : String(err));
    },
  });

  useEffect(() => {
    if (!settings || dirtyRef.current) return;
    const next = fromSettingsRef.current(settings);
    savedFormRef.current = next;
    formRef.current = next;
    setForm(next);
  }, [settings]);

  const fieldErrors = useMemo(() => validate(form, t), [form, validate, t]);

  const commitCandidate = useCallback(
    (next: TForm, immediate: boolean) => {
      formRef.current = next;
      setForm(next);
      const { dirty } = commitSettingsSliceCandidate({
        next,
        saved: savedFormRef.current,
        immediate,
        debounceMs,
        isDirty: isDirtyRef.current,
        validate: (candidate) => validateRef.current(candidate, translateRef.current),
        saver,
      });
      dirtyRef.current = dirty;
    },
    [debounceMs, saver],
  );

  const patchForm = useCallback(
    (patch: Partial<TForm>, opts?: { readonly immediate?: boolean }) => {
      commitCandidate({ ...formRef.current, ...patch }, opts?.immediate === true);
    },
    [commitCandidate],
  );

  const setFormImmediate = useCallback(
    (updater: (prev: TForm) => TForm) => {
      commitCandidate(updater(formRef.current), true);
    },
    [commitCandidate],
  );

  const flushNow = useCallback(() => {
    void flushSettingsSliceCandidate({
      current: formRef.current,
      saved: savedFormRef.current,
      isDirty: isDirtyRef.current,
      validate: (candidate) => validateRef.current(candidate, translateRef.current),
      saver,
    });
  }, [saver]);

  useShortcutLayer({
    id: shortcutId,
    active: true,
    priority: SHORTCUT_PRIORITY.OVERLAY,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        flushNow();
        return true;
      }
      return false;
    },
  });

  return {
    settings,
    availableModels,
    loading,
    refreshSharedModels,
    form,
    setFormImmediate,
    patchForm,
    flushNow,
    fieldErrors,
    syncStatus: saver.syncStatus,
    error: saveError ?? loadError,
  };
}
