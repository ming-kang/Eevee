import type {
  AffectedModelReference,
  ListProvidersResponse,
  ProviderCatalogResponse,
  ProviderDetail,
  ProviderSummary,
} from "@eevee/protocol";
import { CircleAlert, Plus, RefreshCw, RotateCcw, Search, Trash2 } from "lucide-react";
import { useCallback, useState } from "react";
import { api, useAction, useQuery } from "../api.ts";
import { type ProviderCategory, providerCategories, visibleProviders } from "../provider-form.ts";
import { Empty, ErrorLine } from "../ui.tsx";
import { AddProvider } from "./add-provider.tsx";
import { ProviderAuth } from "./auth.tsx";
import { ProviderConfig } from "./config.tsx";
import { ProviderModels } from "./models.tsx";

function ProviderBadges({ provider }: { provider: ProviderSummary }) {
  return (
    <>
      <span className="status">{provider.kind === "custom" ? "Custom" : "Built-in"}</span>
      <span className="status" data-status={provider.configured ? "finished" : undefined}>
        {provider.configured
          ? provider.authType === "oauth"
            ? "OAuth"
            : provider.authType === "api_key"
              ? "API key"
              : "Configured"
          : "Not configured"}
      </span>
    </>
  );
}

export function ProvidersTab() {
  const [selection, setSelection] = useState<string>();
  const [created, setCreated] = useState<ProviderDetail>();
  const [added, setAdded] = useState(false);
  const [category, setCategory] = useState<ProviderCategory>("All");
  const [search, setSearch] = useState("");
  const [latest, setLatest] = useState<ListProvidersResponse>();
  const initial = useQuery(api.listProviders);
  const catalog = useQuery(api.getProviderCatalog);
  const data = latest ?? initial.data;
  const providers = data?.providers ?? [];
  const items = visibleProviders(providers, category, search);
  const id = selection ?? visibleProviders(providers, "All", "")[0]?.id;
  const reloadList = async () => setLatest(await api.listProviders());
  return (
    <div className="provider-workspace">
      <aside className="provider-sidebar" aria-label="Providers">
        <button type="button" className="primary" onClick={() => setAdded(true)}>
          <Plus /> Add provider
        </button>
        <div className="provider-search">
          <Search />
          <input
            type="search"
            aria-label="Search providers"
            placeholder="Search providers"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <fieldset className="provider-filters" aria-label="Provider category">
          {providerCategories.map((item) => (
            <button
              className="tab"
              type="button"
              key={item}
              aria-pressed={category === item}
              onClick={() => setCategory(item)}
            >
              {item}
            </button>
          ))}
        </fieldset>
        <div className="provider-list scroll">
          {items.map((provider) => (
            <button
              type="button"
              key={provider.id}
              className="provider-list-row"
              aria-current={id === provider.id}
              onClick={() => {
                setCreated(undefined);
                setSelection(provider.id);
              }}
            >
              <span className="provider-list-name">
                <span className="provider-dot" data-configured={provider.configured} />
                <span className="truncate">{provider.name}</span>
                <span className="provider-count" title={`${provider.modelCount} models`}>
                  {provider.modelCount}
                </span>
              </span>
              <span className="provider-list-meta">
                <ProviderBadges provider={provider} />
              </span>
            </button>
          ))}
          {!items.length && <Empty>{data ? "No matching providers." : "Loading providers…"}</Empty>}
        </div>
      </aside>
      <div className="provider-detail scroll">
        <ErrorLine message={initial.error || catalog.error} />
        {!!data?.diagnostics?.length && (
          <aside className="provider-diagnostics" role="status">
            <p className="flex items-center gap-2 font-semibold">
              <CircleAlert className="size-4" /> Configuration diagnostics
            </p>
            <ul>
              {data.diagnostics.map(({ path, message, line, column }) => (
                <li key={JSON.stringify([path, line, column, message])}>
                  <code>
                    {path}
                    {line ? `:${line}` : ""}
                  </code>{" "}
                  {message}
                </li>
              ))}
            </ul>
          </aside>
        )}
        {id && (
          <ProviderPane
            key={id}
            id={id}
            created={created?.id === id ? created : undefined}
            catalog={catalog.data}
            reloadList={reloadList}
            deleted={async () => {
              await reloadList();
              setCreated(undefined);
              setSelection(undefined);
            }}
          />
        )}
      </div>
      {added && (
        <AddProvider
          catalog={catalog.data}
          close={() => setAdded(false)}
          added={(provider) => {
            setCreated(provider);
            setSelection(provider.id);
            setSearch("");
            setCategory("All");
            setAdded(false);
            void reloadList().catch(() => {});
          }}
        />
      )}
    </div>
  );
}

