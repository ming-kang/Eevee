import {
  type BuiltinModelCandidate,
  type ModelDetail,
  type ProviderDetail,
  THINKING_LEVELS,
} from "@eevee/protocol";
import { ScanSearch, Trash2 } from "lucide-react";
import { useState } from "react";
import { api, invalidateModelCatalog, useAction } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import { Select } from "../select.tsx";
import { showToast } from "../toast.tsx";
import { Dialog, ErrorLine } from "../ui.tsx";
import { emptyThinkingLevels, matchModelFields, modelFields, modelPatch } from "./model-form.ts";

type ProviderChange = (response: Awaited<ReturnType<typeof api.createProviderModel>>) => void;

export function ModelEditor({
  provider,
  model,
  close,
  changed,
}: {
  provider: ProviderDetail;
  model?: ModelDetail;
  close: () => void;
  changed: ProviderChange;
}) {
  const { t } = useI18n();
  const [fields, setFields] = useState(() => modelFields(model));
  const [matchQuery, setMatchQuery] = useState("");
  const [candidates, setCandidates] = useState<BuiltinModelCandidate[]>();
  const [confirm, setConfirm] = useState(false);
  const action = useAction();
  const match = useAction();
  const busy = action.busy || match.busy;
  const thinking = fields.thinkingLevels ?? emptyThinkingLevels();
  const query = matchQuery.trim() || fields.id.trim();
  return (
    <Dialog
      title={model ? t("Edit {name}", { name: model.name }) : t("Add model")}
      className="provider-modal"
      onClose={close}
    >
      <form
        className="provider-modal-body"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(async () => {
            const input = modelPatch(fields, model, t);
            const response = model
              ? await api.updateProviderModel(provider.id, model.id, input)
              : await api.createProviderModel(provider.id, input);
            invalidateModelCatalog();
            changed(response);
            showToast("Model saved");
          });
        }}
      >
        <fieldset className="grid gap-3" disabled={busy}>
          <div className="provider-fields">
            <label>
              {t("Model ID")}
              <input
                name="modelId"
                value={fields.id}
                readOnly={!!model}
                required
                onChange={(event) => {
                  setFields({ ...fields, id: event.target.value });
                  setCandidates(undefined);
                }}
              />
            </label>
            <label>
              {t("Display name")}
              <input
                name="modelName"
                value={fields.name}
                placeholder={fields.id || t("Optional")}
                onChange={(event) => setFields({ ...fields, name: event.target.value })}
              />
            </label>
          </div>
          <div className="grid gap-2">
            <div className="provider-discovery-tools">
              <input
                type="search"
                name="builtinModelSearch"
                aria-label={t("Built-in model search")}
                placeholder={fields.id.trim() || t("Built-in model name or ID")}
                value={matchQuery}
                onChange={(event) => {
                  setMatchQuery(event.target.value);
                  setCandidates(undefined);
                }}
              />
              <button
                type="button"
                className="button"
                disabled={!query}
                onClick={() =>
                  void match.run(async () => {
                    let anchor: Pick<ModelDetail, "provider" | "id"> | undefined =
                      model ?? provider.models[0];
                    if (!anchor) {
                      const { models } = await api.listModels();
                      anchor = models.find((item) => item.api === provider.api) ?? models[0];
                    }
                    if (!anchor) throw new Error(t("No catalog models available to match."));
                    setCandidates(
                      (await api.matchBuiltinModel(anchor.provider, anchor.id, { query, limit: 6 }))
                        .candidates,
                    );
                  })
                }
              >
                <ScanSearch />
                {t(match.busy ? "Matching…" : "Match built-in model")}
              </button>
            </div>
            {candidates?.length === 0 && (
              <span className="text-xs text-muted">{t("No matches found")}</span>
            )}
          </div>
          {!!candidates?.length && (
            <div className="provider-discovery-list">
              {candidates.map((candidate) => (
                <div
                  className="provider-match"
                  key={`${candidate.providerId}/${candidate.modelId}`}
                >
                  <span className="min-w-0 break-all font-medium">
                    {candidate.name}
                    <code className="block text-xs text-muted">
                      {candidate.providerId}/{candidate.modelId}
                    </code>
                  </span>
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setFields(matchModelFields(fields, candidate));
                      setCandidates(undefined);
                    }}
                  >
                    {t("Auto-fill")}
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="provider-fields">
            <label>
              {t("Context window")}
              <input
                type="number"
                name="contextWindow"
                min="0"
                step="1"
                value={fields.contextWindow}
                placeholder="200000"
                onChange={(event) => setFields({ ...fields, contextWindow: event.target.value })}
              />
            </label>
            <label>
              {t("Max output tokens")}
              <input
                type="number"
                name="maxTokens"
                min="0"
                step="1"
                value={fields.maxTokens}
                placeholder="64000"
                onChange={(event) => setFields({ ...fields, maxTokens: event.target.value })}
              />
            </label>
          </div>
          <div className="provider-fields">
            <fieldset>
              <legend>{t("Input types")}</legend>
              <div className="flex gap-4">
                {(["text", "image"] as const).map((type) => (
                  <label key={type} className="flex items-center capitalize">
                    <input
                      type="checkbox"
                      name={`inputType-${type}`}
                      checked={fields.input.includes(type)}
                      onChange={(event) =>
                        setFields({
                          ...fields,
                          input: event.target.checked
                            ? [...fields.input, type]
                            : fields.input.filter((item) => item !== type),
                        })
                      }
                    />{" "}
                    {t(type === "text" ? "Text" : "Image")}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>{t("Capabilities")}</legend>
              <label className="flex items-center">
                <input
                  type="checkbox"
                  name="reasoning"
                  checked={fields.reasoning}
                  onChange={(event) => setFields({ ...fields, reasoning: event.target.checked })}
                />{" "}
                {t("Reasoning")}
              </label>
            </fieldset>
          </div>
          <details className="provider-advanced">
            <summary>{t("Thinking levels")}</summary>
            <div className="provider-thinking">
              {THINKING_LEVELS.map((level) => {
                const rule = thinking[level];
                return (
                  <div key={level}>
                    <span>{level}</span>
                    <Select
                      variant="compact"
                      minWidth={136}
                      ariaLabel={t("{level} behavior", { level })}
                      value={rule.inherited ? "inherit" : rule.enabled ? "enabled" : "disabled"}
                      options={[
                        { value: "inherit", label: t("Inherit") },
                        { value: "enabled", label: t("Enabled") },
                        { value: "disabled", label: t("Disabled") },
                      ]}
                      onChange={(value) => {
                        setFields({
                          ...fields,
                          thinkingLevels: {
                            ...thinking,
                            [level]: {
                              enabled:
                                value === "inherit"
                                  ? (model?.thinkingLevels[level].enabled ?? level === "off")
                                  : value === "enabled",
                              inherited: value === "inherit",
                              mappedTo: value === "enabled" ? rule.mappedTo : undefined,
                            },
                          },
                        });
                      }}
                    />
                    {rule.enabled && !rule.inherited && (
                      <input
                        name={`thinkingMap-${level}`}
                        value={rule.mappedTo ?? ""}
                        aria-label={t("Map {level} to", { level })}
                        placeholder={t("Mapping")}
                        onChange={(event) =>
                          setFields({
                            ...fields,
                            thinkingLevels: {
                              ...thinking,
                              [level]: { ...rule, mappedTo: event.target.value || undefined },
                            },
                          })
                        }
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </details>
        </fieldset>
        {confirm && (
          <p role="status" className="provider-diagnostics">
            {t(
              model?.isCustom
                ? "Delete this model? Assigned roles may be affected."
                : "Remove this model’s overrides? Assigned roles may be affected.",
            )}
          </p>
        )}
        <ErrorLine message={action.error || match.error} />
        <div className="provider-actions">
          {(model?.isCustom || model?.hasOverride) && (
            <button
              className="button provider-danger mr-auto"
              type="button"
              disabled={busy}
              onClick={() => {
                if (!confirm) return setConfirm(true);
                void action.run(async () => {
                  const response = await api.deleteProviderModel(provider.id, model.id);
                  invalidateModelCatalog();
                  changed(response);
                });
              }}
            >
              <Trash2 />
              {t(
                confirm ? "Confirm removal" : model.isCustom ? "Delete model" : "Revert overrides",
              )}
            </button>
          )}
          <button
            className="button"
            type="button"
            onClick={confirm ? () => setConfirm(false) : close}
          >
            {t("Cancel")}
          </button>
          <button className="primary" type="submit" disabled={busy || confirm}>
            {t(model ? "Save model" : "Add model")}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
