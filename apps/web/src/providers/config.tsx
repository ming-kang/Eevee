import {
  type AffectedModelReference,
  type ProviderCatalogResponse,
  type ProviderDetail,
  providerBaseUrlPlaceholder,
} from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { api, invalidateModelCatalog } from "../api.ts";
import { checkFields } from "../form-errors.ts";
import { FieldError, useFormAction } from "../form-fields.tsx";
import { useI18n } from "../i18n.tsx";
import {
  connectionDefaults,
  headerRows,
  parseHeaders,
  providerBaseUrlError,
  providerConfigPatch,
  repeatedVersionNote,
} from "../provider-form.ts";
import { Select } from "../select.tsx";
import { showToast } from "../toast.tsx";
import { ErrorLine } from "../ui.tsx";
import { useUnsavedForm } from "../unsaved-forms.tsx";
import { buildCompatPayload, compatDraftError, compatDraftFrom } from "./compat-draft.ts";
import { CompatEditor } from "./compat-editor.tsx";
import { ApiSelect, HeadersEditor } from "./fields.tsx";

function configDraft(config: ProviderDetail["config"]) {
  return {
    name: config?.name ?? "",
    baseUrl: config?.baseUrl ?? "",
    api: config?.api ?? "",
    authHeader: config?.authHeader,
    headers: headerRows(config?.headers),
    compat: compatDraftFrom(config?.compat),
  };
}

export function ProviderConfig({
  provider,
  catalog,
  change,
}: {
  provider: ProviderDetail;
  catalog?: ProviderCatalogResponse;
  change: (provider: ProviderDetail, roles?: AffectedModelReference[]) => void;
}) {
  const { t } = useI18n();
  const [fields, setFields] = useState(() => configDraft(provider.config));
  const [edited, setEdited] = useState(false);
  const [saved, setSaved] = useState(false);
  const form = useFormAction({ base_url_invalid: "baseUrl", base_url_required: "baseUrl" });

  const builtin = catalog?.providers.find((item) => item.id === provider.id);
  const defaults = connectionDefaults(provider, builtin);
  const isCustom = provider.kind === "custom";
  const requiresBaseUrl =
    isCustom && (provider.config?.baseUrl !== undefined || provider.models.length === 0);
  const requiresApi =
    isCustom &&
    !provider.config?.oauth &&
    (provider.config?.api !== undefined || provider.models.length === 0);
  const effectiveApi = fields.api || defaults.api || "";
  const compatFields = catalog?.compatSchemas[effectiveApi] ?? [];
  const parsed = parseHeaders(fields.headers, t, provider.config?.headers);
  const baseUrlError = providerBaseUrlError(fields.baseUrl, requiresBaseUrl, t);
  const baseUrlNote =
    baseUrlError ??
    form.issues.baseUrl ??
    repeatedVersionNote(fields.baseUrl.trim() || defaults.baseUrl, effectiveApi || undefined);
  const apiError = requiresApi && !fields.api ? t("Choose an API type.") : undefined;
  const compatError = compatDraftError(fields.compat, compatFields, t);
  const valid = !baseUrlError && !apiError && !compatError;
  const patch =
    valid && parsed.headers
      ? providerConfigPatch(
          {
            ...fields,
            headers: parsed.headers,
            compat: buildCompatPayload(fields.compat, compatFields, t),
          },
          provider.config,
        )
      : undefined;
  const dirty = !patch || Object.keys(patch).length > 0;
  useUnsavedForm(edited && dirty);

  function edit(next: Partial<typeof fields>) {
    setFields({ ...fields, ...next });
    setEdited(true);
    setSaved(false);
    form.reset();
  }

  return (
    <details className="group settings-section" open={isCustom || provider.hasConfigOverride}>
      <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
        <h4>
          <ChevronRight className="size-4 text-muted group-open:rotate-90" />{" "}
          {t("Advanced configuration")}
        </h4>
      </summary>
      <form
        {...form.props}
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!dirty || form.busy) return;
          void form.run(async () => {
            checkFields({
              baseUrl: baseUrlError,
              api: apiError,
              compat: compatError,
              ...parsed.issues,
            });
            if (!patch) return;
            const response = await api.updateProvider(provider.id, patch);
            invalidateModelCatalog();
            setFields(configDraft(response.provider.config));
            change(response.provider, response.affectedRoles);
            setEdited(false);
            setSaved(true);
            showToast("Provider saved");
          });
        }}
      >
        <fieldset className="grid gap-3" disabled={form.busy}>
          <div className="provider-fields">
            <label>
              {t("Base URL")}
              <input
                type="url"
                name="baseUrl"
                {...form.field("baseUrl", baseUrlError ?? form.issueText("baseUrl"))}
                aria-describedby={baseUrlNote ? form.errorId("baseUrl") : undefined}
                placeholder={
                  defaults.baseUrl ?? providerBaseUrlPlaceholder(effectiveApi || undefined)
                }
                value={fields.baseUrl}
                onChange={(event) => edit({ baseUrl: event.target.value })}
              />
              <FieldError id={form.errorId("baseUrl")} message={baseUrlNote} />
            </label>
            <ApiSelect
              apis={catalog?.supportedApis ?? []}
              value={fields.api}
              fallback={
                requiresApi
                  ? undefined
                  : defaults.api
                    ? `${t("Default")} · ${defaults.api}`
                    : t("Use model default")
              }
              error={form.issueText("api")}
              change={(api) => edit({ api })}
            />
            <label>
              {t("Display name")}
              <input
                name="displayName"
                value={fields.name}
                placeholder={provider.name}
                onChange={(event) => edit({ name: event.target.value })}
              />
            </label>
            <div className="field">
              <span>{t("Auth header")}</span>
              <Select
                variant="field"
                ariaLabel={t("Auth header")}
                value={fields.authHeader === undefined ? "" : String(fields.authHeader)}
                options={[
                  { value: "", label: t("Default") },
                  { value: "true", label: t("Force Bearer authorization") },
                  { value: "false", label: t("Use API authentication") },
                ]}
                onChange={(next) => edit({ authHeader: next === "" ? undefined : next === "true" })}
              />
            </div>
          </div>
          <CompatEditor
            compatFields={compatFields}
            draft={fields.compat}
            change={(compat) => edit({ compat })}
          />
          <p className="font-medium">{t("Custom headers")}</p>
          <HeadersEditor
            rows={fields.headers}
            previous={provider.config?.headers}
            change={(headers) => edit({ headers })}
          />
        </fieldset>
        <ErrorLine message={form.error} />
        <div className="settings-actions">
          {dirty ? (
            <span className="status" role="status" data-status="degraded">
              {t("Unsaved changes")}
            </span>
          ) : (
            saved && (
              <span className="status" role="status" data-status="finished">
                {t("Saved")}
              </span>
            )
          )}
          <button type="submit" className="primary" disabled={form.busy || !dirty}>
            {t("Save configuration")}
          </button>
        </div>
      </form>
    </details>
  );
}