function ProviderPane({
  id,
  created,
  catalog,
  reloadList,
  deleted,
}: {
  id: string;
  created?: ProviderDetail;
  catalog?: ProviderCatalogResponse;
  reloadList: () => Promise<void>;
  deleted: () => Promise<void>;
}) {
  const [updated, setUpdated] = useState<ProviderDetail>();
  const [notice, setNotice] = useState("");
  const [configRevision, setConfigRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [affected, setAffected] = useState<AffectedModelReference[]>([]);
  const load = useCallback((signal: AbortSignal) => api.getProviderDetail(id, signal), [id]);
  const { data, error } = useQuery(load);
  const action = useAction();
  const provider = updated ?? data?.provider ?? created;
  async function refresh() {
    const [detail] = await Promise.all([api.getProviderDetail(id), reloadList()]);
    setUpdated(detail.provider);
  }
  function change(next: ProviderDetail, roles?: AffectedModelReference[]) {
    setUpdated(next);
    setAffected(roles ?? []);
    void reloadList().catch(() => {});
  }
  if (!provider) return error ? <ErrorLine message={error} /> : <Empty>Loading provider…</Empty>;
  const removable = provider.kind === "custom" || provider.hasConfigOverride;
  const deleteLabel = provider.kind === "custom" ? "Delete" : "Revert overrides";
  return (
    <>
      <header className="provider-detail-head">
        <div className="min-w-0">
          <h4 className="provider-name">{provider.name}</h4>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <code className="status font-mono">{provider.id}</code>
            <ProviderBadges provider={provider} />
          </div>
        </div>
        <div className="provider-actions">
          <button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                setNotice("");
                await api.reloadModels();
                await refresh();
                setConfigRevision((value) => value + 1);
                setNotice("Configuration reloaded");
              })
            }
          >
            <RotateCcw /> Reload
          </button>
          <button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                setNotice("");
                const response = await api.refreshModels({ providers: [id], force: true });
                await refresh();
                if (response.errors[id]) throw new Error(response.errors[id]);
                setNotice("Models refreshed");
              })
            }
          >
            <RefreshCw /> Refresh models
          </button>
          {removable && (
            <button
              type="button"
              className="button provider-danger"
              disabled={action.busy}
              onClick={() => setConfirm(!confirm)}
            >
              <Trash2 /> {deleteLabel}
            </button>
          )}
        </div>
      </header>
      {confirm && (
        <div className="provider-diagnostics flex flex-wrap items-center justify-between gap-2">
          <p>
            {deleteLabel} for {provider.name}? This may affect assigned roles.
          </p>
          <div className="provider-actions">
            <button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={() => setConfirm(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button provider-danger"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  const response = await api.deleteProvider(id);
                  setConfirm(false);
                  if (provider.kind === "custom") await deleted();
                  else {
                    setAffected(response.affectedRoles ?? []);
                    await refresh();
                    setConfigRevision((value) => value + 1);
                  }
                })
              }
            >
              Confirm
            </button>
          </div>
        </div>
      )}
      <ErrorLine message={action.error} />
      {notice && (
        <p role="status" className="text-xs text-muted">
          {notice}
        </p>
      )}
      {affected.length > 0 && (
        <div className="provider-diagnostics" role="status">
          {affected.map(({ role, target, message }) => (
            <p key={`${role}:${target}`}>{message}</p>
          ))}
        </div>
      )}
      <ProviderAuth provider={provider} refresh={refresh} />
      <ProviderConfig key={configRevision} provider={provider} catalog={catalog} change={change} />
      <ProviderModels provider={provider} change={change} />
    </>
  );
}
