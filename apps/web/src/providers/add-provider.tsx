import {
  describeProviderConnectionNote,
  type ProbeProviderResponse,
  type ProviderCatalogResponse,
  type ProviderDetail,
  providerBaseUrlPlaceholder,
} from "@eevee/protocol";
import { ScanSearch } from "lucide-react";
import { useState } from "react";
import { api, useAction } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import { headerRows, parseHeaders, providerBaseUrlError } from "../provider-form.ts";
import { Select } from "../select.tsx";
import { Dialog, ErrorLine } from "../ui.tsx";
import { type DiscoveredModels, Discovery } from "./discovery.tsx";
import { ApiSelect, HeadersEditor, SecretInput } from "./fields.tsx";
import { providerPresetForUrl, providerSlug, providerSlugFromUrl } from "./provider-presets.ts";

export function AddProvider({
  catalog,
  taken,
  close,
  added,
}: {
  catalog?: ProviderCatalogResponse;
  taken: ReadonlySet<string>;
  close: () => void;
  added: (provider: ProviderDetail) => void;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"builtin" | "custom">("builtin");
  return (
    <Dialog title={t("Add provider")} className="provider-modal" onClose={close}>
      <div className="provider-modal-body">
        <fieldset className="segments provider-mode" aria-label={t("Provider source")}>
          <button
            className="tab"
            type="button"
            aria-pressed={mode === "builtin"}
            onClick={() => setMode("builtin")}
          >
            {t("Built-in")}
          </button>
          <button
            className="tab"
            type="button"
            aria-pressed={mode === "custom"}
            onClick={() => setMode("custom")}
          >
            {t("Custom")}
          </button>
        </fieldset>
        {mode === "builtin" ? (
          <Builtin catalog={catalog} added={added} />
        ) : (
          <Custom catalog={catalog} taken={taken} added={added} />
        )}
      </div>
    </Dialog>
  );
}

function Builtin({
  catalog,
  added,
}: {
  catalog?: ProviderCatalogResponse;
  added: (provider: ProviderDetail) => void;
}) {
  const { t } = useI18n();
  const [id, setId] = useState("");
  const [key, setKey] = useState("");
  const action = useAction();
  const candidates = [...(catalog?.providers ?? [])].sort(
    (a, b) => Number(a.configured) - Number(b.configured) || a.name.localeCompare(b.name),
  );
  const provider = candidates.find((item) => item.id === id);
  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!provider) return;
        void action.run(async () => {
          if (key.trim()) await api.setProviderApiKey(id, { key: key.trim() });
          added((await api.getProviderDetail(id)).provider);
        });
      }}
    >
      <div className="field">
        <span>{t("Provider")}</span>
        <Select
          variant="field"
          searchable
          searchPlaceholder={t("Search providers")}
          ariaLabel={t("Provider")}
          placeholder={t("Select from catalog")}
          disabled={action.busy}
          value={id}
          options={candidates.map((item) => ({
            value: item.id,
            label: item.name,
            ...(item.configured ? { hint: t("Configured") } : {}),
          }))}
          onChange={(next) => {
            setId(next);
            setKey("");
          }}
        />
      </div>
      {provider && (
        <>
          <div className="flex flex-wrap gap-2">
            <span className="status">
              {provider.modelCount === 1
                ? t("1 model")
                : t("{count} models", { count: provider.modelCount })}
            </span>
            {provider.apis.map((apiType) => (
              <span className="status" key={apiType}>
                {apiType}
              </span>
            ))}
          </div>
          {provider.authMethods.apiKey && (
            <div className="grid gap-1.5">
              <p className="font-medium">{t("API key")}</p>
              <SecretInput key={id} value={key} change={setKey} placeholder={t("Optional")} />
            </div>
          )}
        </>
      )}
      <ErrorLine message={action.error} />
      <button
        type="submit"
        className="primary justify-self-end"
        disabled={!provider || action.busy}
      >
        {t(key.trim() ? "Save and open" : "Open provider")}
      </button>
    </form>
  );
}

