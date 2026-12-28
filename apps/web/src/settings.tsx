import type {
  EngineSettings,
  ModelChoice,
  ModelInfo,
  ProjectId,
  ProjectSummary,
  ProviderDetail,
  SkillsListResponse,
  SkillTriggerMode,
  ThinkingLevel,
  WorkerModels,
} from "@eevee/protocol";
import { WORKER_PROFILES } from "@eevee/protocol";
import {
  ArrowLeft,
  BarChart3,
  ChevronRight,
  CircleAlert,
  Plug,
  Plus,
  Search,
  Settings2,
  Sparkles,
  Workflow,
} from "lucide-react";
import { type Ref, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, invalidateModelCatalog, useAction, useModelCatalog, useQuery } from "./api.ts";
import { type Problem, problemText } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { McpTab } from "./mcp/workspace.tsx";
import { ModelCascader } from "./model-picker.tsx";
import { thinkingLevels } from "./model-picker-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { configuredProviders, SEARCH_THRESHOLD } from "./provider-form.ts";
import { AddProvider, AddProviderDialog } from "./providers/add-provider.tsx";
import { providerName } from "./providers/login-text.ts";
import { ProvidersTab } from "./providers/workspace.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { problemsElsewhere, type ReadinessProblem } from "./readiness-core.ts";
import { Select } from "./select.tsx";
import { GeneralTab } from "./settings-general.tsx";
import { workerModelPatch } from "./settings-general-core.ts";
import {
  addedProviderNeedsDetail,
  attentionTarget,
  effectiveThinkingLevel,
  hasThinkingChoice,
  type ModelSettingsView,
  type SettingsLocation,
  type SettingsSection,
  settingsLocation,
} from "./settings-models-core.ts";
import { UsageTab } from "./settings-usage.tsx";
import { Dialog, Empty, ErrorLine, Loading } from "./ui.tsx";
import { leaveForms, useFormsDirty } from "./unsaved-forms.tsx";

export type { SettingsSection } from "./settings-models-core.ts";

