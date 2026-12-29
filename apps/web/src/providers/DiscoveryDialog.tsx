import type {
  ImportProviderModelsRequest,
  ProbeProviderRequest,
  ProviderDetail,
} from "@eevee/protocol";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { Button, Dialog, ErrorBanner, IconButton, pushToast, Spinner } from "../ui/index.ts";
import { importEntries, selectModels } from "./connection.ts";
import { ApiSelect, Filter } from "./EditorFields.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";

type DiscoveryProps = { apis: string[]; close: () => void } & (
  | { provider: ProviderDetail }
  | {
      draft: ProbeProviderRequest;
      selected: ImportProviderModelsRequest["models"];
      choose: (models: ImportProviderModelsRequest["models"]) => void;
    }
);

export function DiscoveryDialog(props: DiscoveryProps) {
  const { apis, close } = props;
  const t = useLabels();
  const [filter, setFilter] = useState("");
  const [selection, setSelection] = useState(
    () => new Set("draft" in props ? props.selected.map((m) => m.id) : []),
  );
  const [api, setApi] = useState("");
  const task = useTask();
  const needsApi = "provider" in props && !props.provider.api;
  const query = useQuery(`probe:${api}`, !needsApi || !!api, async (signal) => {
    await Promise.resolve();
    signal.throwIfAborted();
    return "draft" in props
      ? client.probeDraftProvider(props.draft, signal)
      : client.probeProvider(props.provider.id, { api: api || undefined }, signal);
  });
  const result = query.data;
  const rows = result?.ok ? result.models : [];
  const matches = rows.filter(({ name, id }) =>
    `${name ?? ""} ${id}`.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const available = matches.filter((m) => !m.exists);
  const all = !!available.length && available.every((m) => selection.has(m.id));
  const models = importEntries(rows, selection, api);
  const error =
    task.error ??
    query.error ??
    (result && !result.ok ? (result.error ?? t.probeFailed) : undefined);
  const secrets =
    "draft" in props ? [props.draft.apiKey ?? "", ...Object.values(props.draft.headers ?? {})] : [];
  const confirm = () =>
    void task.run(async () => {
      if ("draft" in props) props.choose(models);
      else {
        const response = await client.importProviderModels(props.provider.id, { models });
        settingsChanged();
        pushToast({ tone: "success", title: `${t.import} · ${response.imported}` });
      }
      close();
    });
  return (
    <Dialog
      open
      title={"draft" in props ? t.discover : `${props.provider.name} · ${t.import}`}
      onClose={() => {
        if (!task.busy) close();
      }}
      className="pv-dialog"
      footer={
        <>
          {error != null && <ErrorBanner error={safeProblem(error, secrets)} />}
          <Button disabled={task.busy} onClick={close}>
            {t.cancel}
          </Button>
          <Button
            variant="solid"
            loading={task.busy}
            disabled={query.loading || !result?.ok || (!models.length && "provider" in props)}
            onClick={confirm}
          >
            {"draft" in props ? t.confirm : t.import} · {models.length}
          </Button>
        </>
      }
    >
      <fieldset className="pv-stack" disabled={task.busy}>
        {needsApi && (
          <ApiSelect
            value={api}
            apis={apis}
            change={(next) => {
              setApi(next);
              setSelection(new Set());
              task.clear();
            }}
          />
        )}
        {(!needsApi || !!api) && (
          <div className="pv-toolbar pv-filter">
            <Filter label={t.filter} value={filter} change={setFilter} />
            <Button
              size="sm"
              disabled={!available.length || query.loading}
              onClick={() => setSelection(selectModels(available, selection, !all))}
            >
              {all ? t.clearVisible : t.selectVisible}
            </Button>
            <IconButton
              aria-label={t.tryAgain}
              loading={query.loading}
              onClick={() => {
                task.clear();
                query.refresh();
              }}
            >
              <RefreshCw size={14} />
            </IconButton>
          </div>
        )}
        {query.loading && !result && <Spinner />}
        {result?.truncated && <p className="st-note">{t.truncated}</p>}
        {result?.ok && !matches.length && <p className="st-note">{t.noResults}</p>}
        <div>
          {matches.map((model) => (
            <label className="pv-row pv-pick" key={model.id}>
              <input
                type="checkbox"
                checked={model.exists || selection.has(model.id)}
                disabled={model.exists || query.loading}
                onChange={(event) =>
                  setSelection(selectModels([model], selection, event.currentTarget.checked))
                }
              />
              <span className="pv-name">
                <span title={model.id}>{model.name || model.id}</span>
                {model.name && model.name !== model.id && (
                  <small className="st-note">{model.id}</small>
                )}
              </span>
              {model.exists && <span className="st-note">{t.exists}</span>}
            </label>
          ))}
        </div>
      </fieldset>
    </Dialog>
  );
}
