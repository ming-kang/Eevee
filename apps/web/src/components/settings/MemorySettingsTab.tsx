import { RestartAltIcon, UndoIcon } from "@earendil-works/elanor-icons-react";
import { Button, Field, Input, PageHeader, Section } from "@earendil-works/elanor-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { formatTokens } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import {
  computeEffectiveContextTokens,
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_KEEP_RECENT_RATIO,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
} from "../../lib/memory-budget.ts";
import { findModelInfo } from "../../lib/model-choice.ts";
import { SHORTCUT_PRIORITY, useShortcutLayer } from "../../lib/shortcut-stack.ts";
import { showToast } from "../../lib/toasts.ts";
import { useAbortableAsync } from "../../lib/useAbortableAsync.ts";
import {
  setCachedEngineSettings,
  useEngineSettingsAndModels,
} from "../../lib/useEngineSettings.ts";
import { ModelChoiceMenu } from "../ModelChoiceMenu.tsx";
import {
  buildEngineSettingsFromForm,
  type ConfigFormState,
  configFormFromSettings,
  formatTokenShorthand,
  hasConfigFormErrors,
  INITIAL_CONFIG_FORM_STATE,
  isConfigFormDirty,
  parsePositiveInt,
  percentTextToRatio,
  ratioToPercentText,
  validateConfigForm,
} from "./config-form.ts";

type BudgetSegment = {
  readonly id: "forest" | "recent" | "headroom";
  readonly label: string;
  readonly ratio: number;
  readonly tokens: number;
};

function BudgetBreakdownBar({
  segments,
  effectiveTokens,
  targetTokens,
  contextWindow,
}: {
  readonly segments: readonly BudgetSegment[];
  readonly effectiveTokens: number;
  readonly targetTokens: number;
  readonly contextWindow: number | undefined;
}) {
  const { t } = useI18n();
  const capped = contextWindow !== undefined && effectiveTokens < targetTokens;
  const note =
    contextWindow === undefined
      ? t("memorySettings.noModelWindow", { effective: formatTokens(effectiveTokens) })
      : capped
        ? t("memorySettings.effectiveCap", {
            window: formatTokens(contextWindow),
            effective: formatTokens(effectiveTokens),
          })
        : t("memorySettings.modelWindow", { window: formatTokens(contextWindow) });

  return (
    <div className="ev-budget-box">
      <div className="ev-budget-bar" role="img" aria-label={note}>
        {segments.map((seg) => (
          <div
            key={seg.id}
            className="ev-budget-seg"
            data-segment={seg.id}
            style={{ flexGrow: Math.max(0.001, seg.ratio) }}
          />
        ))}
      </div>
      <div className="ev-budget-legend">
        {segments.map((seg) => (
          <div key={seg.id} className="ev-budget-legend-item">
            <span className="ev-budget-swatch" data-segment={seg.id} aria-hidden="true" />
            <span className="ev-budget-legend-label">{seg.label}</span>
            <span className="ev-budget-legend-val ev-mono ev-num">
              {Math.round(seg.ratio * 100)}% · {formatTokens(seg.tokens)}
            </span>
          </div>
        ))}
      </div>
      <p className="ev-budget-note" data-capped={capped ? "true" : undefined}>
        {note}
      </p>
    </div>
  );
}