function ModelBindingRow({
  role,
  label,
  initialChoice,
  clearLabel,
  models,
  providerLabel,
  manage,
  save,
  rowRef,
}: {
  role: string;
  label: string;
  initialChoice: ModelChoice | null;
  clearLabel: "Not selected" | "Not set";
  models: ModelInfo[];
  providerLabel: (provider: string) => string;
  manage: () => void;
  save: (next: ModelChoice | null) => Promise<ModelChoice | null>;
  rowRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [choice, setChoice] = useState(initialChoice);
  useEffect(() => setChoice(initialChoice), [initialChoice]);
  const current = choice
    ? models.find((model) => model.provider === choice.provider && model.id === choice.modelId)
    : undefined;
  const showThinking = hasThinkingChoice(current) && choice !== null;

  function apply(next: ModelChoice | null) {
    const previous = choice;
    setChoice(next);
    void action.run(async () => {
      try {
        const saved = await save(next);
        setChoice(saved);
        refreshReadiness();
      } catch (error) {
        setChoice(previous);
        throw error;
      }
    });
  }

  function chooseLevel(nextLevel: ThinkingLevel) {
    if (!choice) return;
    apply({ ...choice, thinkingLevel: nextLevel });
  }

  return (
    <>
      <div
        ref={rowRef}
        className="settings-model-row"
        data-bound={choice ? "true" : "false"}
        data-thinking={showThinking ? "true" : "false"}
      >
        <div className="settings-row-label">
          <strong>{role}</strong>
        </div>
        <ModelCascader
          appearance="slot"
          label={label}
          allowDefault
          emptyLabel={clearLabel}
          value={choice}
          models={models}
          providerLabel={providerLabel}
          manage={manage}
          disabled={action.busy}
          onChange={apply}
        />
        {showThinking && current && choice && (
          <div className="settings-thinking">
            <Select
              options={thinkingLevels(current).map((level) => ({ value: level, label: level }))}
              value={effectiveThinkingLevel(current, choice) ?? "off"}
              ariaLabel={`${role} · ${t("Thinking effort")}`}
              variant="compact"
              minWidth={0}
              disabled={action.busy}
              className="settings-thinking-select"
              onChange={chooseLevel}
            />
          </div>
        )}
      </div>
      <ErrorLine message={action.error} />
    </>
  );
}

function RouterModel({
  settings,
  models,
  providerLabel,
  manage,
  rowRef,
}: {
  settings: EngineSettings;
  models: ModelInfo[];
  providerLabel: (provider: string) => string;
  manage: () => void;
  rowRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useI18n();
  return (
    <ModelBindingRow
      role={t("Router")}
      label={t("Router model")}
      initialChoice={settings.models?.router ?? null}
      clearLabel="Not selected"
      models={models}
      providerLabel={providerLabel}
      manage={manage}
      rowRef={rowRef}
      save={async (next) => {
        const saved = await api.patchSettings({ models: { router: next } });
        return saved.models?.router ?? null;
      }}
    />
  );
}

function WorkerSection({
  initialWorkers,
  models,
  providerLabel,
  manage,
}: {
  initialWorkers: WorkerModels | undefined;
  models: ModelInfo[];
  providerLabel: (provider: string) => string;
  manage: () => void;
}) {
  const { t } = useI18n();
  return (
    <section className="models-group" aria-label={t("Worker Profile")}>
      <h4>{t("Worker Profile")}</h4>
      <div className="models-card">
        {WORKER_PROFILES.map((id) => (
          <ModelBindingRow
            key={id}
            role={id}
            label={id}
            initialChoice={initialWorkers?.[id] ?? null}
            clearLabel="Not set"
            models={models}
            providerLabel={providerLabel}
            manage={manage}
            save={async (next) => {
              const saved = await api.patchSettings({
                models: { workers: workerModelPatch(id, next) },
              });
              return saved.models?.workers?.[id] ?? null;
            }}
          />
        ))}
      </div>
    </section>
  );
}

function ModelsTab({
  view,
  target,
  navKey,
  onOpenProviders,
  onOpenModels,
}: {
  view: ModelSettingsView;
  target?: string;
  navKey: number;
  onOpenProviders: (providerId?: string) => void;
  onOpenModels: () => void;
}) {
  const { t } = useI18n();
  const daily = view === "daily";
  const [revision, setRevision] = useState(0);
  const { data: settings, error: settingsError } = useQuery(api.getSettings, revision, daily);
  const { data: catalog, error: modelError } = useModelCatalog(daily ? "available" : undefined);
  const setup = daily && catalog?.models.length === 0;
  const [adding, setAdding] = useState(false);
  const { data: providerList, error: listError } = useQuery(api.listProviders, revision, daily);
  const providerCatalog = useQuery(api.getProviderCatalog, 0, setup || adding);
  const [focusRouter, setFocusRouter] = useState(false);
  const [focusProvider, setFocusProvider] = useState<string>();
  const backRef = useRef<HTMLButtonElement>(null);
  const routerRowRef = useRef<HTMLDivElement>(null);
  const addProviderRef = useRef<HTMLButtonElement>(null);
  const dailyRef = useRef<HTMLDivElement>(null);
  const returnProvider = useRef<string | undefined>(undefined);
  const previousView = useRef(view);
  const providerNames = useMemo(() => {
    const names = new Map(providerList?.providers.map((p) => [p.id, providerName(p, t)]));
    return (provider: string) => names.get(provider) ?? provider;
  }, [providerList, t]);

  useEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    if (view === "providers") {
      backRef.current?.focus({ preventScroll: true });
    } else if (returnProvider.current) {
      setFocusProvider(returnProvider.current);
      returnProvider.current = undefined;
    } else {
      setFocusRouter(true);
    }
  }, [view]);

  useEffect(() => {
    if (!daily || !focusRouter || !catalog?.models.length) return;
    const trigger = routerRowRef.current?.querySelector<HTMLButtonElement>(".model-slot-trigger");
    trigger?.focus({ preventScroll: true });
    setFocusRouter(false);
  }, [daily, focusRouter, catalog]);

  useEffect(() => {
    if (!daily || !focusProvider || !providerList || !catalog?.models.length) return;
    const rows = dailyRef.current?.querySelectorAll<HTMLButtonElement>("[data-provider-row]");
    const target = Array.from(rows ?? []).find((row) => row.dataset.providerRow === focusProvider);
    (target ?? addProviderRef.current)?.focus({ preventScroll: true });
    setFocusProvider(undefined);
  }, [daily, focusProvider, providerList, catalog]);

  if (view === "providers") {
    return (
      <>
        <div className="settings-subview-bar">
          <button ref={backRef} type="button" className="button" onClick={onOpenModels}>
            <ArrowLeft aria-hidden="true" /> {t("Models")}
          </button>
        </div>
        <ProvidersTab
          key={`${target ?? ""}:${navKey}`}
          initialProvider={target}
          editModels={onOpenModels}
        />
      </>
    );
  }

  const error = settingsError || modelError;
  if (error) return <ErrorLine message={error} />;
  if (!settings || !catalog) return <Loading />;

  function added(provider: ProviderDetail) {
    setAdding(false);
    invalidateModelCatalog();
    refreshReadiness();
    setRevision((value) => value + 1);
    if (addedProviderNeedsDetail(provider)) onOpenProviders(provider.id);
    else setFocusRouter(true);
  }

  const { models } = catalog;
  if (!models.length) {
    if (listError) return <ErrorLine message={listError} />;
    if (!providerList) return <Loading />;
    return (
      <div className="models-settings">
        <section
          className="settings-group settings-model-setup"
          aria-label={t("Connect a provider")}
        >
          <div className="settings-section-head mb-3">
            <h4>{t("Connect a provider")}</h4>
            {providerList.providers.length > 0 && (
              <button type="button" className="button" onClick={() => onOpenProviders()}>
                {t("Manage providers…")}
              </button>
            )}
          </div>
          <AddProvider
            catalog={providerCatalog.data}
            taken={new Set(providerList.providers.map(({ id }) => id))}
            added={added}
            error={providerCatalog.error}
          />
        </section>
      </div>
    );
  }
  const manage = () => {
    returnProvider.current = undefined;
    onOpenProviders();
  };
  const providers = providerList ? configuredProviders(providerList.providers, "") : [];
  return (
    <div className="models-settings" ref={dailyRef}>
      <div className="models-columns" aria-hidden="true">
        <span />
        <span>{t("Choose model")}</span>
        <span>{t("Thinking effort")}</span>
      </div>
      <section className="models-group models-router-group" aria-label={t("Router")}>
        <div className="models-card">
          <RouterModel
            settings={settings}
            models={models}
            providerLabel={providerNames}
            manage={manage}
            rowRef={routerRowRef}
          />
        </div>
      </section>
      <WorkerSection
        initialWorkers={settings.models?.workers}
        models={models}
        providerLabel={providerNames}
        manage={manage}
      />
      <section className="models-group models-providers-group" aria-label={t("Providers")}>
        <div className="models-group-head">
          <h4>{t("Providers")}</h4>
          <button
            ref={addProviderRef}
            type="button"
            className="models-add-provider"
            onClick={() => setAdding(true)}
          >
            <Plus aria-hidden="true" className="size-3.5" /> {t("Add")}
          </button>
        </div>
        <div className="models-card">
          {!providerList && !listError && <Loading />}
          {providers.map((provider) => (
            <button
              type="button"
              key={provider.id}
              className="models-provider-row"
              data-provider-row={provider.id}
              onClick={() => {
                returnProvider.current = provider.id;
                onOpenProviders(provider.id);
              }}
            >
              <span className="models-provider-name truncate">{providerName(provider, t)}</span>
              {!provider.configured && (
                <span className="models-provider-note">{t("Not configured")}</span>
              )}
              <span className="models-provider-count">
                {t("{count} models", { count: provider.modelCount })}
              </span>
              <ChevronRight aria-hidden="true" />
            </button>
          ))}
        </div>
        <ErrorLine message={listError} />
      </section>
      {adding && (
        <AddProviderDialog
          catalog={providerCatalog.data}
          taken={new Set(providerList?.providers.map(({ id }) => id) ?? [])}
          added={added}
          error={providerCatalog.error}
          close={() => setAdding(false)}
        />
      )}
    </div>
  );
}

