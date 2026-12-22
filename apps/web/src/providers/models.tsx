import type {
  AffectedModelReference,
  ModelDetail,
  ProviderCatalogResponse,
  ProviderDetail,
  SmokeTestModelResponse,
} from "@eevee/protocol";
import { FlaskConical, Pencil, Plus, ScanSearch, Search } from "lucide-react";
import { useCallback, useState } from "react";
import { api, invalidateModelCatalog, useAction, useQuery } from "../api.ts";
import type { Problem } from "../error-messages.ts";
import { useI18n } from "../i18n.tsx";
import { SEARCH_THRESHOLD } from "../provider-form.ts";
import { failureLabels } from "../run-feedback.ts";
import { showToast } from "../toast.tsx";
import { Dialog, Empty, ErrorLine } from "../ui.tsx";
import { type DiscoveredModels, Discovery } from "./discovery.tsx";
import { ApiSelect } from "./fields.tsx";
import { ModelEditor } from "./model-editor.tsx";
import { formatContextWindow } from "./model-form.ts";

type Change = (provider: ProviderDetail, roles?: AffectedModelReference[]) => void;

function ProbeModels({
  provider,
  apis,
  close,
  change,
}: {
  provider: ProviderDetail;
  apis: string[];
  close: () => void;
  change: Change;
}) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const [apiType, setApiType] = useState("");
  const ready = !!(provider.api || apiType);
  const [selected, setSelected] = useState<DiscoveredModels>([]);
  const load = useCallback(
    (signal: AbortSignal) => api.probeProvider(provider.id, { api: apiType || undefined }, signal),
    [provider.id, apiType],
  );
  const { data, error } = useQuery(load, revision, ready);
  const action = useAction();
  return (
    <Dialog title={t("Probe & import models")} className="provider-modal" onClose={close}>
      <div className="provider-modal-body">
        <div className="flex items-center justify-between gap-2">
          <strong>{provider.name}</strong>
          <button
            className="button"
            type="button"
            disabled={action.busy || (!data && !error)}
            onClick={() => {
              setSelected([]);
              setRevision((value) => value + 1);
            }}
          >
            <ScanSearch /> {t("Probe again")}
          </button>
        </div>
        {!provider.api && (
          <ApiSelect
            apis={apis}
            value={apiType}
            change={(next) => {
              setApiType(next);
              setSelected([]);
              action.clear();
            }}
          />
        )}
        {ready && !data && !error && <Empty>{t("Discovering models…")}</Empty>}
        <ErrorLine message={error || action.error} />
        {data && <Discovery result={data} selected={selected} change={setSelected} />}
        <div className="settings-actions">
          <button type="button" className="button" onClick={close}>
            {t("Cancel")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={!selected.length || action.busy}
            onClick={() =>
              void action.run(async () => {
                const { provider: updated } = await api.importProviderModels(provider.id, {
                  models: apiType
                    ? selected.map((model) => ({ ...model, api: apiType }))
                    : selected,
                });
                invalidateModelCatalog();
                change(updated);
                showToast("Model saved");
                close();
              })
            }
          >
            {selected.length === 1
              ? t("Import 1 model")
              : selected.length > 0
                ? t("Import {count} models", { count: selected.length })
                : t("Import models")}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function smokeTestProblem({ ok, error }: SmokeTestModelResponse): Problem | undefined {
  if (ok) return undefined;
  const [text] = failureLabels(undefined, error);
  return { text, ...(error && { detail: error }) };
}

function ModelRow({ model, edit }: { model: ModelDetail; edit: () => void }) {
  const { t, locale } = useI18n();
  const [result, setResult] = useState<SmokeTestModelResponse>();
  const action = useAction();
  const latency = result
    ? t("{count} ms", { count: Math.round(result.totalMs).toLocaleString(locale) })
    : undefined;
  const meta = [
    model.id !== model.name ? model.id : "",
    t("{count} context", { count: formatContextWindow(model.contextWindow) }),
    ...(model.reasoning ? [t("Reasoning")] : []),
  ]
    .filter(Boolean)
    .join(" · ");
  const status = action.error || (result && !result.ok) ? "failed" : result?.ok ? "finished" : "";
  return (
    <li className="provider-model-row">
      <div className="min-w-0">
        <p className="truncate font-medium" title={model.name}>
          {model.name}
        </p>
        <div className="provider-model-meta">
          <span
            className="truncate"
            title={`${model.id} · ${model.contextWindow.toLocaleString(locale)}`}
          >
            {meta}
          </span>
          {status && (
            <span className="provider-model-result" role="status" data-status={status}>
              {status === "finished" ? `${t("Passed")} · ${latency}` : t("Failed")}
            </span>
          )}
        </div>
      </div>
      <div className="settings-actions">
        <button
          type="button"
          className="button"
          disabled={action.busy}
          aria-label={t("Test {model}", { model: model.name })}
          onClick={() => {
            setResult(undefined);
            void action.run(async () =>
              setResult(await api.testProviderModel(model.provider, model.id)),
            );
          }}
        >
          <FlaskConical /> {t(action.busy ? "Testing…" : "Test")}
        </button>
        <button
          type="button"
          className="icon"
          aria-label={t("Edit {name}", { name: model.name })}
          title={t("Edit {name}", { name: model.name })}
          onClick={edit}
        >
          <Pencil />
        </button>
      </div>
      <div className="col-span-full empty:hidden">
        <ErrorLine message={action.error || (result && smokeTestProblem(result))} />
      </div>
    </li>
  );
}

export function ProviderModels({
  provider,
  catalog,
  change,
}: {
  provider: ProviderDetail;
  catalog?: ProviderCatalogResponse;
  change: Change;
}) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<ModelDetail | "new">();
  const [probe, setProbe] = useState(false);
  const query = search.trim().toLowerCase();
  const matches = provider.models.filter(
    (model) => model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query),
  );
  return (
    <section className="settings-section provider-models">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4>
          {t("Models")} <span className="settings-section-count">{provider.models.length}</span>
        </h4>
        <div className="settings-actions">
          <button type="button" className="button" onClick={() => setProbe(true)}>
            <ScanSearch /> {t("Probe & import")}
          </button>
          <button type="button" className="button" onClick={() => setEditor("new")}>
            <Plus /> {t("Add model")}
          </button>
        </div>
      </div>
      {provider.models.length > SEARCH_THRESHOLD && (
        <div className="settings-search">
          <Search />
          <input
            type="search"
            name="providerModelSearch"
            aria-label={t("Search models…")}
            placeholder={t("Search models…")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      )}
      {matches.length ? (
        <ul className="provider-model-list scroll">
          {matches.map((model) => (
            <ModelRow model={model} key={model.id} edit={() => setEditor(model)} />
          ))}
        </ul>
      ) : (
        provider.models.length > 0 && <Empty>{t("No matching models")}</Empty>
      )}
      {editor && (
        <ModelEditor
          provider={provider}
          catalog={catalog}
          model={editor === "new" ? undefined : editor}
          close={() => setEditor(undefined)}
          changed={({ provider: next, affectedRoles }) => {
            change(next, affectedRoles);
            setEditor(undefined);
          }}
        />
      )}
      {probe && (
        <ProbeModels
          provider={provider}
          apis={catalog?.supportedApis ?? [...new Set(provider.models.map((model) => model.api))]}
          change={change}
          close={() => setProbe(false)}
        />
      )}
    </section>
  );
}
