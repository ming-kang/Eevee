import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  deepEqualJson,
  type EngineSettings,
  type EngineSettingsPatch,
  MAX_CONTEXT_RATIO,
  MIN_CONTEXT_RATIO,
  type ModelChoice,
  type ToolsSettings,
} from "@eevee/protocol";
import { type TranslateFn, t } from "../../lib/i18n.ts";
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

export type PromptsFormState = {
  readonly routerInstructions: string;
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

export const INITIAL_PROMPTS_FORM: PromptsFormState = {
  routerInstructions: "",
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

export function validateRunPolicyForm(
  form: RunPolicyFormState,
  translate: TranslateFn = t,
): RunPolicyFormErrors {
  const errors: {
    maxActiveWorkers?: string;
    backgroundAfterSec?: string;
    idleHibernateMin?: string;
    inlineBudget?: string;
  } = {};
  if (parseNonNegativeInt(form.maxActiveWorkers) === undefined) {
    errors.maxActiveWorkers = translate("config.error.nonNegativeInt");
  }
  if (secondsTextToMs(form.backgroundAfterSec) === undefined) {
    errors.backgroundAfterSec = translate("config.error.nonNegativeNumber");
  }
  if (minutesTextToMs(form.idleHibernateMin) === undefined) {
    errors.idleHibernateMin = translate("config.error.nonNegativeNumber");
  }
  const inlineBudgetError = validateInlineBudgetInput(form.inlineBudget, translate);
  if (inlineBudgetError) {
    errors.inlineBudget = inlineBudgetError;
  }
  return errors;
}

export function buildRunPolicySettingsPatch(
  form: RunPolicyFormState,
  translate: TranslateFn = t,
): EngineSettingsPatch {
  const maxActiveWorkers = parseNonNegativeInt(form.maxActiveWorkers);
  if (maxActiveWorkers === undefined) {
    throw new Error(
      `${translate("config.maxActiveWorkers")}: ${translate("config.error.nonNegativeInt")}`,
    );
  }
  const backgroundAfterMs = secondsTextToMs(form.backgroundAfterSec);
  if (backgroundAfterMs === undefined) {
    throw new Error(
      `${translate("config.backgroundAfter")}: ${translate("config.error.nonNegativeNumber")}`,
    );
  }
  const idleHibernateMs = minutesTextToMs(form.idleHibernateMin);
  if (idleHibernateMs === undefined) {
    throw new Error(
      `${translate("config.idleHibernate")}: ${translate("config.error.nonNegativeNumber")}`,
    );
  }
  const nextTools = resolveToolsSettings(form.tools, form.inlineBudget, "global", translate);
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

export function validateMemoryBudgetForm(
  form: MemoryBudgetFormState,
  translate: TranslateFn = t,
): MemoryBudgetFormErrors {
  const errors: {
    routerContextTokens?: string;
    routerMemoryViewPct?: string;
    workerContextTokens?: string;
    workerKeepRecentPct?: string;
  } = {};
  if (parsePositiveInt(form.routerContextTokens) === undefined) {
    errors.routerContextTokens = translate("config.error.positiveInt");
  }
  if (percentTextToRatio(form.routerMemoryViewPct) === undefined) {
    errors.routerMemoryViewPct = translate("memorySettings.error.ratioRange");
  }
  if (parsePositiveInt(form.workerContextTokens) === undefined) {
    errors.workerContextTokens = translate("config.error.positiveInt");
  }
  if (percentTextToRatio(form.workerKeepRecentPct) === undefined) {
    errors.workerKeepRecentPct = translate("memorySettings.error.ratioRange");
  }
  return errors;
}

export function buildMemoryBudgetSettingsPatch(
  form: MemoryBudgetFormState,
  translate: TranslateFn = t,
): EngineSettingsPatch {
  const routerContextTokens = parsePositiveInt(form.routerContextTokens);
  if (routerContextTokens === undefined) {
    throw new Error(
      `${translate("config.routerContextTokens")}: ${translate("config.error.positiveInt")}`,
    );
  }
  const routerMemoryViewRatio = percentTextToRatio(form.routerMemoryViewPct);
  if (routerMemoryViewRatio === undefined) {
    throw new Error(
      `${translate("memorySettings.memoryViewRatio")}: ${translate("memorySettings.error.ratioRange")}`,
    );
  }
  const workerContextTokens = parsePositiveInt(form.workerContextTokens);
  if (workerContextTokens === undefined) {
    throw new Error(
      `${translate("memorySettings.contextTokens")}: ${translate("config.error.positiveInt")}`,
    );
  }
  const workerKeepRecentRatio = percentTextToRatio(form.workerKeepRecentPct);
  if (workerKeepRecentRatio === undefined) {
    throw new Error(
      `${translate("memorySettings.keepRecentRatio")}: ${translate("memorySettings.error.ratioRange")}`,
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

export function promptsFormFromSettings(settings: EngineSettings): PromptsFormState {
  return {
    routerInstructions: settings.routerInstructions ?? "",
  };
}

export function isPromptsFormDirty(current: PromptsFormState, saved: PromptsFormState): boolean {
  return current.routerInstructions.trim() !== saved.routerInstructions.trim();
}

export function buildPromptsSettingsPatch(form: PromptsFormState): EngineSettingsPatch {
  const trimmed = form.routerInstructions.trim();
  return {
    routerInstructions: trimmed.length > 0 ? form.routerInstructions : null,
  };
}

export function hasFormErrors(errors: Record<string, string | undefined>): boolean {
  return Object.values(errors).some((value) => value !== undefined);
}

export function isFormDirty<T>(current: T, saved: T): boolean {
  return !deepEqualJson(current, saved);
}
