import {
  type BuiltinModelCandidate,
  type ModelDetail,
  type ProviderCatalogResponse,
  type ProviderDetail,
  providerBaseUrlPlaceholder,
} from "@eevee/protocol";
import { Plus, ScanSearch, Trash2, X } from "lucide-react";
import { useState } from "react";
import { api, invalidateModelCatalog, useAction } from "../api.ts";
import { ProblemError } from "../error-messages.ts";
import { checkFields } from "../form-errors.ts";
import { FieldError, useFormAction } from "../form-fields.tsx";
import { useI18n } from "../i18n.tsx";
import { isJsonObject, parseHeaders, providerBaseUrlError } from "../provider-form.ts";
import { showToast } from "../toast.tsx";
import { Dialog, ErrorLine } from "../ui.tsx";
import { compatDraftError } from "./compat-draft.ts";
import { CompatEditor } from "./compat-editor.tsx";
import { ApiSelect, HeadersEditor } from "./fields.tsx";
import {
  emptyThinkingLevels,
  inheritedCompat,
  matchModelFields,
  modelFields,
  modelPatch,
  modelProviderDefaults,
} from "./model-form.ts";
import { ThinkingLevelChips } from "./thinking-chips.tsx";

type ProviderChange = (response: Awaited<ReturnType<typeof api.createProviderModel>>) => void;

const ADVANCED_JSON_FIELDS = [
  "samplingParams",
  "samplingParamsByThinkingLevel",
  "promptCache",
  "inputLimits",
] as const;

const ADVANCED_LABELS = {
  samplingParams: "Sampling params (JSON)",
  samplingParamsByThinkingLevel: "Sampling params by thinking level (JSON)",
  promptCache: "Prompt cache (JSON)",
  inputLimits: "Input limits (JSON)",
} as const;

