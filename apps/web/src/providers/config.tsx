import {
  type AffectedModelReference,
  describeProviderConnectionNote,
  type ProviderCatalogResponse,
  type ProviderDetail,
  providerBaseUrlPlaceholder,
} from "@eevee/protocol";
import { useState } from "react";
import { api, invalidateModelCatalog, useAction } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import {
  connectionDefaults,
  headerRows,
  parseHeaders,
  providerBaseUrlError,
  providerConfigPatch,
} from "../provider-form.ts";
import { Select } from "../select.tsx";
import { showToast } from "../toast.tsx";
import { ErrorLine } from "../ui.tsx";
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
  const [saved, setSaved] = useState(false);
  const action = useAction();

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
  const connectionNote = describeProviderConnectionNote(
    fields.baseUrl.trim() || defaults.baseUrl,
    effectiveApi || undefined,
  );
  const valid =
    !baseUrlError &&
    (!requiresApi || !!fields.api) &&
    !compatDraftError(fields.compat, compatFields, t);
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

  function edit(next: Partial<typeof fields>) {
    setFields({ ...fields, ...next });
    setSaved(false);
    action.clear();
  }

  return (
    <section className="settings-section">
      <h4>{t("Configuration")}</h4>
      <form
        className="grid gap-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!patch || !dirty || action.busy) return;
          void action.run(async () => {
            const response = await api.updateProvider(provider.id, patch);
            invalidateModelCatalog();
            setFields(configDraft(response.provider.config));
            change(response.provider, response.affectedRoles);
            setSaved(true);
            showToast("Provider saved");
          });
        }}
      >
        <fieldset className="grid gap-3" disabled={action.busy}>
          <div className="provider-fields">
            <label>
              {t("Base URL")}
              <input
                type="url"
                name="baseUrl"
                aria-invalid={baseUrlError !== undefined || undefined}
                placeholder={
                  defaults.baseUrl ?? providerBaseUrlPlaceholder(effectiveApi || undefined)
                }
                value={fields.baseUrl}
                onChange={(event) => edit({ baseUrl: event.target.value })}
              />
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
          {(baseUrlError || connectionNote?.warning) && (
            <p className="field-error" role="alert">
              {baseUrlError ?? connectionNote?.text}
            </p>
          )}
          <CompatEditor
            compatFields={compatFields}
            draft={fields.compat}
            change={(compat) => edit({ compat })}
          />
          <p className="font-medium">{t("Custom headers")}</p>
          <HeadersEditor rows={fields.headers} change={(headers) => edit({ headers })} />
          {parsed.error && (
            <p className="field-error" role="alert">
              {parsed.error}
            </p>
          )}
        </fieldset>
        <ErrorLine message={action.error} />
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
          <button type="submit" className="primary" disabled={action.busy || !dirty || !patch}>
            {t("Save configuration")}
          </button>
        </div>
      </form>
    </section>
  );
}
