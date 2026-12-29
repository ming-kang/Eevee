import type {
  AffectedModelReference,
  ProviderCatalogResponse,
  ProviderDetail,
  ProviderSummary,
} from "@eevee/protocol";
import { ArrowLeft, ChevronRight, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { loginText } from "../login/labels.ts";
import { formatHash } from "../route.ts";
import { getRoute, navigate, useRoute } from "../router-store.ts";
import { Confirm, settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { Button, ErrorBanner, pushToast, Spinner } from "../ui/index.ts";
import { ConnectionDialog } from "./ConnectionDialog.tsx";
import { Filter } from "./EditorFields.tsx";
import { safeProblem } from "./fields.ts";
import { type Labels, useLabels } from "./labels.ts";
import { ProviderAuth } from "./ProviderAuth.tsx";
import { ProviderModels } from "./ProviderModels.tsx";
import "./providers.css";

function managed(p: ProviderSummary) {
  return !!(p.configured || p.hasConfigOverride || p.kind === "custom");
}

function method(p: ProviderSummary, t: Labels) {
  if (p.configured)
    return p.authType === "oauth" ? "OAuth" : p.authType === "api_key" ? t.key : t.configured;
  if (managed(p)) return t.notConfigured;
  if (p.authMethods.oauth) return p.authMethods.oauthLabel ?? "OAuth";
  return p.authMethods.apiKey ? t.key : p.id;
}

function ProviderList({ providers }: { providers: ProviderSummary[] }) {
  const route = useRoute();
  const t = useLabels();
  const locale = useLocale();
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const catalog = useQuery("catalog", adding, client.getProviderCatalog);
  const search = query.trim().toLowerCase();
  const items = providers
    .filter((p) =>
      [
        p.id,
        p.name,
        p.authMethods.oauthLabel,
        p.authMethods.oauthName,
        loginText(method(p, t), locale),
      ].some((value) => value?.toLowerCase().includes(search)),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <div className="pv-toolbar">
        <Filter label={t.search} value={query} change={setQuery} />
        <Button
          variant="outline"
          loading={catalog.loading}
          onClick={() => {
            if (adding) catalog.refresh();
            else setAdding(true);
          }}
        >
          <Plus size={14} />
          {t.add}
        </Button>
      </div>
      {adding && catalog.error != null && (
        <ErrorBanner error={safeProblem(catalog.error)} onRetry={catalog.refresh} />
      )}
      {adding && catalog.data && (
        <ConnectionDialog
          catalog={catalog.data}
          taken={new Set(providers.map((p) => p.id))}
          close={() => setAdding(false)}
          changed={({ provider }) => {
            if (getRoute() === route) navigate({ ...route, q: provider.id });
          }}
        />
      )}
      {!items.length && <p className="st-note">{t.noResults}</p>}
      {[true, false].map((group) => {
        const entries = items.filter((p) => managed(p) === group);
        if (!entries.length) return null;
        return (
          <section key={String(group)}>
            <h2 className="st-heading">{group ? t.connections : t.builtin}</h2>
            {entries.map((p) => (
              <a className="pv-row" key={p.id} href={formatHash({ ...route, q: p.id })}>
                <div className="pv-name">
                  <span title={p.id}>
                    {p.name}
                    {p.id === "openai-codex" && ` · ${t.legacy}`}
                  </span>
                  <small className="st-note">
                    {p.kind === "custom" && `${t.custom} · `}
                    {loginText(method(p, t), locale)}
                  </small>
                </div>
                <span className="st-note">
                  {t.models} · {p.modelCount}
                </span>
                <ChevronRight size={15} />
              </a>
            ))}
          </section>
        );
      })}
    </>
  );
}

type Changed = (response: { affectedRoles?: AffectedModelReference[] }) => void;

function ProviderPane({
  provider,
  catalog,
  changed,
}: {
  provider: ProviderDetail;
  catalog: ProviderCatalogResponse;
  changed: Changed;
}) {
  const route = useRoute();
  const t = useLabels();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const task = useTask();
  const custom = provider.kind === "custom";
  const remove = custom ? t.removeProvider : t.reset;
  return (
    <>
      <div className="pv-toolbar">
        <h2 className="st-heading" title={provider.id}>
          {provider.name}
        </h2>
        <a className="pv-link" href={formatHash({ ...route, section: "models", q: undefined })}>
          {t.roles}
          <ChevronRight size={14} />
        </a>
      </div>
      <ProviderAuth provider={provider} />
      <div className="st-row pv-connection">
        <div className="pv-name">
          <span>{t.connection}</span>
          <small className="st-note">
            {[provider.id, provider.api].filter(Boolean).join(" · ")}
          </small>
        </div>
        <div className="pv-actions">
          {(custom || provider.hasConfigOverride) && (
            <Button size="sm" danger variant="outline" onClick={() => setRemoving(true)}>
              {custom ? <Trash2 size={14} /> : <RotateCcw size={14} />}
              {remove}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
            {t.edit}
          </Button>
        </div>
      </div>
      {editing && (
        <ConnectionDialog
          provider={provider}
          catalog={catalog}
          changed={changed}
          close={() => setEditing(false)}
        />
      )}
      {removing && (
        <Confirm
          title={`${remove} · ${provider.name}`}
          confirm={remove}
          danger
          icon={custom ? <Trash2 size={15} /> : <RotateCcw size={15} />}
          busy={task.busy}
          error={task.error}
          onClose={() => {
            task.clear();
            setRemoving(false);
          }}
          onConfirm={() =>
            void task.run(async () => {
              const response = await client.deleteProvider(provider.id);
              changed(response);
              setRemoving(false);
              if (custom && getRoute() === route)
                navigate({ ...route, q: undefined }, { replace: true });
              settingsChanged();
            })
          }
        >
          {custom ? t.deleteWarning : t.resetWarning}
        </Confirm>
      )}
      <ProviderModels provider={provider} catalog={catalog} changed={changed} />
    </>
  );
}

export function ProvidersPanel({ active }: { active: boolean }) {
  const t = useLabels();
  const route = useRoute();
  const list = useQuery("providers", active, client.listProviders);
  const selected = list.data?.providers.find((p) => p.id === route.q);
  const catalog = useQuery("catalog", active && !!selected, client.getProviderCatalog);
  const detail = useQuery(`provider:${selected?.id}`, active && !!selected, (signal) =>
    client.getProviderDetail(selected?.id ?? "", signal),
  );
  const { refresh } = list;
  const { refresh: refreshDetail } = detail;
  const { refresh: refreshCatalog } = catalog;
  useEffect(() => {
    if (!active) return;
    const reload = () => {
      refresh();
      refreshDetail();
      refreshCatalog();
    };
    window.addEventListener("eevee:settings-changed", reload);
    return () => window.removeEventListener("eevee:settings-changed", reload);
  }, [active, refresh, refreshDetail, refreshCatalog]);
  const reload = useTask();
  const [affected, setAffected] = useState<AffectedModelReference[]>([]);
  if (!active) return null;
  if (list.error != null) return <ErrorBanner error={safeProblem(list.error)} onRetry={refresh} />;
  if (!list.data) return <Spinner />;
  const error = detail.error ?? catalog.error;
  return (
    <>
      <div className="pv-toolbar">
        {route.q ? (
          <a className="pv-link" href={formatHash({ ...route, q: undefined })}>
            <ArrowLeft size={14} />
            {t.all}
          </a>
        ) : (
          <h2 className="st-heading">{t.all}</h2>
        )}
        <Button
          size="sm"
          loading={reload.busy}
          onClick={() =>
            void reload.run(async () => {
              const result = await client.reloadModels();
              settingsChanged();
              if (!result.diagnostics.length) pushToast({ tone: "success", title: t.reloaded });
            })
          }
        >
          <RotateCcw size={14} />
          {t.reload}
        </Button>
      </div>
      {reload.error != null && <ErrorBanner error={safeProblem(reload.error)} />}
      {list.data.diagnostics?.map(({ path, line, column, message }) => (
        <ErrorBanner
          key={`${path}:${line}:${column}`}
          title={t.diagnostic}
          error={safeProblem(`${[path, line, column].filter(Boolean).join(":")} · ${message}`)}
        />
      ))}
      {!!affected.length && (
        <aside className="pv-warning" role="status">
          {affected.map((item) => (
            <div key={item.target}>
              {item.role === "router" ? "Router" : item.target.replace(/^profile:/, "")} ·{" "}
              {item.modelId} · {item.impact === "missing" ? t.unavailable : t.changed}
            </div>
          ))}
          <a href={formatHash({ ...route, section: "models", q: undefined })}>{t.affected}</a>
        </aside>
      )}
      {!selected && !list.loading && route.q && <p className="st-note">{t.missing}</p>}
      {!selected ? (
        <ProviderList providers={list.data.providers} />
      ) : error != null ? (
        <ErrorBanner
          error={safeProblem(error)}
          onRetry={() => {
            refreshDetail();
            refreshCatalog();
          }}
        />
      ) : detail.data && catalog.data ? (
        <ProviderPane
          key={selected.id}
          provider={detail.data.provider}
          catalog={catalog.data}
          changed={(response) => setAffected(response.affectedRoles ?? [])}
        />
      ) : (
        <Spinner />
      )}
    </>
  );
}
