import type {
  AffectedModelReference,
  ListProvidersResponse,
  ProviderCatalogResponse,
  ProviderDetail,
} from "@eevee/protocol";
import { CircleAlert, Plus, RefreshCw, RotateCcw, Search, Trash2 } from "lucide-react";
import { useCallback, useState } from "react";
import { api, invalidateModelCatalog, useAction, useQuery } from "../api.ts";
import { describeApiProblem, ProblemError } from "../error-messages.ts";
import { useI18n } from "../i18n.tsx";
import type { LocaleKey, Translate } from "../i18n-core.ts";
import { ProblemDetails } from "../problem-details.tsx";
import { configuredProviders, SEARCH_THRESHOLD } from "../provider-form.ts";
import { refreshReadiness } from "../readiness.tsx";
import { showToast } from "../toast.tsx";
import { Empty, ErrorLine, Loading } from "../ui.tsx";
import { leaveForms } from "../unsaved-forms.tsx";
import { AddProvider, AddProviderDialog } from "./add-provider.tsx";
import { ProviderAuth } from "./auth.tsx";
import { ProviderConfig } from "./config.tsx";
import { ProviderModels } from "./models.tsx";

export function ProvidersTab({ initialProvider }: { initialProvider?: string }) {
  const { t } = useI18n();
  const [selection, setSelection] = useState(initialProvider);
  const [created, setCreated] = useState<ProviderDetail>();
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [latest, setLatest] = useState<ListProvidersResponse>();
  const initial = useQuery(api.listProviders);
  const catalog = useQuery(api.getProviderCatalog);
  const data = latest ?? initial.data;
  const providers = data?.providers ?? [];
  const items = configuredProviders(providers, search, initialProvider);
  const id = selection ?? items[0]?.id;
  const reloadList = async () => setLatest(await api.listProviders());
  const taken = new Set(providers.map(({ id }) => id));
  function added(provider: ProviderDetail) {
    invalidateModelCatalog();
    refreshReadiness();
    if (provider.configured) showToast("Provider saved");
    setCreated(provider);
    setSelection(provider.id);
    setSearch("");
    setAdding(false);
    void reloadList().catch(() => {});
  }
  if (data && !data.diagnostics?.length && !id && !search.trim())
    return (
      <div className="provider-first scroll">
        <p className="text-sm text-muted">{t("Connect a provider so Eevee can use its models.")}</p>
        <AddProvider catalog={catalog.data} taken={taken} added={added} error={catalog.error} />
      </div>
    );
  return (
    <div className="settings-split">
      <aside className="settings-split-list" aria-label={t("Providers")}>
        <button type="button" className="button" onClick={() => setAdding(true)}>
          <Plus /> {t("Add provider")}
        </button>
        {configuredProviders(providers, "", initialProvider).length > SEARCH_THRESHOLD && (
          <div className="settings-search">
            <Search />
            <input
              type="search"
              name="providerSearch"
              aria-label={t("Search providers")}
              placeholder={t("Search providers")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        )}
        <div className="settings-list scroll">
          {items.map((provider) => (
            <button
              type="button"
              key={provider.id}
              className="settings-list-row"
              aria-current={id === provider.id}
              onClick={() => {
                if (id === provider.id) return;
                leaveForms(() => {
                  setCreated(undefined);
                  setSelection(provider.id);
                });
              }}
            >
              <span className="settings-list-name">
                <span
                  className="status-dot"
                  data-configured={provider.configured}
                  role="img"
                  aria-label={t(provider.configured ? "Configured" : "Not configured")}
                />
                <span className="truncate">{provider.name}</span>
                <span
                  className="settings-list-count"
                  title={t("{count} models", { count: provider.modelCount })}
                >
                  {provider.modelCount}
                </span>
              </span>
            </button>
          ))}
          {!items.length && (
            <Empty>
              {data
                ? search.trim()
                  ? t("No matching providers.")
                  : t("No providers configured yet.")
                : t("Loading providers…")}
            </Empty>
          )}
        </div>
      </aside>
      <div className="settings-split-detail scroll">
        <ErrorLine message={initial.error || catalog.error} />
        {!!data?.diagnostics?.length && (
          <aside className="provider-diagnostics" role="status">
            <p className="flex items-center gap-2 font-semibold">
              <CircleAlert className="size-4" /> {t("Configuration diagnostics")}
            </p>
            <ul>
              {data.diagnostics.map(({ path, message, line, column }) => (
                <li key={JSON.stringify([path, line, column, message])}>
                  {t(
                    "{path} has errors, so some provider settings may not apply. Fix it, then select “Reload config”.",
                    { path },
                  )}
                  <ProblemDetails
                    detail={line ? `${line}${column ? `:${column}` : ""}: ${message}` : message}
                  />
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
      {adding && (
        <AddProviderDialog
          catalog={catalog.data}
          taken={taken}
          close={() => setAdding(false)}
          added={added}
        />
      )}
    </div>
  );
}

function affectedText(
  { role, target, modelId, impact }: AffectedModelReference,
  provider: ProviderDetail,
  t: Translate,
) {
  return t(
    impact === "missing"
      ? "{model}, used by {role}, is no longer available. Choose another model in Settings."
      : "The connection used by {role} for {model} changed. Test the model to make sure it still works.",
    {
      model: provider.models.find(({ id }) => id === modelId)?.name ?? modelId,
      role:
        role === "profile"
          ? t("the profile “{name}”", { name: target.replace(/^profile:/, "") })
          : t(role === "router" ? "the Router" : "the Worker"),
    },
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
  const { t } = useI18n();
  const [updated, setUpdated] = useState<ProviderDetail>();
  const [notice, setNotice] = useState<LocaleKey>();
  const [configRevision, setConfigRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [affected, setAffected] = useState<AffectedModelReference[]>([]);
  const load = useCallback((signal: AbortSignal) => api.getProviderDetail(id, signal), [id]);
  const { data, error } = useQuery(load);
  const action = useAction();
  const provider = updated ?? data?.provider ?? created;
  async function refresh() {
    invalidateModelCatalog();
    refreshReadiness();
    const [detail] = await Promise.all([api.getProviderDetail(id), reloadList()]);
    setUpdated(detail.provider);
  }
  function change(next: ProviderDetail, roles?: AffectedModelReference[]) {
    refreshReadiness();
    setUpdated(next);
    setAffected(roles ?? []);
    void reloadList().catch(() => {});
  }
  if (!provider)
    return error ? <ErrorLine message={error} /> : <Loading>{t("Loading provider…")}</Loading>;
  const removable = provider.kind === "custom" || provider.hasConfigOverride;
  const deleteLabel = t(provider.kind === "custom" ? "Delete" : "Revert overrides");
  return (
    <>
      <header className="settings-split-head">
        <h4 className="settings-split-title" title={provider.id}>
          {provider.name}
        </h4>
        <div className="settings-actions">
          <button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                setNotice(undefined);
                await api.reloadModels();
                await refresh();
                setConfigRevision((value) => value + 1);
                setNotice("Configuration reloaded");
              })
            }
          >
            <RotateCcw /> {t("Reload config")}
          </button>
          <button
            type="button"
            className="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                setNotice(undefined);
                const response = await api.refreshModels({ providers: [id], force: true });
                await refresh();
                const problem = response.errors[id];
                if (problem) throw new ProblemError(describeApiProblem(problem));
                setNotice("Models refreshed");
              })
            }
          >
            <RefreshCw /> {t("Refresh models")}
          </button>
          {removable && (
            <button
              type="button"
              className="button danger"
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
            {t(
              provider.kind === "custom"
                ? "Delete {provider} and its saved credentials? This may affect assigned roles."
                : "Revert overrides for {provider}? This may affect assigned roles.",
              { provider: provider.name },
            )}
          </p>
          <div className="settings-actions">
            <button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={() => setConfirm(false)}
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="button danger"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  const response = await api.deleteProvider(id);
                  refreshReadiness();
                  setConfirm(false);
                  if (provider.kind === "custom") {
                    invalidateModelCatalog();
                    await deleted();
                  } else {
                    setAffected(response.affectedRoles ?? []);
                    await refresh();
                    setConfigRevision((value) => value + 1);
                  }
                })
              }
            >
              {t("Confirm")}
            </button>
          </div>
        </div>
      )}
      <ErrorLine message={action.error} />
      {notice && (
        <p role="status" className="text-xs text-muted">
          {t(notice)}
        </p>
      )}
      {affected.length > 0 && (
        <div className="provider-diagnostics" role="status">
          {affected.map((reference) => (
            <p key={`${reference.role}:${reference.target}`}>
              {affectedText(reference, provider, t)}
            </p>
          ))}
        </div>
      )}
      <ProviderAuth provider={provider} refresh={refresh} />
      <ProviderModels provider={provider} catalog={catalog} change={change} />
      <ProviderConfig key={configRevision} provider={provider} catalog={catalog} change={change} />
    </>
  );
}
