import {
  type AffectedModelReference,
  deepEqualJson,
  type ProviderCatalogResponse,
  type ProviderDetail,
  REDACTED_SECRET,
} from "@eevee/protocol";
import { Settings2 } from "lucide-react";
import { useState } from "react";
import { api, invalidateModelCatalog, useAction } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import {
  connectionDefaults,
  headerRows,
  headerValues,
  providerFieldPatch,
} from "../provider-form.ts";
import { Select } from "../select.tsx";
import { showToast } from "../toast.tsx";
import { ErrorLine } from "../ui.tsx";
import { buildCompatPayload, compatDraftError, compatDraftFrom } from "./compat-draft.ts";
import { CompatEditor } from "./compat-editor.tsx";
import { ApiSelect, HeadersEditor } from "./fields.tsx";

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
  const initial = {
    name: provider.config?.name ?? "",
    baseUrl: provider.config?.baseUrl ?? "",
    api: provider.config?.api ?? "",
  };
  const [fields, setFields] = useState(initial);
  const [authHeader, setAuthHeader] = useState(provider.config?.authHeader);
  const [headers, setHeaders] = useState(() => headerRows(provider.config?.headers));
  const [compat, setCompat] = useState(() => compatDraftFrom(provider.config?.compat));
  const [saved, setSaved] = useState(false);
  const defaults = connectionDefaults(provider);
  const compatFields = catalog?.compatSchemas[fields.api || defaults.api || ""] ?? [];
  const preservedRedacted = new Set(
    Object.entries(provider.config?.headers ?? {})
      .filter(([, value]) => value === REDACTED_SECRET)
      .map(([key]) => key.toLowerCase()),
  );
  const compatError = compatDraftError(compat, compatFields, t);
  let headersError: string | undefined;
  try {
    headerValues(headers, t, preservedRedacted);
  } catch (error) {
    headersError = error instanceof Error ? error.message : String(error);
  }
  const action = useAction();
  return (
    <section className="provider-card">
      <h4>
        <Settings2 /> {t("Configuration")}
      </h4>
      <form
        className="grid gap-3"
        onChange={() => setSaved(false)}
        onSubmit={(event) => {
          event.preventDefault();
          void action.run(async () => {
            const patch = providerFieldPatch(fields, initial);
            if (authHeader !== provider.config?.authHeader) patch.authHeader = authHeader ?? null;
            const nextHeaders = headerValues(headers, t, preservedRedacted);
            const previous = provider.config?.headers ?? {};
            if (
              Object.keys(nextHeaders).length !== Object.keys(previous).length ||
              Object.entries(nextHeaders).some(([key, value]) => previous[key] !== value)
            )
              patch.headers = Object.keys(nextHeaders).length ? nextHeaders : null;
            const nextCompat = buildCompatPayload(compat, compatFields, t);
            const previousCompat = provider.config?.compat ?? {};
            if (!deepEqualJson(nextCompat, previousCompat))
              patch.compat = Object.keys(nextCompat).length ? nextCompat : null;
            if (Object.keys(patch).length) {
              const response = await api.updateProvider(provider.id, patch);
              invalidateModelCatalog();
              const config = response.provider.config;
              setFields({
                name: config?.name ?? "",
                baseUrl: config?.baseUrl ?? "",
                api: config?.api ?? "",
              });
              setAuthHeader(config?.authHeader);
              setHeaders(headerRows(config?.headers));
              setCompat(compatDraftFrom(config?.compat));
              change(response.provider, response.affectedRoles);
            }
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
                placeholder={defaults.baseUrl ?? "https://api.example.com/v1"}
                value={fields.baseUrl}
                onChange={(event) => setFields({ ...fields, baseUrl: event.target.value })}
              />
            </label>
            <ApiSelect
              apis={catalog?.supportedApis ?? []}
              value={fields.api}
              fallback={defaults.api ? `${t("Default")} · ${defaults.api}` : t("Use model default")}
              change={(value) => setFields({ ...fields, api: value })}
            />
            <label>
              {t("Display name")}
              <input
                name="displayName"
                value={fields.name}
                placeholder={provider.name}
                onChange={(event) => setFields({ ...fields, name: event.target.value })}
              />
            </label>
            <div className="field">
              <span>{t("Auth header")}</span>
              <Select
                variant="field"
                ariaLabel={t("Auth header")}
                value={authHeader === undefined ? "" : String(authHeader)}
                options={[
                  { value: "", label: t("Default") },
                  { value: "true", label: t("Force Bearer authorization") },
                  { value: "false", label: t("Use API authentication") },
                ]}
                onChange={(next) => setAuthHeader(next === "" ? undefined : next === "true")}
              />
            </div>
          </div>
          {provider.connectionNote?.warning && (
            <p className="field-error" role="alert">
              {provider.connectionNote.text}
            </p>
          )}
          <CompatEditor compatFields={compatFields} draft={compat} change={setCompat} />
          <p className="font-medium">{t("Custom headers")}</p>
          <HeadersEditor rows={headers} change={setHeaders} />
          {headersError && (
            <p className="field-error" role="alert">
              {headersError}
            </p>
          )}
        </fieldset>
        <ErrorLine message={action.error} />
        <div className="provider-actions">
          {saved && (
            <span className="status" role="status" data-status="finished">
              {t("Saved")}
            </span>
          )}
          <button
            type="submit"
            className="primary"
            disabled={action.busy || compatError !== undefined || headersError !== undefined}
          >
            {t("Save configuration")}
          </button>
        </div>
      </form>
    </section>
  );
}
