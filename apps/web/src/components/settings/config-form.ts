import type { EngineSettings, ModelChoice, ToolsSettings } from "@eevee/protocol";
import { t } from "../../lib/i18n.ts";
import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_KEEP_RECENT_RATIO,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  MAX_CONTEXT_RATIO_SUM,
} from "../../lib/memory-budget.ts";
import { deepEqualJson } from "../../lib/object.ts";
import {
  cleanToolsSettings,
  resolveToolsSettings,
  validateInlineBudgetInput,
} from "./tools-settings.ts";

export type ConfigFormState = {
  readonly maxActiveWorkers: string;
  readonly backgroundAfterSec: string;
  readonly routerContextTokens: string;
  readonly routerKeepRecentPct: string;
  readonly routerMemoryViewPct: string;
  readonly workerContextTokens: string;
  readonly workerKeepRecentPct: string;
  readonly idleHibernateMin: string;
  readonly routerModel: ModelChoice | undefined;
  readonly workerModel: ModelChoice | undefined;
  readonly dreamerModel: ModelChoice | undefined;
  readonly tools: ToolsSettings | undefined;
  readonly inlineBudget: string;
};

export type ConfigFormErrors = {
  readonly maxActiveWorkers?: string;
  readonly backgroundAfterSec?: string;
  readonly routerContextTokens?: string;
  readonly routerKeepRecentPct?: string;
  readonly routerMemoryViewPct?: string;
  readonly routerRatioSum?: string;
  readonly workerContextTokens?: string;
  readonly workerKeepRecentPct?: string;
  readonly idleHibernateMin?: string;
  readonly inlineBudget?: string;
};

