import type {
  EngineSettings,
  ModelChoice,
  ModelInfo,
  ProjectId,
  ProjectSummary,
  ProviderDetail,
  SkillsListResponse,
  SkillTriggerMode,
  WorkerModels,
  WorkerProfile,
} from "@eevee/protocol";
import { WORKER_PROFILE_DESCRIPTIONS, WORKER_PROFILES } from "@eevee/protocol";
import {
  ArrowLeft,
  BarChart3,
  CircleAlert,
  Plug,
  Search,
  Settings2,
  Sparkles,
  Workflow,
} from "lucide-react";
import { type Ref, useEffect, useId, useRef, useState } from "react";
import { api, invalidateModelCatalog, useAction, useModelCatalog, useQuery } from "./api.ts";
import { type Problem, problemText } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { McpTab } from "./mcp/workspace.tsx";
import { ModelCascader } from "./model-picker.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { SEARCH_THRESHOLD } from "./provider-form.ts";
import { AddProvider } from "./providers/add-provider.tsx";
import { ProvidersTab } from "./providers/workspace.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { problemsElsewhere, type ReadinessProblem } from "./readiness-core.ts";
import { GeneralTab } from "./settings-general.tsx";
import { workerModelPatch } from "./settings-general-core.ts";
import {
  addedProviderNeedsDetail,
  attentionTarget,
  type ModelSettingsView,
  type SettingsLocation,
  type SettingsSection,
  settingsLocation,
} from "./settings-models-core.ts";
import { UsageTab } from "./settings-usage.tsx";
import { Dialog, Empty, ErrorLine, Loading } from "./ui.tsx";
import { leaveForms, useFormsDirty } from "./unsaved-forms.tsx";

export type { SettingsSection } from "./settings-models-core.ts";

function RouterModel({
  settings,
  models,
  manage,
  rowRef,
}: {
  settings: EngineSettings;
  models: ModelInfo[];
  manage: () => void;
  rowRef?: Ref<HTMLDivElement>;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [choice, setChoice] = useState(settings.models?.router ?? null);

  function choose(model: ModelChoice | null) {
    setChoice(model);
    void action.run(async () => {
      try {
        const saved = await api.patchSettings({ models: { router: model } });
        setChoice(saved.models?.router ?? null);
        refreshReadiness();
      } catch (error) {
        setChoice(choice);
        throw error;
      }
    });
  }

  return (
    <>
      <div ref={rowRef} className="settings-model-row">
        <div className="settings-row-label">
          <strong>{t("Router")}</strong>
        </div>
        <ModelCascader
          label={t("Router model")}
          allowDefault
          emptyLabel="Not selected"
          value={choice}
          models={models}
          manage={manage}
          disabled={action.busy}
          onChange={choose}
        />
      </div>
      <ErrorLine message={action.error} />
    </>
  );
}

function WorkerSection({
  initialWorkers,
  models,
  manage,
}: {
  initialWorkers: WorkerModels | undefined;
  models: ModelInfo[];
  manage: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [workers, setWorkers] = useState(initialWorkers ?? {});

  function saveWorker(id: WorkerProfile, model: ModelChoice | null) {
    const previous = workers;
    const next = { ...workers };
    if (model) next[id] = model;
    else delete next[id];
    setWorkers(next);
    void action.run(async () => {
      try {
        const saved = await api.patchSettings({
          models: { workers: workerModelPatch(id, model) },
        });
        setWorkers(saved.models?.workers ?? {});
        refreshReadiness();
      } catch (error) {
        setWorkers(previous);
        throw error;
      }
    });
  }

  return (
    <section className="settings-group" aria-label={t("Worker")}>
      <h4>{t("Worker")}</h4>
      {WORKER_PROFILES.map((id) => (
        <div key={id} className="settings-model-row">
          <div className="settings-row-label">
            <strong>{id}</strong>
            <p>{t(WORKER_PROFILE_DESCRIPTIONS[id])}</p>
          </div>
          <ModelCascader
            label={id}
            allowDefault
            value={workers[id] ?? null}
            models={models}
            emptyLabel="Not set"
            disabled={action.busy}
            manage={manage}
            onChange={(next) => saveWorker(id, next)}
          />
        </div>
      ))}
      <ErrorLine message={action.error} />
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
  const { data: providerList, error: listError } = useQuery(api.listProviders, revision, setup);
  const providerCatalog = useQuery(api.getProviderCatalog, 0, setup);
  const [focusRouter, setFocusRouter] = useState(false);
  const backRef = useRef<HTMLButtonElement>(null);
  const routerRowRef = useRef<HTMLDivElement>(null);
  const previousView = useRef(view);

  useEffect(() => {
    if (previousView.current === view) return;
    previousView.current = view;
    if (view === "providers") backRef.current?.focus({ preventScroll: true });
    else setFocusRouter(true);
  }, [view]);

  useEffect(() => {
    if (!daily || !focusRouter || !catalog?.models.length) return;
    const trigger = routerRowRef.current?.querySelector<HTMLButtonElement>(".picker-trigger");
    trigger?.focus({ preventScroll: true });
    setFocusRouter(false);
  }, [daily, focusRouter, catalog]);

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
      <section className="settings-group settings-model-setup" aria-label={t("Connect a provider")}>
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
    );
  }
  const manage = () => onOpenProviders();
  return (
    <div className="settings-model-sections">
      <section className="settings-group" aria-label={t("Router")}>
        <RouterModel settings={settings} models={models} manage={manage} rowRef={routerRowRef} />
      </section>
      <WorkerSection initialWorkers={settings.models?.workers} models={models} manage={manage} />
      <div className="settings-model-actions">
        <button type="button" className="button" onClick={manage}>
          {t("Manage providers…")}
        </button>
      </div>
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
    <section className="settings-attention" aria-label={t("Needs attention")}>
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