const SKILL_PROBLEMS = {
  error: "The skill {name} can’t be used until its file is fixed.",
  warning: "The skill {name} works, but its file needs fixing.",
  collision: "More than one skill is called {name}. Only one is used.",
} as const satisfies Record<SkillsListResponse["diagnostics"][number]["type"], LocaleKey>;

function skillProblem(diagnostic: SkillsListResponse["diagnostics"][number]): Problem {
  const { type, path, message, skillName } = diagnostic;
  return {
    text: SKILL_PROBLEMS[type],
    params: { name: skillName ?? path },
    detail: `${message}\n${path}`,
  };
}

const skillModes = [
  ["model", "Auto"],
  ["user", "Manual"],
  ["disabled", "Off"],
] as const satisfies readonly (readonly [SkillTriggerMode, LocaleKey])[];

const globalSkills = api.skills(undefined);

function SkillsTab() {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const action = useAction();
  const { data: loaded, error } = useQuery(globalSkills.list, revision);
  const [latest, setLatest] = useState<SkillsListResponse>();
  useEffect(() => {
    if (loaded) setLatest(loaded);
  }, [loaded]);
  const data = loaded ?? latest;
  const [search, setSearch] = useState("");
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const skills = data?.skills.filter(({ name, description }) =>
    words.every((word) => `${name} ${description}`.toLowerCase().includes(word)),
  );
  return (
    <div className="grid">
      <ErrorLine message={action.error || error} />
      {!data && !error && <Loading />}
      {data && data.skills.length > SEARCH_THRESHOLD && (
        <div className="settings-search mb-2">
          <Search />
          <input
            type="search"
            name="skillSearch"
            aria-label={t("Search skills")}
            placeholder={t("Search skills")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      )}
      {skills && !skills.length && (
        <Empty>{t(words.length ? "No matching skills." : "No skills found.")}</Empty>
      )}
      {skills?.map((skill) => (
        <div className="skill-row" key={skill.path}>
          <div className="skill-name">
            <span className="truncate font-medium">{skill.name}</span>
            {skill.description && (
              <span className="skill-description" title={skill.description}>
                {skill.description}
              </span>
            )}
            <span className="skill-source" title={skill.path}>
              {skill.path}
            </span>
          </div>
          <fieldset className="segments skill-modes" aria-label={skill.name} disabled={action.busy}>
            {skillModes.map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className="tab"
                aria-pressed={skill.effectiveMode === mode}
                onClick={() => {
                  if (skill.effectiveMode === mode) return;
                  void action.run(async () => {
                    const policy = { ...data?.globalPolicy };
                    if (mode === skill.defaultMode) delete policy[skill.name];
                    else policy[skill.name] = mode;
                    await globalSkills.putPolicy({ policy });
                    setRevision((value) => value + 1);
                  });
                }}
              >
                {t(label)}
              </button>
            ))}
          </fieldset>
        </div>
      ))}
      {data?.diagnostics.map((diagnostic) => (
        <ErrorLine key={diagnostic.path + diagnostic.message} message={skillProblem(diagnostic)} />
      ))}
    </div>
  );
}