export const INITIAL_CONFIG_FORM_STATE: ConfigFormState = {
  maxActiveWorkers: "3",
  backgroundAfterSec: "30",
  routerContextTokens: String(DEFAULT_ROUTER_CONTEXT_TOKENS),
  routerKeepRecentPct: String(Math.round(DEFAULT_ROUTER_KEEP_RECENT_RATIO * 100)),
  routerMemoryViewPct: String(Math.round(DEFAULT_ROUTER_MEMORY_VIEW_RATIO * 100)),
  workerContextTokens: String(DEFAULT_WORKER_CONTEXT_TOKENS),
  workerKeepRecentPct: String(Math.round(DEFAULT_WORKER_KEEP_RECENT_RATIO * 100)),
  idleHibernateMin: "10",
  routerModel: undefined,
  workerModel: undefined,
  dreamerModel: undefined,
  tools: undefined,
  inlineBudget: "",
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
  if (!Number.isFinite(pct) || pct < 1 || pct > MAX_CONTEXT_RATIO_SUM * 100) return undefined;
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

export function configFormFromSettings(settings: EngineSettings): ConfigFormState {
  const normalizedTools = cleanToolsSettings(settings.tools, true);
  return {
    maxActiveWorkers: String(settings.maxActiveWorkers ?? 3),
    backgroundAfterSec: msToSecondsText(settings.backgroundAfterMs ?? 30_000),
    routerContextTokens: String(settings.routerContextTokens ?? DEFAULT_ROUTER_CONTEXT_TOKENS),
    routerKeepRecentPct: ratioToPercentText(
      settings.routerKeepRecentRatio ?? DEFAULT_ROUTER_KEEP_RECENT_RATIO,
    ),
    routerMemoryViewPct: ratioToPercentText(
      settings.routerMemoryViewRatio ?? DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
    ),
    workerContextTokens: String(settings.workerContextTokens ?? DEFAULT_WORKER_CONTEXT_TOKENS),
    workerKeepRecentPct: ratioToPercentText(
      settings.workerKeepRecentRatio ?? DEFAULT_WORKER_KEEP_RECENT_RATIO,
    ),
    idleHibernateMin: msToMinutesText(settings.idleHibernateMs ?? 600_000),
    routerModel: settings.models?.router,
    workerModel: settings.models?.worker,
    dreamerModel: settings.models?.dreamer,
    tools: normalizedTools,
    inlineBudget: String(normalizedTools?.codemode?.inlineBudget ?? ""),
  };
}

export function validateConfigForm(form: ConfigFormState): ConfigFormErrors {
  const errors: {
    maxActiveWorkers?: string;
    backgroundAfterSec?: string;
    routerContextTokens?: string;
    routerKeepRecentPct?: string;
    routerMemoryViewPct?: string;
    routerRatioSum?: string;
    workerContextTokens?: string;
    workerKeepRecentPct?: string;
    idleHibernateMin?: string;
    inlineBudget?: string;
  } = {};

  if (parseNonNegativeInt(form.maxActiveWorkers) === undefined) {
    errors.maxActiveWorkers = t("config.error.nonNegativeInt");
  }
  if (secondsTextToMs(form.backgroundAfterSec) === undefined) {
    errors.backgroundAfterSec = t("config.error.nonNegativeNumber");
  }
  if (parsePositiveInt(form.routerContextTokens) === undefined) {
    errors.routerContextTokens = t("config.error.positiveInt");
  }
  const routerKeepRatio = percentTextToRatio(form.routerKeepRecentPct);
  if (routerKeepRatio === undefined) {
    errors.routerKeepRecentPct = t("memorySettings.error.ratioRange");
  }
  const routerViewRatio = percentTextToRatio(form.routerMemoryViewPct);
  if (routerViewRatio === undefined) {
    errors.routerMemoryViewPct = t("memorySettings.error.ratioRange");
  }
  if (
    routerKeepRatio !== undefined &&
    routerViewRatio !== undefined &&
    routerKeepRatio + routerViewRatio > MAX_CONTEXT_RATIO_SUM + 1e-9
  ) {
    errors.routerRatioSum = t("memorySettings.error.routerRatioSum");
  }
  if (parsePositiveInt(form.workerContextTokens) === undefined) {
    errors.workerContextTokens = t("config.error.positiveInt");
  }
  if (percentTextToRatio(form.workerKeepRecentPct) === undefined) {
    errors.workerKeepRecentPct = t("memorySettings.error.ratioRange");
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

export function hasConfigFormErrors(errors: ConfigFormErrors): boolean {
  return Object.values(errors).some((value) => value !== undefined);
}

export function isConfigFormDirty(current: ConfigFormState, saved: ConfigFormState): boolean {
  return !deepEqualJson(current, saved);
}

export function buildEngineSettingsFromForm(form: ConfigFormState): EngineSettings {
  const maxActiveWorkers = parseNonNegativeInt(form.maxActiveWorkers);
  if (maxActiveWorkers === undefined) {
    throw new Error(`${t("config.maxActiveWorkers")}: ${t("config.error.nonNegativeInt")}`);
  }
  const backgroundAfterMs = secondsTextToMs(form.backgroundAfterSec);
  if (backgroundAfterMs === undefined) {
    throw new Error(`${t("config.backgroundAfter")}: ${t("config.error.nonNegativeNumber")}`);
  }
  const routerContextTokens = parsePositiveInt(form.routerContextTokens);
  if (routerContextTokens === undefined) {
    throw new Error(`${t("config.routerContextTokens")}: ${t("config.error.positiveInt")}`);
  }
  const routerKeepRecentRatio = percentTextToRatio(form.routerKeepRecentPct);
  if (routerKeepRecentRatio === undefined) {
    throw new Error(
      `${t("memorySettings.keepRecentRatio")}: ${t("memorySettings.error.ratioRange")}`,
    );
  }
  const routerMemoryViewRatio = percentTextToRatio(form.routerMemoryViewPct);
  if (routerMemoryViewRatio === undefined) {
    throw new Error(
      `${t("memorySettings.memoryViewRatio")}: ${t("memorySettings.error.ratioRange")}`,
    );
  }
  if (routerKeepRecentRatio + routerMemoryViewRatio > MAX_CONTEXT_RATIO_SUM + 1e-9) {
    throw new Error(t("memorySettings.error.routerRatioSum"));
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
  const idleHibernateMs = minutesTextToMs(form.idleHibernateMin);
  if (idleHibernateMs === undefined) {
    throw new Error(`${t("config.idleHibernate")}: ${t("config.error.nonNegativeNumber")}`);
  }

  const models =
    form.routerModel || form.workerModel || form.dreamerModel
      ? {
          ...(form.routerModel ? { router: form.routerModel } : {}),
          ...(form.workerModel ? { worker: form.workerModel } : {}),
          ...(form.dreamerModel ? { dreamer: form.dreamerModel } : {}),
        }
      : undefined;

  const nextTools = resolveToolsSettings(form.tools, form.inlineBudget, "global");
  return {
    maxActiveWorkers,
    backgroundAfterMs,
    routerContextTokens,
    routerKeepRecentRatio,
    routerMemoryViewRatio,
    workerContextTokens,
    workerKeepRecentRatio,
    idleHibernateMs,
    ...(models ? { models } : {}),
    ...(nextTools ? { tools: nextTools } : {}),
  };
}
