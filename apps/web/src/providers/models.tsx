import type {
  AffectedModelReference,
  ModelDetail,
  ProviderDetail,
  SmokeTestModelResponse,
} from "@eevee/protocol";
import { FlaskConical, Pencil, Plus, ScanSearch, Search } from "lucide-react";
import { useCallback, useState } from "react";
import { api, useAction, useQuery } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import { showToast } from "../toast.tsx";
import { Dialog, Empty, ErrorLine } from "../ui.tsx";
import { type DiscoveredModels, Discovery } from "./discovery.tsx";
import { ModelEditor } from "./model-editor.tsx";

type Change = (provider: ProviderDetail, roles?: AffectedModelReference[]) => void;

function ProbeModels({
  provider,
  close,
  change,
}: {
  provider: ProviderDetail;
  close: () => void;
  change: Change;
}) {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<DiscoveredModels>([]);
  const load = useCallback(
    (signal: AbortSignal) => api.probeProvider(provider.id, {}, signal),
    [provider.id],
  );
  const { data, error } = useQuery(load, revision);
  const action = useAction();
  return (
    <Dialog title="Probe & import models" className="provider-modal" onClose={close}>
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
            <ScanSearch /> Probe again
          </button>
        </div>
        {!data && !error && <Empty>Discovering models…</Empty>}
        <ErrorLine message={error || action.error} />
        {data && <Discovery result={data} selected={selected} change={setSelected} />}
        <div className="provider-actions">
          <button type="button" className="button" onClick={close}>
            {t("Cancel")}
          </button>
          <button
            type="button"
            className="primary"
            disabled={!selected.length || action.busy}
            onClick={() =>
              void action.run(async () => {
                const models = selected.map(
                  ({ id, name, contextWindow, maxTokens, input, reasoning }) => ({
                    id,
                    name,
                    contextWindow,
                    maxTokens,
                    input,
                    reasoning,
                  }),
                );
                change((await api.importProviderModels(provider.id, { models })).provider);
                showToast("Model saved");
                close();
              })
            }
          >
            Import{selected.length > 0 ? ` ${selected.length}` : ""} models
          </button>
        </div>
      </div>
    </Dialog>
  );
}

function ModelRow({ model, edit }: { model: ModelDetail; edit: () => void }) {
  const { t } = useI18n();
  const [result, setResult] = useState<SmokeTestModelResponse>();
  const action = useAction();
  const latency = result ? `${Math.round(result.totalMs).toLocaleString()} ms` : undefined;
  return (
    <li className="provider-model-row">
      <div className="min-w-0">
        <p className="truncate font-medium" title={model.name}>
          {model.name}
        </p>
        <code className="block truncate text-xs text-muted" title={model.id}>
          {model.id}
        </code>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          <span className="status">{model.contextWindow.toLocaleString()} ctx</span>
          {model.reasoning && <span className="status">{t("Reasoning")}</span>}
          {model.isCustom && <span className="status">{t("Custom")}</span>}
          {result && (
            <span className="status" role="status" data-status={result.ok ? "finished" : "failed"}>
              {result.ok ? "Passed" : "Failed"} · {latency}
            </span>
          )}
          {action.error && (
            <span className="status" role="status" data-status="failed">
              Failed
            </span>
          )}
        </div>
      </div>
      <div className="provider-actions">
        <button
          type="button"
          className="button"
          disabled={action.busy}
          aria-label={`Test ${model.name}`}
          onClick={() => {
            setResult(undefined);
            void action.run(async () =>
              setResult(await api.testProviderModel(model.provider, model.id)),
            );
          }}
        >
          <FlaskConical /> {action.busy ? "Testing…" : "Test"}
        </button>
        <button
          type="button"
          className="icon"
          aria-label={`Edit ${model.name}`}
          title={`Edit ${model.name}`}
          onClick={edit}
        >
          <Pencil />
        </button>
      </div>
      <div className="col-span-full empty:hidden">
        <ErrorLine message={action.error || result?.error} />
      </div>
    </li>
  );
}

export function ProviderModels({ provider, change }: { provider: ProviderDetail; change: Change }) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<ModelDetail | "new">();
  const [probe, setProbe] = useState(false);
  const query = search.trim().toLowerCase();
  const matches = provider.models.filter(
    (model) => model.name.toLowerCase().includes(query) || model.id.toLowerCase().includes(query),
  );
  return (
    <section className="provider-card provider-models">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4>
          {t("Models")} <span className="status">{provider.models.length}</span>
        </h4>
        <div className="provider-actions">
          <button type="button" className="button" onClick={() => setProbe(true)}>
            <ScanSearch /> Probe &amp; import
          </button>
          <button type="button" className="primary" onClick={() => setEditor("new")}>
            <Plus /> {t("Add model")}
          </button>
        </div>
      </div>
      <div className="provider-search">
        <Search />
        <input
          type="search"
          aria-label="Search models"
          placeholder="Search models"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>
      {matches.length ? (
        <ul className="provider-model-list scroll">
          {matches.map((model) => (
            <ModelRow model={model} key={model.id} edit={() => setEditor(model)} />
          ))}
        </ul>
      ) : (
        <Empty>{provider.models.length ? "No matching models." : "No models yet."}</Empty>
      )}
      {editor && (
        <ModelEditor
          provider={provider}
          model={editor === "new" ? undefined : editor}
          close={() => setEditor(undefined)}
          changed={({ provider: next, affectedRoles }) => {
            change(next, affectedRoles);
            setEditor(undefined);
          }}
        />
      )}
      {probe && <ProbeModels provider={provider} change={change} close={() => setProbe(false)} />}
    </section>
  );
}
