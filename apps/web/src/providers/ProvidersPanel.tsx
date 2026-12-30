import type {
  AffectedModelReference,
  ListProvidersResponse,
  ProviderCatalogResponse,
  ProviderDetail,
  ProviderSummary,
  ReadinessIssue,
} from "@eevee/protocol";
import { ChevronRight, Plus, RotateCcw, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { loginText } from "../login/labels.ts";
import { Confirm, settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { type Role, type RoleBindings, roles } from "../surfaces/settings/models.ts";
import { Button, ErrorBanner, IconButton, pushToast, Spinner } from "../ui/index.ts";
import { ConnectionDialog } from "./ConnectionDialog.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";
import { ProviderAuth } from "./ProviderAuth.tsx";
import { ProviderModels } from "./ProviderModels.tsx";
import { managed } from "./provider-list.ts";
import { RoleUsage } from "./RoleUsage.tsx";
import "./providers.css";

type Changed = (response: { affectedRoles?: AffectedModelReference[] }) => void;
export type ProviderTarget = { id: string; role?: Role };

function ProviderPane({
  provider,
  catalog,
  changed,
  bindings,
  removed,
}: {
  provider: ProviderDetail;
  catalog: ProviderCatalogResponse;
  changed: Changed;
  bindings: RoleBindings;
  removed: () => void;
}) {
  const t = useLabels();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const task = useTask();
  const custom = provider.kind === "custom";
  const remove = custom ? t.removeProvider : t.reset;
  return (
    <>
      <ProviderAuth provider={provider} bindings={bindings} />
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
              if (custom) removed();
              settingsChanged();
            })
          }
        >
          {custom ? t.deleteWarning : t.resetWarning}
          <RoleUsage bindings={bindings} provider={provider.id} />
        </Confirm>
      )}
      <ProviderModels provider={provider} catalog={catalog} changed={changed} bindings={bindings} />
    </>
  );
}

function ExpandedProvider({
  id,
  bindings,
  changed,
  removed,
}: {
  id: string;
  bindings: RoleBindings;
  changed: Changed;
  removed: () => void;
}) {
  const catalog = useQuery("catalog", true, client.getProviderCatalog);
  const detail = useQuery(id, true, (signal) => client.getProviderDetail(id, signal));
  const { refresh: refreshDetail } = detail;
  const { refresh: refreshCatalog } = catalog;
  useEffect(() => {
    const reload = () => {
      refreshDetail();
      refreshCatalog();
    };
    window.addEventListener("eevee:settings-changed", reload);
    return () => window.removeEventListener("eevee:settings-changed", reload);
  }, [refreshDetail, refreshCatalog]);
  const error = detail.error ?? catalog.error;
  if (error != null)
    return (
      <ErrorBanner
        error={safeProblem(error)}
        onRetry={() => {
          refreshDetail();
          refreshCatalog();
        }}
      />
    );
  if (!detail.data || !catalog.data) return <Spinner />;
  return (
    <ProviderPane
      provider={detail.data.provider}
      catalog={catalog.data}
      changed={changed}
      bindings={bindings}
      removed={removed}
    />
  );
}

function ProviderHeading({
  provider: p,
  open,
  onClick,
  warning,
}: {
  provider: ProviderSummary;
  open: boolean;
  onClick: () => void;
  warning: boolean;
}) {
  const t = useLabels();
  const locale = useLocale();
  const method =
    p.kind === "custom"
      ? t.custom
      : p.authType === "oauth"
        ? loginText(p.authMethods.oauthName ?? "OAuth", locale)
        : p.authType === "api_key"
          ? t.key
          : "";
  return (
    <button
      className="pv-heading"
      type="button"
      aria-expanded={open}
      title={p.id}
      onClick={onClick}
    >
      <ChevronRight size={15} />
      <span className="pv-title">
        {p.name}
        {p.id === "openai-codex" && ` · ${t.legacy}`}
      </span>
      {method && <span className="pv-method">{method}</span>}
      <span className={warning ? "st-warning" : "pv-count"}>
        {warning ? t.notConfigured : t.modelCount(p.modelCount)}
      </span>
    </button>
  );
}