const settingsTabs = [
  ["general", "General", Settings2],
  ["models", "Models", Workflow],
  ["skills", "Skills", Sparkles],
  ["mcp", "MCP", Plug],
  ["usage", "Usage", BarChart3],
] as const;

function NeedsAttention({
  problems,
  location,
  projects,
  open,
  editProject,
}: {
  problems: readonly ReadinessProblem[];
  location: SettingsLocation;
  projects: ProjectSummary[];
  open: (tab: SettingsSection, target?: string) => void;
  editProject: (id: ProjectId) => void;
}) {
  const { t } = useI18n();
  if (!problems.length) return null;
  return (
    <section className="settings-attention" aria-label={t("Configuration issues")}>
      {problems.map(({ problem, section, provider, projectId }) => {
        const project = projects.find(({ id }) => id === projectId);
        const text = problemText(problem, t);
        const action = attentionTarget(location, { section, provider });
        return (
          <div key={`${projectId ?? ""} ${text}`}>
            <CircleAlert aria-hidden="true" />
            <p>
              {project && <strong>{project.title} · </strong>}
              {text}
            </p>
            {project ? (
              <button type="button" className="button" onClick={() => editProject(project.id)}>
                {t("Project settings")}
              </button>
            ) : (
              action && (
                <button
                  type="button"
                  className="button"
                  onClick={() => open(action.section, action.target)}
                >
                  {t(
                    action.section === "providers"
                      ? "Open provider settings"
                      : "Open model settings",
                  )}
                </button>
              )
            )}
          </div>
        );
      })}
    </section>
  );
}

