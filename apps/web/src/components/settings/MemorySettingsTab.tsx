import { RestartAltIcon, UndoIcon } from "@earendil-works/elanor-icons-react";
import { Button, Field, Input, PageHeader, Section } from "@earendil-works/elanor-react";
import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  effectiveContextTokens,
} from "@eevee/protocol";
import { useCallback } from "react";
import { formatTokens } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { findModelInfo } from "../../lib/model-choice.ts";
import { ModelChoiceMenu } from "../ModelChoiceMenu.tsx";
import {
  buildMemoryBudgetSettingsPatch,
  formatTokenShorthand,
  INITIAL_MEMORY_BUDGET_FORM,
  memoryBudgetFormFromSettings,
  parsePositiveInt,
  percentTextToRatio,
  ratioToPercentText,
  useSettingsSliceForm,
  validateMemoryBudgetForm,
} from "./config-form.ts";

type BudgetSegment = {
  readonly id: "forest" | "recent" | "headroom";
  readonly label: string;
  readonly ratio: number;
  readonly tokens: number;
};

function BudgetBreakdownBar({
  segments,
  effectiveTokens: effective,
  targetTokens,
  contextWindow,
}: {
  readonly segments: readonly BudgetSegment[];
  readonly effectiveTokens: number;
  readonly targetTokens: number;
  readonly contextWindow: number | undefined;
}) {
  const { t } = useI18n();
  const capped = contextWindow !== undefined && effective < targetTokens;
  const note =
    contextWindow === undefined
      ? t("memorySettings.noModelWindow", { effective: formatTokens(effective) })
      : capped
        ? t("memorySettings.effectiveCap", {
            window: formatTokens(contextWindow),
            effective: formatTokens(effective),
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
  const {
    settings,
    availableModels,
    refreshSharedModels,
    form,
    setForm,
    patchForm,
    fieldErrors,
    invalid,
    dirty,
    saving,
    error,
    saveSettings,
    discardChanges,
  } = useSettingsSliceForm({
    shortcutId: "memory-settings-tab-save",
    initial: INITIAL_MEMORY_BUDGET_FORM,
    fromSettings: memoryBudgetFormFromSettings,
    validate: validateMemoryBudgetForm,
    buildPatch: buildMemoryBudgetSettingsPatch,
  });

  const resetDefaults = useCallback(() => {
    setForm((prev) => ({
      ...prev,
      routerContextTokens: String(DEFAULT_ROUTER_CONTEXT_TOKENS),
      routerMemoryViewPct: ratioToPercentText(DEFAULT_ROUTER_MEMORY_VIEW_RATIO),
      workerContextTokens: String(DEFAULT_WORKER_CONTEXT_TOKENS),
      workerKeepRecentPct: ratioToPercentText(DEFAULT_WORKER_KEEP_RECENT_RATIO),
    }));
  }, [setForm]);

  const routerChoice = settings?.models?.router;
  const workerChoice = settings?.models?.worker ?? routerChoice;
  const routerModelInfo = findModelInfo(availableModels, routerChoice);
  const workerModelInfo = findModelInfo(availableModels, workerChoice);

  const routerTarget = parsePositiveInt(form.routerContextTokens) ?? DEFAULT_ROUTER_CONTEXT_TOKENS;
  const routerViewRatio =
    percentTextToRatio(form.routerMemoryViewPct) ?? DEFAULT_ROUTER_MEMORY_VIEW_RATIO;
  const routerHeadroomRatio = Math.max(0, 1 - routerViewRatio);
  const routerEffective = effectiveContextTokens(routerModelInfo?.contextWindow, routerTarget);
  const routerViewTokens = Math.round(routerEffective * routerViewRatio);
  const routerHeadroomTokens = Math.max(0, routerEffective - routerViewTokens);

  const workerTarget = parsePositiveInt(form.workerContextTokens) ?? DEFAULT_WORKER_CONTEXT_TOKENS;
  const workerKeepRatio =
    percentTextToRatio(form.workerKeepRecentPct) ?? DEFAULT_WORKER_KEEP_RECENT_RATIO;
  const workerHeadroomRatio = Math.max(0, 1 - workerKeepRatio);
  const workerEffective = effectiveContextTokens(workerModelInfo?.contextWindow, workerTarget);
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
          <div className="ev-settings-grid-2">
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
              {fieldErrors.routerContextTokens && (
                <p className="ev-inline-error">{fieldErrors.routerContextTokens}</p>
              )}
            </Field.Root>

            <Field.Root>
              <Field.Label>{t("memorySettings.memoryViewRatio")}</Field.Label>
              <div className="ev-unit-input">
                <Input
                  className="ev-unit-input-control"
                  type="text"
                  inputMode="decimal"
                  aria-invalid={fieldErrors.routerMemoryViewPct ? true : undefined}
                  value={form.routerMemoryViewPct}
                  onValueChange={(routerMemoryViewPct) => patchForm({ routerMemoryViewPct })}
                />
                <span className="ev-unit-suffix ev-mono" aria-hidden="true">
                  %
                </span>
              </div>
              {fieldErrors.routerMemoryViewPct && (
                <p className="ev-inline-error">{fieldErrors.routerMemoryViewPct}</p>
              )}
            </Field.Root>
          </div>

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
              {fieldErrors.workerContextTokens && (
                <p className="ev-inline-error">{fieldErrors.workerContextTokens}</p>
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
              {fieldErrors.workerKeepRecentPct && (
                <p className="ev-inline-error">{fieldErrors.workerKeepRecentPct}</p>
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