export function MemorySettingsTab() {
  const { t } = useI18n();
  const { availableModels, refresh: refreshSharedModels } = useEngineSettingsAndModels(true);
  const [form, setForm] = useState<ConfigFormState>(INITIAL_CONFIG_FORM_STATE);
  const [savedForm, setSavedForm] = useState<ConfigFormState>(INITIAL_CONFIG_FORM_STATE);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const { run: runLoad } = useAbortableAsync();

  const patchForm = (patch: Partial<ConfigFormState>) => {
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const load = useCallback(async () => {
    setError(undefined);
    try {
      const settings = await runLoad((signal) => api.getSettings(signal));
      if (!settings) return;
      setCachedEngineSettings(settings);
      const loaded = configFormFromSettings(settings);
      setForm(loaded);
      setSavedForm(loaded);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [runLoad]);

  useEffect(() => {
    void load();
  }, [load]);

  const fieldErrors = useMemo(() => validateConfigForm(form), [form]);
  const invalid = hasConfigFormErrors(fieldErrors);
  const dirty = useMemo(() => isConfigFormDirty(form, savedForm), [form, savedForm]);

  const saveSettings = useCallback(async () => {
    if (saving || !dirty || invalid) return;
    setSaving(true);
    setError(undefined);
    try {
      const updated = await api.putSettings(buildEngineSettingsFromForm(form));
      setCachedEngineSettings(updated);
      const nextSaved = configFormFromSettings(updated);
      setForm(nextSaved);
      setSavedForm(nextSaved);
      showToast(t("common.saved"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [dirty, form, invalid, saving, t]);

  const discardChanges = useCallback(() => {
    setForm(savedForm);
    setError(undefined);
  }, [savedForm]);

  const resetDefaults = useCallback(() => {
    setForm((prev) => ({
      ...prev,
      routerContextTokens: String(DEFAULT_ROUTER_CONTEXT_TOKENS),
      routerKeepRecentPct: ratioToPercentText(DEFAULT_ROUTER_KEEP_RECENT_RATIO),
      routerMemoryViewPct: ratioToPercentText(DEFAULT_ROUTER_MEMORY_VIEW_RATIO),
      workerContextTokens: String(DEFAULT_WORKER_CONTEXT_TOKENS),
      workerKeepRecentPct: ratioToPercentText(DEFAULT_WORKER_KEEP_RECENT_RATIO),
    }));
  }, []);

  useShortcutLayer({
    id: "memory-settings-tab-save",
    active: true,
    priority: SHORTCUT_PRIORITY.OVERLAY,
    onKeyDown: (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveSettings();
        return true;
      }
      return false;
    },
  });

  const routerModelInfo = findModelInfo(availableModels, form.routerModel);
  const workerModelInfo = findModelInfo(availableModels, form.workerModel ?? form.routerModel);

  const routerTarget = parsePositiveInt(form.routerContextTokens) ?? DEFAULT_ROUTER_CONTEXT_TOKENS;
  const routerKeepRatio =
    percentTextToRatio(form.routerKeepRecentPct) ?? DEFAULT_ROUTER_KEEP_RECENT_RATIO;
  const routerViewRatio =
    percentTextToRatio(form.routerMemoryViewPct) ?? DEFAULT_ROUTER_MEMORY_VIEW_RATIO;
  const routerHeadroomRatio = Math.max(0, 1 - routerKeepRatio - routerViewRatio);
  const routerEffective = computeEffectiveContextTokens(
    routerModelInfo?.contextWindow,
    routerTarget,
  );
  const routerViewTokens = Math.round(routerEffective * routerViewRatio);
  const routerRecentTokens = Math.round(routerEffective * routerKeepRatio);
  const routerHeadroomTokens = Math.max(0, routerEffective - routerViewTokens - routerRecentTokens);

  const workerTarget = parsePositiveInt(form.workerContextTokens) ?? DEFAULT_WORKER_CONTEXT_TOKENS;
  const workerKeepRatio =
    percentTextToRatio(form.workerKeepRecentPct) ?? DEFAULT_WORKER_KEEP_RECENT_RATIO;
  const workerHeadroomRatio = Math.max(0, 1 - workerKeepRatio);
  const workerEffective = computeEffectiveContextTokens(
    workerModelInfo?.contextWindow,
    workerTarget,
  );
  const workerRecentTokens = Math.round(workerEffective * workerKeepRatio);
  const workerHeadroomTokens = Math.max(0, workerEffective - workerRecentTokens);

  const routerShorthand = formatTokenShorthand(form.routerContextTokens);
  const workerShorthand = formatTokenShorthand(form.workerContextTokens);

  return (
    <div className="ev-settings-stack ev-settings-narrow">
      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("memorySettings.dreamerTitle")}
            </PageHeader.Title>
            <PageHeader.Actions>
              <Button
                hierarchy="tertiary"
                density="compact"
                iconStart={<RestartAltIcon width={14} height={14} />}
                disabled={saving}
                onClick={resetDefaults}
              >
                {t("memorySettings.resetDefaults")}
              </Button>
              {dirty && (
                <Button
                  hierarchy="tertiary"
                  density="compact"
                  iconStart={<UndoIcon width={14} height={14} />}
                  disabled={saving}
                  onClick={discardChanges}
                >
                  {t("config.discard")}
                </Button>
              )}
              <Button
                hierarchy="primary"
                density="compact"
                disabled={!dirty || invalid}
                pending={saving}
                onClick={() => void saveSettings()}
              >
                {t("common.save")}
              </Button>
            </PageHeader.Actions>
          </PageHeader.Row>
        </PageHeader.Root>

        {error && <div className="ev-error-banner">{error}</div>}

        <div className="ev-settings-card">
          <Field.Root>
            <Field.Label>{t("config.dreamerModel")}</Field.Label>
            <ModelChoiceMenu
              value={form.dreamerModel}
              models={availableModels}
              placeholder={t("modelMenu.disabled")}
              clearLabel={t("modelMenu.disabled")}
              variant="field"
              ariaLabel={t("config.dreamerModel")}
              onOpen={() => void refreshSharedModels(false)}
              onChange={(dreamerModel) => patchForm({ dreamerModel })}
            />
            <p className="ev-inline-hint">{t("memorySettings.dreamerHint")}</p>
          </Field.Root>
        </div>
      </Section.Root>

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("memorySettings.routerTitle")}
            </PageHeader.Title>
          </PageHeader.Row>
          <p className="ev-section-desc">{t("memorySettings.routerDesc")}</p>
        </PageHeader.Root>

        <div className="ev-settings-card ev-memory-settings-card">
          <div className="ev-settings-grid-3">
            <Field.Root>
              <Field.Label>
                <span className="ev-field-label-row">
                  <span>{t("memorySettings.contextTokens")}</span>
                  {routerShorthand && (
                    <span className="ev-field-label-meta ev-mono">{routerShorthand}</span>
                  )}
                </span>
              </Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="numeric"
                  aria-invalid={fieldErrors.routerContextTokens ? true : undefined}
                  value={form.routerContextTokens}
                  onValueChange={(routerContextTokens) => patchForm({ routerContextTokens })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  tokens
                </span>
              </div>
              {fieldErrors.routerContextTokens ? (
                <p className="ev-inline-error">{fieldErrors.routerContextTokens}</p>
              ) : (
                <p className="ev-inline-hint">{t("memorySettings.routerContextHint")}</p>
              )}
            </Field.Root>

            <Field.Root>
              <Field.Label>{t("memorySettings.keepRecentRatio")}</Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={
                    fieldErrors.routerKeepRecentPct || fieldErrors.routerRatioSum ? true : undefined
                  }
                  value={form.routerKeepRecentPct}
                  onValueChange={(routerKeepRecentPct) => patchForm({ routerKeepRecentPct })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  %
                </span>
              </div>
              {fieldErrors.routerKeepRecentPct ? (
                <p className="ev-inline-error">{fieldErrors.routerKeepRecentPct}</p>
              ) : (
                <p className="ev-inline-hint">{t("memorySettings.routerKeepHint")}</p>
              )}
            </Field.Root>

            <Field.Root>
              <Field.Label>{t("memorySettings.memoryViewRatio")}</Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={
                    fieldErrors.routerMemoryViewPct || fieldErrors.routerRatioSum ? true : undefined
                  }
                  value={form.routerMemoryViewPct}
                  onValueChange={(routerMemoryViewPct) => patchForm({ routerMemoryViewPct })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  %
                </span>
              </div>
              {fieldErrors.routerMemoryViewPct ? (
                <p className="ev-inline-error">{fieldErrors.routerMemoryViewPct}</p>
              ) : (
                <p className="ev-inline-hint">{t("memorySettings.routerViewHint")}</p>
              )}
            </Field.Root>
          </div>

          {fieldErrors.routerRatioSum && (
            <p className="ev-inline-error">{fieldErrors.routerRatioSum}</p>
          )}

          <BudgetBreakdownBar
            effectiveTokens={routerEffective}
            targetTokens={routerTarget}
            contextWindow={routerModelInfo?.contextWindow}
            segments={[
              {
                id: "forest",
                label: t("memorySettings.segment.forest"),
                ratio: routerViewRatio,
                tokens: routerViewTokens,
              },
              {
                id: "recent",
                label: t("memorySettings.segment.recent"),
                ratio: routerKeepRatio,
                tokens: routerRecentTokens,
              },
              {
                id: "headroom",
                label: t("memorySettings.segment.headroom"),
                ratio: routerHeadroomRatio,
                tokens: routerHeadroomTokens,
              },
            ]}
          />
        </div>
      </Section.Root>

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("memorySettings.workerTitle")}
            </PageHeader.Title>
          </PageHeader.Row>
          <p className="ev-section-desc">{t("memorySettings.workerDesc")}</p>
        </PageHeader.Root>

        <div className="ev-settings-card ev-memory-settings-card">
          <div className="ev-settings-grid-2">
            <Field.Root>
              <Field.Label>
                <span className="ev-field-label-row">
                  <span>{t("memorySettings.contextTokens")}</span>
                  {workerShorthand && (
                    <span className="ev-field-label-meta ev-mono">{workerShorthand}</span>
                  )}
                </span>
              </Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="numeric"
                  aria-invalid={fieldErrors.workerContextTokens ? true : undefined}
                  value={form.workerContextTokens}
                  onValueChange={(workerContextTokens) => patchForm({ workerContextTokens })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  tokens
                </span>
              </div>
              {fieldErrors.workerContextTokens ? (
                <p className="ev-inline-error">{fieldErrors.workerContextTokens}</p>
              ) : (
                <p className="ev-inline-hint">{t("memorySettings.workerContextHint")}</p>
              )}
            </Field.Root>

            <Field.Root>
              <Field.Label>{t("memorySettings.keepRecentRatio")}</Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={fieldErrors.workerKeepRecentPct ? true : undefined}
                  value={form.workerKeepRecentPct}
                  onValueChange={(workerKeepRecentPct) => patchForm({ workerKeepRecentPct })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  %
                </span>
              </div>
              {fieldErrors.workerKeepRecentPct ? (
                <p className="ev-inline-error">{fieldErrors.workerKeepRecentPct}</p>
              ) : (
                <p className="ev-inline-hint">{t("memorySettings.workerKeepHint")}</p>
              )}
            </Field.Root>
          </div>

          <BudgetBreakdownBar
            effectiveTokens={workerEffective}
            targetTokens={workerTarget}
            contextWindow={workerModelInfo?.contextWindow}
            segments={[
              {
                id: "recent",
                label: t("memorySettings.segment.recent"),
                ratio: workerKeepRatio,
                tokens: workerRecentTokens,
              },
              {
                id: "headroom",
                label: t("memorySettings.segment.headroom"),
                ratio: workerHeadroomRatio,
                tokens: workerHeadroomTokens,
              },
            ]}
          />
        </div>
      </Section.Root>
    </div>
  );
}
