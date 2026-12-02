import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  type EngineSettings,
  type EngineSettingsPatch,
  MAX_CONTEXT_RATIO,
  MIN_CONTEXT_RATIO,
  type ModelChoice,
  type ToolsSettings,
} from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api.ts";
import { createSerialSaver, type SerialSaver, type SyncStatus } from "../../lib/auto-save.ts";
import { t } from "../../lib/i18n.ts";
import { deepEqualJson } from "../../lib/object.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import { useAbortableAsync } from "../../lib/useAbortableAsync.ts";
import {
  setCachedEngineSettings,
  useEngineSettingsAndModels,
} from "../../lib/useEngineSettings.ts";
import {
  cleanToolsSettings,
  resolveToolsSettings,
  validateInlineBudgetInput,
} from "./tools-settings.ts";

export type RunPolicyFormState = {
  readonly maxActiveWorkers: string;
  readonly backgroundAfterSec: string;
  readonly idleHibernateMin: string;
  readonly routerModel: ModelChoice | undefined;
  readonly workerModel: ModelChoice | undefined;
  readonly tools: ToolsSettings | undefined;
  readonly inlineBudget: string;
};

export type RunPolicyFormErrors = {
  readonly maxActiveWorkers?: string;
  readonly backgroundAfterSec?: string;
  readonly idleHibernateMin?: string;
  readonly inlineBudget?: string;
};

export type MemoryBudgetFormState = {
  readonly dreamerModel: ModelChoice | undefined;
  readonly routerContextTokens: string;
  readonly routerMemoryViewPct: string;
  readonly workerContextTokens: string;
  readonly workerKeepRecentPct: string;
};

export type MemoryBudgetFormErrors = {
  readonly routerContextTokens?: string;
  readonly routerMemoryViewPct?: string;
  readonly workerContextTokens?: string;
  readonly workerKeepRecentPct?: string;
};

export const INITIAL_RUN_POLICY_FORM: RunPolicyFormState = {
  maxActiveWorkers: "3",
  backgroundAfterSec: "30",
  idleHibernateMin: "10",
  routerModel: undefined,
  workerModel: undefined,
  tools: undefined,
  inlineBudget: "",
};

export const INITIAL_MEMORY_BUDGET_FORM: MemoryBudgetFormState = {
  dreamerModel: undefined,
  routerContextTokens: String(DEFAULT_ROUTER_CONTEXT_TOKENS),
  routerMemoryViewPct: String(Math.round(DEFAULT_ROUTER_MEMORY_VIEW_RATIO * 100)),
  workerContextTokens: String(DEFAULT_WORKER_CONTEXT_TOKENS),
  workerKeepRecentPct: String(Math.round(DEFAULT_WORKER_KEEP_RECENT_RATIO * 100)),
};

function formatScaledValue(value: number, maxDecimals: number): string {
  if (value === 0) return "0";
  return Number(value.toFixed(maxDecimals)).toString();
}

export function ratioToPercentText(ratio: number): string {
  return formatScaledValue(ratio * 100, 2);
}

export function percentTextToRatio(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return undefined;
  const pct = Number(trimmed);
  if (!Number.isFinite(pct) || pct < MIN_CONTEXT_RATIO * 100 || pct > MAX_CONTEXT_RATIO * 100) {
    return undefined;
  }
  return Number((pct / 100).toFixed(4));
}

export function msToSecondsText(ms: number): string {
  return formatScaledValue(ms / 1_000, 3);
}

export function msToMinutesText(ms: number): string {
  const exact = ms / 60_000;
  if (ms % 600 === 0) return formatScaledValue(exact, 2);
  return formatScaledValue(exact, 6);
}

function parseNonNegativeInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function parsePositiveInt(raw: string): number | undefined {
  const parsed = parseNonNegativeInt(raw);
  return parsed !== undefined && parsed >= 1 ? parsed : undefined;
}

