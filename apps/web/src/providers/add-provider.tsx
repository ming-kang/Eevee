import type {
  ProbeProviderResponse,
  ProviderCatalogResponse,
  ProviderDetail,
} from "@eevee/protocol";
import { ScanSearch } from "lucide-react";
import { useRef, useState } from "react";
import { api, useAction } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import { headerRows, headerValues } from "../provider-form.ts";
import { Select } from "../select.tsx";
import { Dialog, ErrorLine } from "../ui.tsx";
import { type DiscoveredModels, Discovery } from "./discovery.tsx";
import { ApiSelect, HeadersEditor, SecretInput } from "./fields.tsx";
import { providerPresetForUrl, providerSlug, providerSlugFromUrl } from "./provider-presets.ts";

export function AddProvider({
  catalog,
  close,
  added,
}: {
  catalog?: ProviderCatalogResponse;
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
          <Custom catalog={catalog} added={added} />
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
            <span className="status">{t("{count} models", { count: provider.modelCount })}</span>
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
  added,
}: {
  catalog?: ProviderCatalogResponse;
  added: (provider: ProviderDetail) => void;
}) {
  const { t } = useI18n();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiType, setApiType] = useState("");
  const [key, setKey] = useState("");
  const [authHeader, setAuthHeader] = useState(false);
  const [headers, setHeaders] = useState(headerRows);
  const [result, setResult] = useState<ProbeProviderResponse>();
  const [selected, setSelected] = useState<DiscoveredModels>([]);
  const idTouched = useRef(false);
  const nameTouched = useRef(false);
  const apiTouched = useRef(false);
  const presetSlug = useRef("");
  const action = useAction();
  const probe = useAction();
  function connection() {
    if (!baseUrl.trim()) throw new Error(t("Base URL is required."));
    if (!URL.canParse(baseUrl.trim())) throw new Error(t("Enter a valid base URL."));
    return {
      baseUrl: baseUrl.trim(),
      api: apiType,
      apiKey: key.trim() || undefined,
      authHeader: authHeader || undefined,
      headers: headerValues(headers, t),
    };
  }
  function applyPreset(url: string) {
    const preset = providerPresetForUrl(url, catalog?.supportedApis ?? []);
    if (!preset) {
      presetSlug.current = "";
      return;
    }
    if (!nameTouched.current && !name.trim()) setName(preset.name);
    if (preset.api && !apiTouched.current) setApiType(preset.api);
    if (!idTouched.current && (!id.trim() || id === presetSlug.current)) setId(preset.slug);
    presetSlug.current = preset.slug;
  }
  function resetProbe() {
    setResult(undefined);
    setSelected([]);
  }
  const detectedPreset = providerPresetForUrl(baseUrl, catalog?.supportedApis ?? []);
  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(async () => {
          const resolvedId =
            id.trim() ||
            providerSlug(name) ||
            providerSlugFromUrl(baseUrl) ||
            providerPresetForUrl(baseUrl)?.slug ||
            "";
          if (!resolvedId) throw new Error(t("Provider ID is required."));
          const response = await api.createProvider({
            ...connection(),
            id: resolvedId,
            name: name.trim() || undefined,
            models: selected.map(
              ({ id: modelId, name: modelName, contextWindow, maxTokens, input, reasoning }) => ({
                id: modelId,
                name: modelName,
                contextWindow,
                maxTokens,
                input,
                reasoning,
              }),
            ),
          });
          added(response.provider);
        });
      }}
    >
      <fieldset className="grid gap-3" disabled={action.busy || probe.busy} onChange={resetProbe}>
        <div className="provider-fields">
          <label>
            {t("Provider ID")}
            <input
              name="providerId"
              value={id}
              required
              placeholder="example-provider"
              onChange={(event) => {
                idTouched.current = true;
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
                nameTouched.current = true;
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
              value={baseUrl}
              placeholder="https://api.example.com/v1"
              onChange={(event) => {
                setBaseUrl(event.target.value);
                applyPreset(event.target.value);
              }}
            />
          </label>
          {detectedPreset && (
            <p className="provider-preset-note" role="status">
              {t("Detected provider: {name}", { name: detectedPreset.name })}
            </p>
          )}
          <ApiSelect
            apis={catalog?.supportedApis ?? []}
            value={apiType}
            change={(next) => {
              apiTouched.current = true;
              setApiType(next);
              resetProbe();
            }}
          />
        </div>
        <div className="grid gap-1.5">
          <p className="font-medium">{t("API key")}</p>
          <SecretInput value={key} change={setKey} placeholder={t("Optional")} />
        </div>
        <details className="provider-advanced">
          <summary>{t("Advanced options")}</summary>
          <label className="flex items-center">
            <input
              type="checkbox"
              name="authHeader"
              checked={authHeader}
              onChange={(event) => setAuthHeader(event.target.checked)}
            />{" "}
            {t("Send authorization header")}
          </label>
          <p className="font-medium">{t("Custom headers")}</p>
          <HeadersEditor
            rows={headers}
            change={(rows) => {
              setHeaders(rows);
              resetProbe();
            }}
          />
        </details>
      </fieldset>
      <ErrorLine message={probe.error || action.error} />
      {result && <Discovery result={result} selected={selected} change={setSelected} />}
      <div className="provider-actions">
        <button
          type="button"
          className="button"
          disabled={!baseUrl.trim() || !apiType || action.busy || probe.busy}
          onClick={() => {
            void probe.run(async () => {
              resetProbe();
              setResult(await api.probeDraftProvider(connection()));
            });
          }}
        >
          <ScanSearch /> {t(probe.busy ? "Probing…" : "Probe draft")}
        </button>
        <button type="submit" className="primary" disabled={!apiType || action.busy || probe.busy}>
          {t("Add provider")}
          {selected.length > 0 && ` + ${t("{count} models", { count: selected.length })}`}
        </button>
      </div>
    </form>
  );
}