export function ModelEditor({
  provider,
  catalog,
  model,
  close,
  changed,
}: {
  provider: ProviderDetail;
  catalog?: ProviderCatalogResponse;
  model?: ModelDetail;
  close: () => void;
  changed: ProviderChange;
}) {
  const { t } = useI18n();
  const [fields, setFields] = useState(() => modelFields(model, provider));
  const [openAdvanced, setOpenAdvanced] = useState<(typeof ADVANCED_JSON_FIELDS)[number][]>([]);
  const [matchQuery, setMatchQuery] = useState("");
  const [candidates, setCandidates] = useState<BuiltinModelCandidate[]>();
  const [confirm, setConfirm] = useState(false);
  const form = useFormAction({
    model_exists: "modelId",
    base_url_invalid: "baseUrl",
    base_url_required: "baseUrl",
  });
  const match = useAction();
  const busy = form.busy || match.busy;
  const isCustom = !model || model.isCustom;
  const thinking = fields.thinkingLevels ?? emptyThinkingLevels();
  const query = matchQuery.trim() || fields.id.trim();
  const defaults = modelProviderDefaults(provider, model);
  const effectiveApi = fields.api.trim() || defaults.api || model?.api || "";
  const compatFields = catalog?.compatSchemas[effectiveApi] ?? [];
  const activeAdvanced = ADVANCED_JSON_FIELDS.filter(
    (key) => fields.advanced[key].trim() || openAdvanced.includes(key),
  );
  const availableAdvanced = ADVANCED_JSON_FIELDS.filter(
    (key) => !fields.advanced[key].trim() && !openAdvanced.includes(key),
  );
  const baseUrlError =
    (isCustom
      ? providerBaseUrlError(fields.baseUrl, model !== undefined && !defaults.baseUrl, t)
      : undefined) ?? form.issues.baseUrl;
  const compatError = compatDraftError(fields.compat, compatFields, t);
  const advancedError = (key: (typeof ADVANCED_JSON_FIELDS)[number]) =>
    fields.advanced[key].trim() && !isJsonObject(fields.advanced[key])
      ? t("{label} must be a JSON object.", { label: t(ADVANCED_LABELS[key]) })
      : undefined;
  return (
    <Dialog
      title={model ? t("Edit {name}", { name: model.name }) : t("Add model")}
      className="provider-modal"
      onClose={close}
    >
      <form
        {...form.props}
        className="provider-modal-body"
        onSubmit={(event) => {
          event.preventDefault();
          void form.run(async () => {
            checkFields({
              modelId: fields.id.trim() ? undefined : t("Model ID is required."),
              api:
                isCustom && !defaults.api && !fields.api.trim()
                  ? t("Choose an API type.")
                  : undefined,
              baseUrl: isCustom
                ? providerBaseUrlError(fields.baseUrl, !defaults.baseUrl, t)
                : undefined,
              compat: compatError,
              ...parseHeaders(fields.headers, t, model?.headers).issues,
              ...Object.fromEntries(activeAdvanced.map((key) => [key, advancedError(key)])),
            });
            const input = modelPatch(fields, model, { provider, compatFields, t });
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
                {...form.field("modelId")}
                value={fields.id}
                readOnly={!!model}
                required
                onChange={(event) => {
                  setFields({ ...fields, id: event.target.value });
                  setCandidates(undefined);
                }}
              />
              <FieldError id={form.errorId("modelId")} message={form.issues.modelId} />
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
                    if (!anchor)
                      throw new ProblemError({ text: "No catalog models available to match." });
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
            <ErrorLine message={match.error} />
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
          {isCustom && (
            <div className="provider-fields">
              <ApiSelect
                apis={catalog?.supportedApis ?? []}
                value={fields.api}
                fallback={defaults.api ? t("Inherit: {value}", { value: defaults.api }) : undefined}
                error={form.issueText("api")}
                change={(value) => {
                  setFields({ ...fields, api: value });
                  form.clear("api");
                }}
              />
              <label>
                {t("Base URL")}
                <input
                  name="modelBaseUrl"
                  {...form.field("baseUrl", baseUrlError)}
                  value={fields.baseUrl}
                  placeholder={
                    defaults.baseUrl
                      ? t("Inherit: {value}", { value: defaults.baseUrl })
                      : providerBaseUrlPlaceholder(effectiveApi || undefined)
                  }
                  onChange={(event) => setFields({ ...fields, baseUrl: event.target.value })}
                />
                <FieldError id={form.errorId("baseUrl")} message={baseUrlError} />
              </label>
            </div>
          )}
          <div className="provider-fields">
            <label>
              {t("Context window")}
              <input
                type="number"
                name="contextWindow"
                {...form.field("contextWindow")}
                min="1"
                step="1"
                value={fields.contextWindow}
                placeholder="200000"
                onChange={(event) => setFields({ ...fields, contextWindow: event.target.value })}
              />
              <FieldError id={form.errorId("contextWindow")} message={form.issues.contextWindow} />
            </label>
            <label>
              {t("Max output tokens")}
              <input
                type="number"
                name="maxTokens"
                {...form.field("maxTokens")}
                min="1"
                step="1"
                value={fields.maxTokens}
                placeholder="64000"
                onChange={(event) => setFields({ ...fields, maxTokens: event.target.value })}
              />
              <FieldError id={form.errorId("maxTokens")} message={form.issues.maxTokens} />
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
                      {...form.field("input")}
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
              <FieldError id={form.errorId("input")} message={form.issues.input} />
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
          <div className="field">
            <span>{t("Cost per 1M tokens")}</span>
            <div className="provider-cost">
              {(
                [
                  ["input", t("Input")],
                  ["output", t("Output")],
                  ["cacheRead", t("Cache read")],
                  ["cacheWrite", t("Cache write")],
                  ["imageOutput", t("Image output")],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  <span className="provider-cost-label">{label}</span>
                  <input
                    type="number"
                    name={`cost-${key}`}
                    {...form.field(`cost-${key}`)}
                    min="0"
                    step="any"
                    value={fields.cost[key]}
                    aria-label={label}
                    placeholder="0"
                    onChange={(event) =>
                      setFields({
                        ...fields,
                        cost: { ...fields.cost, [key]: event.target.value },
                      })
                    }
                  />
                  <FieldError
                    id={form.errorId(`cost-${key}`)}
                    message={form.issues[`cost-${key}`]}
                  />
                </label>
              ))}
            </div>
          </div>
          {fields.reasoning && (
            <div className="field">
              <span>{t("Thinking levels")}</span>
              <ThinkingLevelChips
                value={thinking}
                change={(next) => setFields({ ...fields, thinkingLevels: next })}
              />
            </div>
          )}
          <CompatEditor
            compatFields={compatFields}
            draft={fields.compat}
            inherited={inheritedCompat(model, provider)}
            change={(next) => setFields({ ...fields, compat: next })}
          />
          <div className="field">
            <span>{t("Custom headers")}</span>
            <HeadersEditor
              rows={fields.headers}
              previous={model?.headers}
              change={(rows) => setFields({ ...fields, headers: rows })}
            />
          </div>
          {activeAdvanced.map((key) => {
            const error = advancedError(key);
            return (
              <div className="field" key={key}>
                <div className="compat-head">
                  <span className="field-label">{t(ADVANCED_LABELS[key])}</span>
                  <button
                    type="button"
                    className="icon compat-remove"
                    aria-label={t("Remove {key}", { key: t(ADVANCED_LABELS[key]) })}
                    title={t("Remove {key}", { key: t(ADVANCED_LABELS[key]) })}
                    onClick={() => {
                      setFields({ ...fields, advanced: { ...fields.advanced, [key]: "" } });
                      setOpenAdvanced(openAdvanced.filter((item) => item !== key));
                    }}
                  >
                    <X />
                  </button>
                </div>
                <textarea
                  name={key}
                  className="font-mono"
                  rows={3}
                  aria-label={t(ADVANCED_LABELS[key])}
                  {...form.field(key, error)}
                  value={fields.advanced[key]}
                  placeholder="{}"
                  onChange={(event) =>
                    setFields({
                      ...fields,
                      advanced: { ...fields.advanced, [key]: event.target.value },
                    })
                  }
                />
                <FieldError id={form.errorId(key)} message={error} />
              </div>
            );
          })}
          {availableAdvanced.length > 0 && (
            <div className="provider-add-row">
              {availableAdvanced.map((key) => (
                <button
                  type="button"
                  className="button"
                  key={key}
                  onClick={() => setOpenAdvanced([...openAdvanced, key])}
                >
                  <Plus /> {t(ADVANCED_LABELS[key])}
                </button>
              ))}
            </div>
          )}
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
        <ErrorLine message={form.error} />
        <div className="settings-actions">
          {(model?.isCustom || model?.hasOverride) && (
            <button
              className="button danger mr-auto"
              type="button"
              disabled={busy}
              onClick={() => {
                if (!confirm) return setConfirm(true);
                void form.run(async () => {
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