export function Settings({
  initialTab = "general",
  initialTarget,
  problems = [],
  projects,
  activeProjectId,
  editProject,
  close,
}: {
  initialTab?: SettingsSection;
  initialTarget?: string;
  problems?: readonly ReadinessProblem[];
  projects: ProjectSummary[];
  activeProjectId?: ProjectId;
  editProject: (id: ProjectId) => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<SettingsLocation & { navKey: number }>(() => ({
    ...settingsLocation(initialTab, initialTarget),
    navKey: 0,
  }));
  const { tab, modelView, target, navKey } = view;
  const location: SettingsLocation = { tab, modelView, target };
  const unsaved = useFormsDirty();
  const open = (next: SettingsSection, nextTarget?: string) => {
    leaveForms(() =>
      setView((current) => ({
        ...settingsLocation(next, nextTarget),
        navKey: current.navKey + 1,
      })),
    );
  };
  const titleId = useId();
  const label = settingsTabs.find(([id]) => id === tab)?.[1] ?? "General";
  const providersPage = tab === "models" && modelView === "providers";
  return (
    <Dialog wide title={t("Settings")} onClose={close}>
      <nav className="settings-tabs" aria-label={t("Settings sections")}>
        {settingsTabs.map(([item, label, Icon]) => (
          <button
            type="button"
            className="row"
            key={item}
            aria-current={tab === item}
            data-autofocus={tab === item || undefined}
            onClick={() => {
              if (item !== tab || (item === "models" && modelView !== "daily")) open(item);
            }}
          >
            <Icon aria-hidden="true" />
            {t(label)}
            {unsaved && tab === item && (
              <span
                className="attention-dot"
                role="img"
                aria-label={t("Unsaved changes")}
                title={t("Unsaved changes")}
              />
            )}
          </button>
        ))}
      </nav>
      <section
        className={
          providersPage || tab === "mcp"
            ? "settings-content settings-split-page"
            : tab === "models"
              ? "settings-content settings-content-models scroll"
              : "settings-content scroll"
        }
        key={tab}
        aria-labelledby={titleId}
      >
        <h3 id={titleId} className="settings-page-title">
          {t(label)}
        </h3>
        <NeedsAttention
          problems={problemsElsewhere(
            problems,
            tab === "models" ? (providersPage ? "providers" : "models") : tab,
            !projects.length,
          )}
          location={location}
          projects={projects}
          open={open}
          editProject={editProject}
        />
        <PanelBoundary resetKeys={[activeProjectId, tab, modelView]}>
          {tab === "general" && <GeneralTab target={target} />}
          {tab === "models" && (
            <ModelsTab
              view={modelView}
              target={target}
              navKey={navKey}
              onOpenProviders={(providerId) => open("providers", providerId)}
              onOpenModels={() => open("models")}
            />
          )}
          {tab === "skills" && <SkillsTab />}
          {tab === "mcp" && <McpTab />}
          {tab === "usage" && <UsageTab projects={projects} activeProjectId={activeProjectId} />}
        </PanelBoundary>
      </section>
    </Dialog>
  );
}
