import type {
  AffectedModelReference,
  ProviderCatalogResponse,
  ProviderDetail,
} from "@eevee/protocol";
import { Settings2 } from "lucide-react";
import { useState } from "react";
import { api, invalidateModelCatalog, useAction } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import {
  connectionDefaults,
  headerRows,
  headerValues,
  jsonObject,
  providerFieldPatch,
} from "../provider-form.ts";
import { Select } from "../select.tsx";
import { showToast } from "../toast.tsx";
import { ErrorLine } from "../ui.tsx";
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
  const initialCompat = provider.config?.compat
    ? JSON.stringify(provider.config.compat, null, 2)
    : "";
  const [compat, setCompat] = useState(initialCompat);
  const [saved, setSaved] = useState(false);
  const defaults = connectionDefaults(provider);
  const compatFields = catalog?.compatSchemas[fields.api || defaults.api || ""] ?? [];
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
            const nextHeaders = headerValues(headers, t);
            const previous = provider.config?.headers ?? {};
            if (
              Object.keys(nextHeaders).length !== Object.keys(previous).length ||
              Object.entries(nextHeaders).some(([key, value]) => previous[key] !== value)
            )
              patch.headers = Object.keys(nextHeaders).length ? nextHeaders : null;
            if (compat.trim() !== initialCompat)
              patch.compat = jsonObject(compat, t("Compatibility options"), t);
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
              setCompat(config?.compat ? JSON.stringify(config.compat, null, 2) : "");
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
          </div>
          <details className="provider-advanced">
            <summary>{t("Advanced options")}</summary>
            <div className="provider-fields">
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
            <label>
              {t("Compatibility options (JSON)")}
              <textarea
                name="compatOptions"
                className="font-mono"
                rows={3}
                value={compat}
                placeholder="{}"
                onChange={(event) => setCompat(event.target.value)}
              />
            </label>
            {compatFields.length > 0 && (
              <p className="text-xs text-muted">{compatFields.map(({ key }) => key).join(", ")}</p>
            )}
            <p className="font-medium">{t("Custom headers")}</p>
            <HeadersEditor rows={headers} change={setHeaders} />
          </details>
        </fieldset>
        {provider.connectionNote && (
          <p className="text-xs text-muted">{provider.connectionNote.text}</p>
        )}
        <ErrorLine message={action.error} />
        <div className="provider-actions">
          {saved && (
            <span className="status" role="status" data-status="finished">
              {t("Saved")}
            </span>
          )}
          <button type="submit" className="primary" disabled={action.busy}>
            {t("Save configuration")}
          </button>
        </div>
      </form>
    </section>
  );
}