function parseNonNegativeDecimal(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function secondsTextToMs(raw: string): number | undefined {
  const seconds = parseNonNegativeDecimal(raw);
  if (seconds === undefined) return undefined;
  const ms = Math.round(seconds * 1_000);
  return Number.isSafeInteger(ms) ? ms : undefined;
}

export function minutesTextToMs(raw: string): number | undefined {
  const minutes = parseNonNegativeDecimal(raw);
  if (minutes === undefined) return undefined;
  const ms = Math.round(minutes * 60_000);
  return Number.isSafeInteger(ms) ? ms : undefined;
}

export function formatTokenShorthand(raw: string): string | undefined {
  const tokens = parsePositiveInt(raw);
  if (tokens === undefined || tokens < 1_000) return undefined;
  if (tokens >= 1_000_000) return `${formatScaledValue(tokens / 1_000_000, 2)}M`;
  return `${formatScaledValue(tokens / 1_000, 1)}k`;
}

export function runPolicyFormFromSettings(settings: EngineSettings): RunPolicyFormState {
  const normalizedTools = cleanToolsSettings(settings.tools, true);
  return {
    maxActiveWorkers: String(settings.maxActiveWorkers ?? 3),
    backgroundAfterSec: msToSecondsText(settings.backgroundAfterMs ?? 30_000),
    idleHibernateMin: msToMinutesText(settings.idleHibernateMs ?? 600_000),
    routerModel: settings.models?.router,
    workerModel: settings.models?.worker,
    tools: normalizedTools,
    inlineBudget: String(normalizedTools?.codemode?.inlineBudget ?? ""),
  };
}

export function validateRunPolicyForm(form: RunPolicyFormState): RunPolicyFormErrors {
  const errors: {
    maxActiveWorkers?: string;
    backgroundAfterSec?: string;
    idleHibernateMin?: string;
    inlineBudget?: string;
  } = {};
  if (parseNonNegativeInt(form.maxActiveWorkers) === undefined) {
    errors.maxActiveWorkers = t("config.error.nonNegativeInt");
  }
  if (secondsTextToMs(form.backgroundAfterSec) === undefined) {
    errors.backgroundAfterSec = t("config.error.nonNegativeNumber");
  }
  if (minutesTextToMs(form.idleHibernateMin) === undefined) {
    errors.idleHibernateMin = t("config.error.nonNegativeNumber");
  }
  const inlineBudgetError = validateInlineBudgetInput(form.inlineBudget);
  if (inlineBudgetError) {
    errors.inlineBudget = inlineBudgetError;
  }
  return errors;
}

export function buildRunPolicySettingsPatch(form: RunPolicyFormState): EngineSettingsPatch {
  const maxActiveWorkers = parseNonNegativeInt(form.maxActiveWorkers);
  if (maxActiveWorkers === undefined) {
    throw new Error(`${t("config.maxActiveWorkers")}: ${t("config.error.nonNegativeInt")}`);
  }
  const backgroundAfterMs = secondsTextToMs(form.backgroundAfterSec);
  if (backgroundAfterMs === undefined) {
    throw new Error(`${t("config.backgroundAfter")}: ${t("config.error.nonNegativeNumber")}`);
  }
  const idleHibernateMs = minutesTextToMs(form.idleHibernateMin);
  if (idleHibernateMs === undefined) {
    throw new Error(`${t("config.idleHibernate")}: ${t("config.error.nonNegativeNumber")}`);
  }
  const nextTools = resolveToolsSettings(form.tools, form.inlineBudget, "global");
  return {
    maxActiveWorkers,
    backgroundAfterMs,
    idleHibernateMs,
    models: {
      router: form.routerModel ?? null,
      worker: form.workerModel ?? null,
    },
    tools: nextTools ?? null,
    merge: false,
  };
}

export function memoryBudgetFormFromSettings(settings: EngineSettings): MemoryBudgetFormState {
  return {
    dreamerModel: settings.models?.dreamer,
    routerContextTokens: String(settings.routerContextTokens ?? DEFAULT_ROUTER_CONTEXT_TOKENS),
    routerMemoryViewPct: ratioToPercentText(
      settings.routerMemoryViewRatio ?? DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
    ),
    workerContextTokens: String(settings.workerContextTokens ?? DEFAULT_WORKER_CONTEXT_TOKENS),
    workerKeepRecentPct: ratioToPercentText(
      settings.workerKeepRecentRatio ?? DEFAULT_WORKER_KEEP_RECENT_RATIO,
    ),
  };
}

export function validateMemoryBudgetForm(form: MemoryBudgetFormState): MemoryBudgetFormErrors {
  const errors: {
    routerContextTokens?: string;
    routerMemoryViewPct?: string;
    workerContextTokens?: string;
    workerKeepRecentPct?: string;
  } = {};
  if (parsePositiveInt(form.routerContextTokens) === undefined) {
    errors.routerContextTokens = t("config.error.positiveInt");
  }
  if (percentTextToRatio(form.routerMemoryViewPct) === undefined) {
    errors.routerMemoryViewPct = t("memorySettings.error.ratioRange");
  }
  if (parsePositiveInt(form.workerContextTokens) === undefined) {
    errors.workerContextTokens = t("config.error.positiveInt");
  }
  if (percentTextToRatio(form.workerKeepRecentPct) === undefined) {
    errors.workerKeepRecentPct = t("memorySettings.error.ratioRange");
  }
  return errors;
}

export function buildMemoryBudgetSettingsPatch(form: MemoryBudgetFormState): EngineSettingsPatch {
  const routerContextTokens = parsePositiveInt(form.routerContextTokens);
  if (routerContextTokens === undefined) {
    throw new Error(`${t("config.routerContextTokens")}: ${t("config.error.positiveInt")}`);
  }
  const routerMemoryViewRatio = percentTextToRatio(form.routerMemoryViewPct);
  if (routerMemoryViewRatio === undefined) {
    throw new Error(
      `${t("memorySettings.memoryViewRatio")}: ${t("memorySettings.error.ratioRange")}`,
    );
  }
  const workerContextTokens = parsePositiveInt(form.workerContextTokens);
  if (workerContextTokens === undefined) {
    throw new Error(`${t("memorySettings.contextTokens")}: ${t("config.error.positiveInt")}`);
  }
  const workerKeepRecentRatio = percentTextToRatio(form.workerKeepRecentPct);
  if (workerKeepRecentRatio === undefined) {
    throw new Error(
      `${t("memorySettings.keepRecentRatio")}: ${t("memorySettings.error.ratioRange")}`,
    );
  }
  return {
    models: {
      dreamer: form.dreamerModel ?? null,
    },
    routerContextTokens,
    routerMemoryViewRatio,
    workerContextTokens,
    workerKeepRecentRatio,
  };
}

export function hasFormErrors(errors: Record<string, string | undefined>): boolean {
  return Object.values(errors).some((value) => value !== undefined);
}

export function isFormDirty<T>(current: T, saved: T): boolean {
  return !deepEqualJson(current, saved);
}

export function useSettingsSliceForm<
  TForm extends Record<string, unknown>,
  TErrors extends Record<string, string | undefined>,
>(options: {
  readonly shortcutId: string;
  readonly initial: TForm;
  readonly fromSettings: (settings: EngineSettings) => TForm;
  readonly validate: (form: TForm) => TErrors;
  readonly buildPatch: (form: TForm) => EngineSettingsPatch;
}) {
  const { shortcutId, initial, fromSettings, validate, buildPatch } = options;
  const {
    settings,
    availableModels,
    refresh: refreshSharedModels,
  } = useEngineSettingsAndModels(true);
  const [form, setForm] = useState<TForm>(initial);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("idle");
  const [error, setError] = useState<string | undefined>(undefined);
  const { run: runLoad } = useAbortableAsync();

  const formRef = useRef<TForm>(initial);
  const savedFormRef = useRef<TForm>(initial);
  const dirtyRef = useRef(false);
  const mountedRef = useRef(true);
  const saverRef = useRef<SerialSaver<TForm> | null>(null);

  const fromSettingsRef = useRef(fromSettings);
  fromSettingsRef.current = fromSettings;
  const validateRef = useRef(validate);
  validateRef.current = validate;
  const buildPatchRef = useRef(buildPatch);
  buildPatchRef.current = buildPatch;

  useEffect(() => {
    mountedRef.current = true;
    const saver = createSerialSaver<TForm, EngineSettings>({
      merge: (_prev, next) => next,
      save: (nextForm) => api.patchSettings(buildPatchRef.current(nextForm)),
      onSuccess: (updated) => {
        setCachedEngineSettings(updated);
        const nextSaved = fromSettingsRef.current(updated);
        savedFormRef.current = nextSaved;
        if (!mountedRef.current) return;
        setError(undefined);
        if (!saver.hasPending()) {
          dirtyRef.current = false;
        }
      },
      onError: (err) => {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      },
      onStatusChange: (next) => {
        if (mountedRef.current) setSyncStatus(next);
      },
    });
    saverRef.current = saver;

    return () => {
      mountedRef.current = false;
      void saver.flush();
    };
  }, []);

  useEffect(() => {
    setError(undefined);
    void runLoad((signal) => api.getSettings(signal))
      .then((loadedSettings) => {
        if (!loadedSettings) return;
        setCachedEngineSettings(loadedSettings);
        const loaded = fromSettingsRef.current(loadedSettings);
        savedFormRef.current = loaded;
        if (!dirtyRef.current) {
          formRef.current = loaded;
          setForm(loaded);
        }
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  }, [runLoad]);

  useEffect(() => {
    if (!settings || dirtyRef.current) return;
    const next = fromSettingsRef.current(settings);
    savedFormRef.current = next;
    formRef.current = next;
    setForm(next);
  }, [settings]);

  const fieldErrors = useMemo(() => validate(form), [form, validate]);

  const commitCandidate = useCallback((next: TForm, immediate: boolean) => {
    formRef.current = next;
    setForm(next);
    const hasChanges = isFormDirty(next, savedFormRef.current);
    dirtyRef.current = hasChanges;
    if (!hasChanges) {
      return;
    }
    if (hasFormErrors(validateRef.current(next))) {
      return;
    }
    if (immediate) {
      saverRef.current?.enqueue(next);
    } else {
      saverRef.current?.schedule(next, 500);
    }
  }, []);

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
    const current = formRef.current;
    if (
      isFormDirty(current, savedFormRef.current) &&
      !hasFormErrors(validateRef.current(current))
    ) {
      saverRef.current?.enqueue(current);
      return;
    }
    void saverRef.current?.flush();
  }, []);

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
    refreshSharedModels,
    form,
    setFormImmediate,
    patchForm,
    flushNow,
    fieldErrors,
    syncStatus,
    error,
  };
}
