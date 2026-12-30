import type { ModelChoice, ModelInfo, ProviderSummary } from "@eevee/protocol";
import { Check, ChevronDown, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { runAction } from "../../lib/workbench-actions.ts";
import { safeProblem } from "../../providers/fields.ts";
import { movePickerFocus, PickerSearch } from "../../providers/PickerSearch.tsx";
import { ProviderPicker } from "../../providers/ProviderPicker.tsx";
import { ProvidersPanel, type ProviderTarget } from "../../providers/ProvidersPanel.tsx";
import { modelIssues } from "../../providers/provider-list.ts";
import { useRoute } from "../../router-store.ts";
import { useProjects } from "../../store/projects-store.ts";
import { Button, Dialog, ErrorBanner, Spinner } from "../../ui/index.ts";
import { createEditor, SaveControls, settingsChanged, useEditor, useSettings } from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { useModelLabels } from "./model-labels.ts";
import {
  type Bindings,
  bindings,
  groupedModels,
  levels,
  mergeBindings,
  modelChanges,
  modelRequirement,
  type Role,
  roles,
  sameModel,
  selectModel,
} from "./models.ts";
import "./models.css";

const modelEditor = createEditor<Bindings>();
type Picker =
  | { view: "models"; role: Role; preferred?: string }
  | { view: "providers"; role?: Role; back?: boolean };

function ChooseModel({
  picker,
  models,
  current,
  providers,
  loading,
  error,
  retry,
  choose,
  close,
  connect,
  manage,
}: {
  picker: Extract<Picker, { view: "models" }>;
  models: ModelInfo[];
  current: ModelChoice | null;
  providers: ProviderSummary[];
  loading: boolean;
  error?: unknown;
  retry: () => void;
  choose: (choice: ModelChoice | null) => void;
  close: () => void;
  connect: () => void;
  manage: (id: string) => void;
}) {
  const t = useLabels();
  const m = useModelLabels();
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const { role, preferred } = picker;
  const names = new Map(providers.map((p) => [p.id, p.name]));
  const groups = groupedModels(models, query, preferred, names);
  const target = preferred ?? current?.provider;
  const missing =
    target && !loading && !error && !models.some((model) => model.provider === target);
  const pick = (model: ModelInfo) => choose(selectModel(model, current));
  return (
    <Dialog
      open
      title={`${role} · ${m.pick}`}
      initialFocusRef={input}
      onClose={close}
      className="pv-picker"
      footer={
        <>
          {current && role !== "Router" && (
            <Button className="pv-start" onClick={() => choose(null)}>
              {m.clear}
            </Button>
          )}
          <Button onClick={connect}>
            <Plus size={15} />
            {m.connect}
          </Button>
        </>
      }
    >
      <PickerSearch
        input={input}
        label={t.modelSearch}
        query={query}
        change={setQuery}
        submit={() => {
          const first = groups.values().next().value?.[0];
          if (!loading && !error && first) pick(first);
        }}
      />
      {error != null ? (
        <ErrorBanner error={error} onRetry={retry} />
      ) : loading ? (
        <Spinner />
      ) : (
        <>
          {missing && (
            <div className="model-missing">
              <span>
                {names.get(target) ?? target} · {m.missing}
              </span>
              <Button variant="outline" onClick={() => manage(target)}>
                {t.manage}
              </Button>
            </div>
          )}
          {!groups.size && !missing && <p className="st-note">{t.noMatches}</p>}
          {Array.from(groups, ([provider, choices]) => (
            <div key={provider} className="model-options">
              <h3 title={provider}>{names.get(provider) ?? provider}</h3>
              {choices.map((model) => (
                <button
                  key={model.id}
                  type="button"
                  className="pv-option-row"
                  aria-pressed={sameModel(model, current)}
                  onKeyDown={movePickerFocus}
                  onClick={() => pick(model)}
                >
                  <span>
                    {model.id}
                    {model.name !== model.id && <small>{model.name}</small>}
                  </span>
                  {sameModel(model, current) && <Check size={16} />}
                </button>
              ))}
            </div>
          ))}
        </>
      )}
    </Dialog>
  );
}

function RoleRow({
  role,
  choice,
  model,
  first,
  busy,
  change,
  pick,
}: {
  role: Role;
  choice: ModelChoice | null;
  model?: ModelInfo;
  first: boolean;
  busy: boolean;
  change: (value: ModelChoice) => void;
  pick: () => void;
}) {
  const t = useLabels();
  const m = useModelLabels();
  const supported = levels(model);
  const label = `${role} · ${t.thinkingLevel}`;
  const unavailable = !!choice && !model;
  return (
    <div className="model-row">
      <div className="model-role" title={t[role]}>
        {role}
        {!!supported.length && <small>{t.thinkingLevel}</small>}
      </div>
      <button
        className="model-choice"
        data-role={role}
        type="button"
        disabled={busy}
        onClick={pick}
        aria-label={`${role} · ${t.model}`}
        title={choice ? `${choice.provider} / ${choice.modelId}` : m.pick}
        data-unavailable={unavailable}
      >
        <span>{choice?.modelId ?? (first ? m.connect : m.pick)}</span>
        {choice && <small>{choice.provider}</small>}
        <ChevronDown size={14} />
      </button>
      {unavailable ? (
        <span className="st-warning">{t.unavailable}</span>
      ) : choice && supported.length > 1 ? (
        <select
          className="st-field"
          aria-label={label}
          title={label}
          disabled={busy}
          value={
            choice.thinkingLevel && supported.includes(choice.thinkingLevel)
              ? choice.thinkingLevel
              : ""
          }
          onChange={(event) => {
            const thinkingLevel = supported.find((level) => level === event.currentTarget.value);
            change({
              provider: choice.provider,
              modelId: choice.modelId,
              ...(thinkingLevel && { thinkingLevel }),
            });
          }}
        >
          <option value="">{m.default}</option>
          {supported.map((level) => (
            <option key={level} value={level}>
              {level}
            </option>
          ))}
        </select>
      ) : choice ? (
        <span className="st-note" title={label}>
          {supported[0] ?? m.unsupported}
        </span>
      ) : null}
    </div>
  );
}

function useModelData(active: boolean) {
  const settings = useSettings(active);
  const catalog = useQuery("available", active, (signal) =>
    client.listModels({ available: true, signal }),
  );
  const readiness = useQuery("ready", active, client.ready);
  const providers = useQuery("providers", active, client.listProviders);
  const { refresh: refreshReady } = readiness;
  const { refresh: refreshCatalog } = catalog;
  const { refresh: refreshProviders } = providers;
  useEffect(() => {
    if (!active) return;
    const reload = () => {
      refreshCatalog();
      refreshReady();
      refreshProviders();
    };
    window.addEventListener("eevee:settings-changed", reload);
    return () => window.removeEventListener("eevee:settings-changed", reload);
  }, [active, refreshCatalog, refreshReady, refreshProviders]);
  return { settings, catalog, readiness, providers };
}

export function Models({ active }: { active: boolean }) {
  const route = useRoute();
  const t = useLabels();
  const m = useModelLabels();
  const { projects, loading } = useProjects();
  const { settings, catalog, readiness, providers } = useModelData(active);
  const [picker, setPicker] = useState<Picker>();
  const [selected, select] = useState<ProviderTarget>();
  const locate = route.entry === "providers";
  const target = locate ? route.q : undefined;
  useEffect(() => {
    if (active) select(target ? { id: target } : undefined);
  }, [active, target]);
  const saved = bindings(settings.data ?? {});
  const editor = useEditor(modelEditor, "roles", saved, settings.refresh, m.saved);
  const value = mergeBindings(editor.base, editor.value, saved);
  const issues = modelIssues(readiness.data?.issues ?? []);
  const models =
    catalog.data?.models.filter(
      (model) => model.available && !issues.unauthenticated.has(model.provider),
    ) ?? [];
  const ready =
    !catalog.loading &&
    !!catalog.data &&
    !settings.loading &&
    !!settings.data &&
    !readiness.loading;
  const requirement = ready ? modelRequirement(value, models) : undefined;
  const refs = { saved, draft: value };
  const resume = (role: Role, preferred?: string) => setPicker({ view: "models", role, preferred });
  const closeProviders = () => {
    if (picker?.view === "providers" && picker.back && picker.role) resume(picker.role);
    else setPicker(undefined);
  };
  const manage = (id: string) => {
    select({ id, role: picker?.role });
    setPicker(undefined);
  };
  const connected = (id: string) => {
    if (picker?.role) resume(picker.role, id);
    else manage(id);
  };
  const save = () =>
    void editor.save(async () => {
      const latest = bindings(await client.getSettings());
      const changes = modelChanges(editor.base, editor.value, latest);
      if (changes.conflict) throw new Error(`${changes.conflict} · ${t.conflict}`);
      const reason = modelRequirement(mergeBindings(editor.base, editor.value, latest), models);
      if (reason) throw new Error(m[reason]);
      if (Object.keys(changes.patch.models ?? {}).length) await client.patchSettings(changes.patch);
      settingsChanged();
    });
  if (!active) return null;
  if (settings.error != null)
    return <ErrorBanner error={settings.error} onRetry={settings.refresh} />;
  if (!settings.data) return <Spinner />;
  return (
    <>
      <section className="model-roles" aria-label={t.models}>
        {catalog.error != null ? (
          <ErrorBanner error={catalog.error} onRetry={catalog.refresh} />
        ) : !catalog.data ? (
          <Spinner />
        ) : (
          <>
            {!roles.some((role) => value[role]) && <p className="model-setup">{m.setup}</p>}
            <div className="model-row model-columns" aria-hidden="true">
              <span>{m.role}</span>
              <span>{t.model}</span>
              {roles.some((role) => value[role]) && <span>{t.thinkingLevel}</span>}
            </div>
            {roles.map((role) => (
              <RoleRow
                key={role}
                role={role}
                choice={value[role]}
                first={!models.length && role === "Router"}
                model={models.find((model) => sameModel(model, value[role]))}
                busy={editor.busy}
                change={(choice) => editor.change({ ...editor.value, [role]: choice })}
                pick={() => {
                  if (!models.length && !value[role]) setPicker({ view: "providers", role });
                  else resume(role);
                }}
              />
            ))}
            {requirement && roles.some((role) => value[role]) && requirement !== "unavailable" && (
              <p className="model-setup" role="status">
                {m[requirement]}
              </p>
            )}
          </>
        )}
        {editor.dirty && (
          <SaveControls
            editor={editor}
            disabled={!ready || !!requirement}
            saveLabel={m.save}
            onSave={save}
          />
        )}
        {issues.other
          .filter((issue) => issue.code !== "model_unconfigured" || (!ready && !editor.dirty))
          .map((issue) => (
            <ErrorBanner key={issue.message} error={issue} />
          ))}
        {readiness.error != null && (
          <ErrorBanner error={readiness.error} onRetry={readiness.refresh} />
        )}
        {readiness.data?.ready && !editor.dirty && !loading && !projects.length && (
          <div className="st-row">
            <span>{t.setupDone}</span>
            <Button variant="solid" onClick={() => runAction("new-project")}>
              {t.create}
            </Button>
          </div>
        )}
      </section>
      {providers.error != null ? (
        <ErrorBanner error={safeProblem(providers.error)} onRetry={providers.refresh} />
      ) : providers.data ? (
        <ProvidersPanel
          list={providers.data}
          bindings={refs}
          issues={issues.providers}
          selected={selected}
          select={select}
          locate={locate}
          resume={resume}
          add={() => setPicker({ view: "providers" })}
        />
      ) : (
        <Spinner />
      )}
      {picker?.view === "models" && (
        <ChooseModel
          picker={picker}
          models={models}
          current={value[picker.role]}
          providers={providers.data?.providers ?? []}
          loading={catalog.loading || readiness.loading}
          error={catalog.error}
          retry={catalog.refresh}
          choose={(choice) => {
            editor.change({ ...editor.value, [picker.role]: choice });
            setPicker(undefined);
          }}
          close={() => setPicker(undefined)}
          connect={() => setPicker({ view: "providers", role: picker.role, back: true })}
          manage={manage}
        />
      )}
      {picker?.view === "providers" && !providers.data && (
        <Dialog open title={m.connect} onClose={closeProviders}>
          {providers.error != null ? (
            <ErrorBanner error={safeProblem(providers.error)} onRetry={providers.refresh} />
          ) : (
            <Spinner />
          )}
        </Dialog>
      )}
      {picker?.view === "providers" && providers.data && (
        <ProviderPicker
          providers={providers.data.providers}
          unauthenticated={issues.unauthenticated}
          bindings={refs}
          role={picker.role}
          close={closeProviders}
          connected={connected}
          manage={manage}
        />
      )}
    </>
  );
}