type Props = {
  list: ListProvidersResponse;
  bindings: RoleBindings;
  issues: Map<string, ReadinessIssue[]>;
  selected?: ProviderTarget;
  select: (target?: ProviderTarget) => void;
  add: () => void;
  resume: (role: Role, id: string) => void;
  locate: boolean;
};
export function ProvidersPanel({
  list,
  bindings,
  issues,
  selected,
  select,
  add,
  resume,
  locate,
}: Props) {
  const t = useLabels();
  const root = useRef<HTMLElement>(null);
  const reload = useTask();
  const [affected, setAffected] = useState<AffectedModelReference[]>([]);
  const refs = new Set(
    roles.flatMap((role) => [bindings.saved[role]?.provider, bindings.draft[role]?.provider]),
  );
  const providers = list.providers.filter(
    (p) => managed(p) || refs.has(p.id) || issues.has(p.id) || p.id === selected?.id,
  );
  const missing = selected && !providers.some((p) => p.id === selected.id);
  const absent = [...issues.entries()].filter(([id]) => !providers.some((p) => p.id === id));
  useLayoutEffect(() => {
    if (missing || (!selected && !locate)) return;
    const section = root.current;
    const target =
      section?.querySelector<HTMLElement>(".pv-heading[aria-expanded=true]") ?? section;
    if (!target) return;
    target.scrollIntoView({ block: "nearest" });
    target.focus({ preventScroll: true });
  }, [selected, locate, missing]);
  return (
    <section className="pv-section" ref={root} tabIndex={-1} aria-label={t.providers}>
      <div className="pv-toolbar">
        <h2 className="st-heading">{t.providers}</h2>
        <div className="pv-actions">
          <IconButton
            size="sm"
            aria-label={t.reload}
            loading={reload.busy}
            onClick={() =>
              void reload.run(async () => {
                const result = await client.reloadModels();
                settingsChanged();
                if (!result.diagnostics.length) pushToast({ tone: "success", title: t.reloaded });
              })
            }
          >
            <RotateCcw size={15} />
          </IconButton>
          <Button variant="outline" onClick={add}>
            <Plus size={15} />
            {t.connect}
          </Button>
        </div>
      </div>
      {reload.error != null && <ErrorBanner error={safeProblem(reload.error)} />}
      {list.diagnostics?.map(({ path, line, column, message }) => (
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
        </aside>
      )}
      {absent.map(([id, items]) => (
        <div key={id} className="pv-warning" role="status">
          <span>
            {id} · {t.missing}
          </span>
          <RoleUsage bindings={bindings} provider={id} />
          {items
            .filter((i) => i.code !== "model_provider_missing")
            .map((issue) => (
              <ErrorBanner key={issue.message} error={issue} />
            ))}
        </div>
      ))}
      {missing && !issues.has(selected.id) && <p className="st-note">{t.missing}</p>}
      {!providers.length && !absent.length && <p className="st-note">{t.none}</p>}
      {providers.map((p) => {
        const open = p.id === selected?.id;
        const role = selected?.role;
        const problems = issues.get(p.id) ?? [];
        const authIssue = problems.some((issue) => issue.area === "auth");
        const needAuth = authIssue || !p.configured;
        return (
          <div key={p.id} className="pv-item">
            <div className="pv-line">
              <ProviderHeading
                provider={p}
                open={open}
                warning={needAuth}
                onClick={() => select(open ? undefined : { id: p.id })}
              />
              {!open && needAuth && (
                <Button size="sm" onClick={() => select({ id: p.id })}>
                  {p.authMethods.oauth ? t.login : p.authMethods.apiKey ? t.setKey : t.edit}
                </Button>
              )}
            </div>
            {(open || !!problems.length) && (
              <div className="pv-indent">
                <RoleUsage bindings={bindings} provider={p.id} />
                {problems
                  .filter((issue) => issue.area !== "auth")
                  .map((issue) => (
                    <ErrorBanner key={issue.message} error={issue} />
                  ))}
                {open && (
                  <>
                    {role && (
                      <Button variant="outline" onClick={() => resume(role, p.id)}>
                        {t.selectRole(role)}
                      </Button>
                    )}
                    <ExpandedProvider
                      id={p.id}
                      bindings={bindings}
                      changed={(response) => setAffected(response.affectedRoles ?? [])}
                      removed={() => select()}
                    />
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
