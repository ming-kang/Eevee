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
import { checkFields } from "../form-errors.ts";
import { FieldError, useFormAction } from "../form-fields.tsx";
import { useI18n } from "../i18n.tsx";
import { headerRows, parseHeaders, providerBaseUrlError } from "../provider-form.ts";
import { Select } from "../select.tsx";
import { Dialog, ErrorLine } from "../ui.tsx";
import { type DiscoveredModels, Discovery } from "./discovery.tsx";
import { ApiSelect, HeadersEditor, SecretInput } from "./fields.tsx";
import { providerPresetForUrl, providerSlug, providerSlugFromUrl } from "./provider-presets.ts";

type AddProviderProps = {
  catalog?: ProviderCatalogResponse;
  taken: ReadonlySet<string>;
  added: (provider: ProviderDetail) => void;
  error?: string;
};

export function AddProviderDialog({ close, ...props }: AddProviderProps & { close: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog title={t("Add provider")} className="provider-modal" onClose={close}>
      <AddProvider {...props} />
    </Dialog>
  );
}

export function AddProvider({ catalog, taken, added, error }: AddProviderProps) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"builtin" | "custom">("builtin");
  return (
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
      <ErrorLine message={error} />
      {mode === "builtin" ? (
        <Builtin catalog={catalog} added={added} />
      ) : (
        <Custom catalog={catalog} taken={taken} added={added} />
      )}
    </div>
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
  const form = useFormAction();
  const candidates = [...(catalog?.providers ?? [])].sort(
    (a, b) => Number(a.configured) - Number(b.configured) || a.name.localeCompare(b.name),
  );
  const provider = candidates.find((item) => item.id === id);
  return (
    <form
      {...form.props}
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (form.busy) return;
        void form.run(async () => {
          checkFields({ provider: provider ? undefined : t("Choose a provider.") });
          if (key.trim()) await api.setProviderApiKey(id, { key: key.trim() });
          added((await api.getProviderDetail(id)).provider);
        });
      }}
    >
      <div className="field" data-autofocus data-invalid={form.issues.provider ? true : undefined}>
        <span>{t("Provider")}</span>
        <Select
          variant="field"
          searchable
          searchPlaceholder={t("Search providers")}
          ariaLabel={[t("Provider"), form.issues.provider].filter(Boolean).join(" · ")}
          placeholder={t("Choose a provider")}
          disabled={form.busy}
          value={id}
          options={candidates.map((item) => ({
            value: item.id,
            label: item.name,
            ...(item.configured ? { hint: t("Configured") } : {}),
          }))}
          onChange={(next) => {
            setId(next);
            setKey("");
            form.reset();
          }}
        />
        <FieldError message={form.issues.provider} />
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
      <ErrorLine message={form.error} />
      <button type="submit" className="primary justify-self-end" disabled={form.busy}>
        {t(provider && !key.trim() ? "Open provider" : "Add provider")}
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
  const form = useFormAction();
  const probe = useAction();
  const preset = providerPresetForUrl(baseUrl, catalog?.supportedApis, taken);
  const name = customName ?? preset?.name ?? "";
  const id = customId ?? preset?.slug ?? "";
  const apiType = customApi ?? preset?.api ?? "";
  const resolvedId = id.trim() || providerSlug(name) || providerSlugFromUrl(baseUrl);
  const duplicate = taken.has(resolvedId) ? t("Provider ID is already in use.") : undefined;
  const urlError = providerBaseUrlError(baseUrl, false, t);
  const connectionNote = describeProviderConnectionNote(baseUrl.trim(), apiType);
  const urlNote =
    urlError ?? form.issues.baseUrl ?? (connectionNote?.warning ? connectionNote.text : undefined);
  const parsed = parseHeaders(headers, t);
  const busy = form.busy || probe.busy;
  const connectionIssues = {
    baseUrl: providerBaseUrlError(baseUrl, true, t),
    api: apiType ? undefined : t("Choose an API type."),
    ...parsed.issues,
  };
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
    form.reset();
    probe.clear();
  }
  return (
    <form
      {...form.props}
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        void form.run(async () => {
          checkFields({
            ...connectionIssues,
            id:
              duplicate ??
              (resolvedId || !baseUrl.trim() ? undefined : t("Provider ID is required.")),
          });
          if (!connection) return;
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
            {t("Base URL")}
            <input
              type="url"
              name="baseUrl"
              required
              {...form.field("baseUrl", urlError ?? form.issues.baseUrl)}
              aria-describedby={urlNote ? form.errorId("baseUrl") : undefined}
              value={baseUrl}
              placeholder={providerBaseUrlPlaceholder(apiType || undefined)}
              onChange={(event) => {
                setBaseUrl(event.target.value);
                resetProbe();
              }}
            />
            <FieldError id={form.errorId("baseUrl")} message={urlNote} />
          </label>
          <ApiSelect
            apis={catalog?.supportedApis ?? []}
            value={apiType}
            error={form.issues.api}
            change={(next) => {
              setApiType(next);
              resetProbe();
            }}
          />
          <label>
            {t("Provider ID")}
            <input
              name="providerId"
              value={id}
              {...form.field("id", duplicate ?? form.issues.id)}
              placeholder={resolvedId || "example-provider"}
              onChange={(event) => {
                setId(event.target.value);
              }}
            />
            <FieldError id={form.errorId("id")} message={duplicate ?? form.issues.id} />
          </label>
          <label>
            {t("Display name")}
            <input
              name="displayName"
              value={name}
              placeholder={t("Provider name")}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </label>
        </div>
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
        </details>
      </fieldset>
      <ErrorLine message={probe.error || form.error} />
      {result && <Discovery result={result} selected={selected} change={setSelected} />}
      <div className="settings-actions">
        <button
          type="button"
          className="button"
          disabled={form.busy}
          aria-disabled={probe.busy || undefined}
          onClick={() => {
            if (busy) return;
            if (!connection) {
              void form.run(async () => checkFields(connectionIssues));
              return;
            }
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
        <button type="submit" className="primary" disabled={busy}>
          {t("Add provider")}
          {selected.length > 0 &&
            ` + ${selected.length === 1 ? t("1 model") : t("{count} models", { count: selected.length })}`}
        </button>
      </div>
    </form>
  );
}