function Custom({
  catalog,
  taken,
  added,
}: {
  catalog?: ProviderCatalogResponse;
  taken: ReadonlySet<string>;
  added: (provider: ProviderDetail) => void;
}) {
  const { t } = useI18n();
  const [baseUrl, setBaseUrl] = useState("");
  const [customId, setId] = useState<string>();
  const [customName, setName] = useState<string>();
  const [customApi, setApiType] = useState<string>();
  const [key, setKey] = useState("");
  const [authHeader, setAuthHeader] = useState(false);
  const [headers, setHeaders] = useState(headerRows);
  const [result, setResult] = useState<ProbeProviderResponse>();
  const [selected, setSelected] = useState<DiscoveredModels>([]);
  const action = useAction();
  const probe = useAction();
  const preset = providerPresetForUrl(baseUrl, catalog?.supportedApis, taken);
  const name = customName ?? preset?.name ?? "";
  const id = customId ?? preset?.slug ?? "";
  const apiType = customApi ?? preset?.api ?? "";
  const resolvedId = id.trim() || providerSlug(name) || providerSlugFromUrl(baseUrl);
  const duplicate = taken.has(resolvedId);
  const urlError = providerBaseUrlError(baseUrl, false, t);
  const connectionNote = describeProviderConnectionNote(baseUrl.trim(), apiType);
  const parsed = parseHeaders(headers, t);
  const busy = action.busy || probe.busy;
  const connection =
    baseUrl.trim() && apiType && !urlError && parsed.headers
      ? {
          baseUrl: baseUrl.trim(),
          api: apiType,
          authHeader: authHeader || undefined,
          headers: parsed.headers,
        }
      : undefined;

  function resetProbe() {
    setResult(undefined);
    setSelected([]);
    action.clear();
    probe.clear();
  }
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!connection || busy || duplicate) return;
        void action.run(async () => {
          if (!resolvedId) throw new Error(t("Provider ID is required."));
          const response = await api.createProvider({
            ...connection,
            id: resolvedId,
            name: name.trim() || undefined,
            credential: key.trim() ? { key: key.trim() } : undefined,
            models: selected,
          });
          added(response.provider);
        });
      }}
    >
      <fieldset className="grid gap-3" disabled={busy}>
        <div className="provider-fields">
          <label>
            {t("Provider ID")}
            <input
              name="providerId"
              value={id}
              aria-invalid={duplicate || undefined}
              required
              placeholder="example-provider"
              onChange={(event) => {
                action.clear();
                setId(event.target.value);
              }}
            />
          </label>
          <label>
            {t("Display name")}
            <input
              name="displayName"
              value={name}
              placeholder={t("Provider name")}
              onChange={(event) => {
                action.clear();
                setName(event.target.value);
              }}
            />
          </label>
          <label>
            {t("Base URL")}
            <input
              type="url"
              name="baseUrl"
              required
              aria-invalid={urlError !== undefined || undefined}
              value={baseUrl}
              placeholder={providerBaseUrlPlaceholder(apiType || undefined)}
              onChange={(event) => {
                setBaseUrl(event.target.value);
                resetProbe();
              }}
            />
          </label>
          <ApiSelect
            apis={catalog?.supportedApis ?? []}
            value={apiType}
            change={(next) => {
              setApiType(next);
              resetProbe();
            }}
          />
        </div>
        {duplicate && (
          <p className="field-error" role="alert">
            {t("Provider ID is already in use.")}
          </p>
        )}
        {(urlError || connectionNote?.warning) && (
          <p className="field-error" role="alert">
            {urlError ?? connectionNote?.text}
          </p>
        )}
        <div className="grid gap-1.5">
          <p className="font-medium">{t("API key")}</p>
          <SecretInput
            value={key}
            change={(value) => {
              setKey(value);
              resetProbe();
            }}
            placeholder={t("Optional")}
          />
        </div>
        <details className="provider-advanced">
          <summary>{t("Advanced options")}</summary>
          <label className="settings-switch">
            {t("Send authorization header")}
            <input
              type="checkbox"
              role="switch"
              aria-checked={authHeader}
              className="switch"
              name="authHeader"
              checked={authHeader}
              onChange={(event) => {
                setAuthHeader(event.target.checked);
                resetProbe();
              }}
            />
          </label>
          <p className="font-medium">{t("Custom headers")}</p>
          <HeadersEditor
            rows={headers}
            change={(rows) => {
              setHeaders(rows);
              resetProbe();
            }}
          />
          {parsed.error && (
            <p className="field-error" role="alert">
              {parsed.error}
            </p>
          )}
        </details>
      </fieldset>
      <ErrorLine message={probe.error || action.error} />
      {result && <Discovery result={result} selected={selected} change={setSelected} />}
      <div className="settings-actions">
        <button
          type="button"
          className="button"
          disabled={!connection || busy}
          onClick={() => {
            if (!connection) return;
            void probe.run(async () => {
              resetProbe();
              setResult(
                await api.probeDraftProvider({ ...connection, apiKey: key.trim() || undefined }),
              );
            });
          }}
        >
          <ScanSearch /> {t(probe.busy ? "Probing…" : "Probe draft")}
        </button>
        <button type="submit" className="primary" disabled={!connection || busy || duplicate}>
          {t("Add provider")}
          {selected.length > 0 &&
            ` + ${selected.length === 1 ? t("1 model") : t("{count} models", { count: selected.length })}`}
        </button>
      </div>
    </form>
  );
}
