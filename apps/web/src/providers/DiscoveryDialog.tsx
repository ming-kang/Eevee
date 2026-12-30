import type {
  ImportProviderModelsRequest,
  ProbeProviderRequest,
  ProviderDetail,
} from "@eevee/protocol";
import { RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { Button, Dialog, ErrorBanner, IconButton, pushToast, Spinner } from "../ui/index.ts";
import { importEntries, selectModels } from "./connection.ts";
import { useConnectionLabels } from "./connection-labels.ts";
import { ApiSelect, Field, Filter } from "./EditorFields.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";

type NewConnection = {
  draft: ProbeProviderRequest;
  name: string;
  busy: boolean;
  error?: unknown;
  choose: (models: ImportProviderModelsRequest["models"]) => void;
  close: () => void;
};

export function ManualModelDialog({ name, draft, busy, error, choose, close }: NewConnection) {
  const t = useLabels();
  const copy = useConnectionLabels();
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const id = value.trim();
  return (
    <Dialog
      open
      className="pv-dialog pv-setup"
      title={`${name} · ${copy.manual}`}
      initialFocusRef={input}
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          {error != null && <ErrorBanner error={error} />}
          <Button disabled={busy} onClick={close}>
            {t.back}
          </Button>
          <Button
            variant="solid"
            loading={busy}
            disabled={!id || id === "." || id === ".."}
            onClick={() => choose([{ id }])}
          >
            {copy.create}
          </Button>
        </>
      }
    >
      <fieldset className="pv-stack" disabled={busy}>
        <p className="st-note">{draft.baseUrl}</p>
        <Field label={t.modelId} value={value} change={setValue} inputRef={input} />
      </fieldset>
    </Dialog>
  );
}

type DiscoveryProps = { apis: string[] } & (
  | { provider: ProviderDetail; close: () => void }
  | (NewConnection & { manual: () => void })
);

export function DiscoveryDialog(props: DiscoveryProps) {
  const { apis, close } = props;
  const t = useLabels();
  const [filter, setFilter] = useState("");
  const [selection, setSelection] = useState(new Set<string>());
  const copy = useConnectionLabels();
  const [api, setApi] = useState("");
  const task = useTask();
  const busy = "draft" in props ? props.busy : task.busy;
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
  const failure =
    query.error ?? (result && !result.ok ? (result.error ?? t.probeFailed) : undefined);
  const error = failure ?? ("draft" in props ? props.error : task.error);
  const secrets =
    "draft" in props ? [props.draft.apiKey ?? "", ...Object.values(props.draft.headers ?? {})] : [];
  function confirm() {
    if ("draft" in props) return props.choose(models);
    void task.run(async () => {
      const response = await client.importProviderModels(props.provider.id, { models });
      settingsChanged();
      pushToast({ tone: "success", title: `${t.import} · ${response.imported}` });
      close();
    });
  }
  return (
    <Dialog
      open
      title={
        "draft" in props ? `${props.name} · ${t.discover}` : `${props.provider.name} · ${t.import}`
      }
      onClose={() => {
        if (!busy) close();
      }}
      className="pv-dialog pv-setup"
      footer={
        <>
          {error != null && <ErrorBanner error={safeProblem(error, secrets)} />}
          {"draft" in props ? (
            <Button disabled={busy} onClick={props.manual}>
              {copy.manual}
            </Button>
          ) : (
            <Button disabled={busy} onClick={close}>
              {t.cancel}
            </Button>
          )}
          <Button
            variant="solid"
            loading={busy}
            disabled={query.loading || !result?.ok || !models.length || !!query.error}
            onClick={confirm}
          >
            {"draft" in props ? copy.create : t.import} · {models.length}
          </Button>
        </>
      }
    >
      <fieldset className="pv-stack" disabled={busy}>
        {"draft" in props && <p className="st-note">{props.draft.baseUrl}</p>}
        {failure != null && (
          <>
            {"draft" in props && <p>{copy.retry}</p>}
            <div className="pv-actions">
              {"draft" in props && <Button onClick={close}>{t.back}</Button>}
              <Button loading={query.loading} onClick={query.refresh}>
                <RefreshCw size={14} />
                {t.tryAgain}
              </Button>
            </div>
          </>
        )}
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
        {result?.ok && failure == null && (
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
