import { Button, Modal } from "@earendil-works/elanor-react";
import type { CompatFieldInfo, ProviderDetail, ThinkingLevel } from "@eevee/protocol";
import { type FormEvent, useMemo, useReducer, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { hasSelectableThinkingLevels, thinkingLevelsOfModel } from "../../lib/model-choice.ts";
import { ConfirmModal } from "../ConfirmModal.tsx";
import { ModelBasicSection } from "./model-editor/ModelBasicSection.tsx";
import { ModelBuiltinMatcher } from "./model-editor/ModelBuiltinMatcher.tsx";
import { ModelCompatSection } from "./model-editor/ModelCompatSection.tsx";
import { ModelSmokeSection } from "./model-editor/ModelSmokeSection.tsx";
import {
  buildModelUpsertRequest,
  createModelEditorDraft,
  hasModelDraftChanges,
  type ModelEditorTarget,
  modelEditorReducer,
} from "./model-editor/state.ts";
import { notifyAffectedRoles } from "./provider-utils.ts";
import { ThinkingLevelsEditor } from "./ThinkingLevelsEditor.tsx";
import { modelSmokeKey, useModelSmokeTests } from "./useModelSmokeTests.ts";

export type { ModelEditorTarget };

export function ModelEditorModal({
  target,
  compatSchemas,
  supportedApis,
  onClose,
  onProviderChanged,
}: {
  readonly target: ModelEditorTarget;
  readonly compatSchemas: Record<string, CompatFieldInfo[]>;
  readonly supportedApis: readonly string[];
  readonly onClose: () => void;
  readonly onProviderChanged: (provider: ProviderDetail) => void;
}) {
  const { t } = useI18n();
  const model = target.model;
  const isCreate = model === undefined;
  const isCustom = isCreate || model.isCustom;

  const initialDraft = useMemo(
    () => createModelEditorDraft(target, compatSchemas),
    [target, compatSchemas],
  );
  const [draft, dispatch] = useReducer(modelEditorReducer, initialDraft);
  const smokeThinkingLevels = hasSelectableThinkingLevels(model)
    ? thinkingLevelsOfModel(model)
    : [];
  const [testLevel, setTestLevel] = useState<ThinkingLevel | undefined>(
    () => smokeThinkingLevels[0],
  );
  const effectiveTestLevel =
    testLevel !== undefined && smokeThinkingLevels.includes(testLevel)
      ? testLevel
      : smokeThinkingLevels[0];
  const [testTools, setTestTools] = useState(false);
  const { tests, runTest, cancelTest } = useModelSmokeTests();

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmError, setConfirmError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const effectiveApi = (draft.apiValue.trim() || model?.api || target.providerApi || "").trim();
  const compatFields = useMemo(
    () => compatSchemas[effectiveApi] ?? [],
    [compatSchemas, effectiveApi],
  );
  const smokeKey = model ? modelSmokeKey(target.providerId, model.id) : undefined;
  const smoke = smokeKey ? tests[smokeKey] : undefined;
  const hasUnsavedChanges = useMemo(
    () => (model ? hasModelDraftChanges(initialDraft, draft) : false),
    [draft, initialDraft, model],
  );

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      const request = buildModelUpsertRequest(target, draft, compatFields);
      const response = isCreate
        ? await api.createProviderModel(target.providerId, request)
        : await api.updateProviderModel(target.providerId, model.id, request);
      notifyAffectedRoles(response.affectedRoles, t);
      onProviderChanged(response.provider);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const removeModel = async () => {
    if (!model) return;
    setDeleting(true);
    setConfirmError(undefined);
    try {
      const response = await api.deleteProviderModel(target.providerId, model.id);
      notifyAffectedRoles(response.affectedRoles, t);
      onProviderChanged(response.provider);
      setConfirmOpen(false);
      onClose();
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : String(err));
      setDeleting(false);
    }
  };

  const runSmokeTest = () => {
    if (!model) return;
    void runTest(target.providerId, model.id, {
      ...(effectiveTestLevel ? { thinkingLevel: effectiveTestLevel } : {}),
      ...(testTools ? { testTools: true } : {}),
    });
  };

  const title = isCreate
    ? t("modelEditor.titleCreate")
    : t("modelEditor.titleEdit", { id: model.id });

  return (
    <Modal.Root open onOpenChange={(open) => !open && !confirmOpen && !deleting && onClose()}>
      <Modal.Portal>
        <Modal.Backdrop />
        <Modal.Viewport>
          <Modal.Popup className="ev-editor-dialog">
            <Modal.Title>{title}</Modal.Title>
            <form noValidate onSubmit={(event) => void save(event)} className="ev-form-stack">
              {error && (
                <div className="ev-error-banner" style={{ flex: "none" }}>
                  {error}
                </div>
              )}
              <Modal.Body className="ev-editor-body">
                <div className="ev-form-stack">
                  <ModelBasicSection
                    target={target}
                    isCreate={isCreate}
                    isCustom={isCustom}
                    supportedApis={supportedApis}
                    draft={draft}
                    dispatch={dispatch}
                  />

                  {draft.reasoning && (
                    <section className="ev-editor-section">
                      <div className="ev-editor-section-title">
                        {t("modelEditor.thinkingSection")}
                      </div>
                      <ThinkingLevelsEditor
                        value={draft.thinkingLevels}
                        onChange={(thinkingLevels) =>
                          dispatch({ type: "patch", patch: { thinkingLevels } })
                        }
                        showInheritedBadges={!isCustom}
                      />
                    </section>
                  )}

                  {isCustom && !isCreate && (
                    <ModelBuiltinMatcher
                      providerId={target.providerId}
                      model={model}
                      modelId={draft.modelId}
                      onApplyDiffs={(diffs) =>
                        dispatch({ type: "applyCandidateDiffs", diffs, compatFields })
                      }
                    />
                  )}

                  {effectiveApi && (
                    <ModelCompatSection
                      compatFields={compatFields}
                      draft={draft}
                      dispatch={dispatch}
                    />
                  )}

                  {model && (
                    <ModelSmokeSection
                      thinkingLevels={smokeThinkingLevels}
                      selectedLevel={effectiveTestLevel}
                      onSelectLevel={setTestLevel}
                      testTools={testTools}
                      onToggleTestTools={setTestTools}
                      hasUnsavedChanges={hasUnsavedChanges}
                      smoke={smoke}
                      onRun={runSmokeTest}
                      onCancel={() => {
                        if (smokeKey) cancelTest(smokeKey);
                      }}
                    />
                  )}
                </div>
              </Modal.Body>
              <Modal.Actions className="ev-editor-actions">
                <div className="ev-editor-actions-start">
                  {model?.isCustom && (
                    <Button
                      type="button"
                      hierarchy="tertiary"
                      semantic="negative"
                      density="compact"
                      pending={deleting}
                      onClick={() => {
                        setConfirmError(undefined);
                        setConfirmOpen(true);
                      }}
                    >
                      {t("modelEditor.deleteModel")}
                    </Button>
                  )}
                  {model && !model.isCustom && model.hasOverride && (
                    <Button
                      type="button"
                      hierarchy="tertiary"
                      semantic="negative"
                      density="compact"
                      pending={deleting}
                      onClick={() => {
                        setConfirmError(undefined);
                        setConfirmOpen(true);
                      }}
                    >
                      {t("modelEditor.revertBuiltin")}
                    </Button>
                  )}
                </div>
                <Modal.Close
                  render={
                    <Button type="button" hierarchy="secondary">
                      {t("common.cancel")}
                    </Button>
                  }
                />
                <Button type="submit" hierarchy="primary" pending={saving}>
                  {t("common.save")}
                </Button>
              </Modal.Actions>
            </form>
            {model && (
              <ConfirmModal
                open={confirmOpen}
                onOpenChange={setConfirmOpen}
                title={
                  model.isCustom
                    ? t("modelEditor.confirmDeleteTitle", { id: model.id })
                    : t("modelEditor.confirmRevertTitle", { id: model.id })
                }
                description={
                  model.isCustom
                    ? t("modelEditor.confirmDeleteDesc")
                    : t("modelEditor.confirmRevertDesc")
                }
                confirmLabel={
                  model.isCustom
                    ? t("modelEditor.confirmDeleteLabel")
                    : t("modelEditor.confirmRevertLabel")
                }
                tone="danger"
                pending={deleting}
                error={confirmError}
                onConfirm={removeModel}
              />
            )}
          </Modal.Popup>
        </Modal.Viewport>
      </Modal.Portal>
    </Modal.Root>
  );
}
