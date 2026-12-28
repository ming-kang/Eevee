import type {
  EngineSettings,
  ModelChoice,
  ModelInfo,
  ProjectId,
  ProjectSummary,
  SkillsListResponse,
  SkillTriggerMode,
  WorkerModels,
  WorkerProfile,
} from "@eevee/protocol";
import { WORKER_PROFILE_DESCRIPTIONS, WORKER_PROFILES } from "@eevee/protocol";
import {
  BarChart3,
  CircleAlert,
  Cpu,
  Plug,
  Search,
  Settings2,
  Sparkles,
  Workflow,
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, useAction, useModelCatalog, useQuery } from "./api.ts";
import { type Problem, problemText } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { McpTab } from "./mcp/workspace.tsx";
import { ModelCascader } from "./model-picker.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { SEARCH_THRESHOLD } from "./provider-form.ts";
import { ProvidersTab } from "./providers/workspace.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { problemsElsewhere, type ReadinessProblem } from "./readiness-core.ts";
import { GeneralTab } from "./settings-general.tsx";
import { workerModelPatch } from "./settings-general-core.ts";
import { UsageTab } from "./settings-usage.tsx";
import { Dialog, Empty, ErrorLine, Loading } from "./ui.tsx";
import { leaveForms, useFormsDirty } from "./unsaved-forms.tsx";

function RouterModel({
  settings,
  models,
  manage,
}: {
  settings: EngineSettings;
  models: ModelInfo[];
  manage: () => void;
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
      <div className="settings-model-row">
        <span>{t("Model")}</span>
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

function ModelsTab({ manage }: { manage: () => void }) {
  const { t } = useI18n();
  const { data: settings, error: settingsError } = useQuery(api.getSettings);
  const { data: catalog, error: modelError } = useModelCatalog("available");
  const error = settingsError || modelError;
  if (error) return <ErrorLine message={error} />;
  if (!settings || !catalog) return <Loading />;
  const { models } = catalog;
  return (
    <div className="settings-model-sections">
      <section className="settings-group" aria-label={t("Router")}>
        <h4>{t("Router")}</h4>
        <RouterModel settings={settings} models={models} manage={manage} />
      </section>
      <WorkerSection initialWorkers={settings.models?.workers} models={models} manage={manage} />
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
  ["providers", "Providers", Cpu],
  ["models", "Models", Workflow],
  ["skills", "Skills", Sparkles],
  ["mcp", "MCP", Plug],
  ["usage", "Usage", BarChart3],
] as const;

export type SettingsSection = (typeof settingsTabs)[number][0];

function NeedsAttention({
  problems,
  tab,
  projects,
  open,
  editProject,
}: {
  problems: readonly ReadinessProblem[];
  tab: SettingsSection;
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
              section &&
              section !== tab && (
                <button type="button" className="button" onClick={() => open(section, provider)}>
                  {t(section === "providers" ? "Open provider settings" : "Open model settings")}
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
  const [{ tab, target }, setView] = useState({ tab: initialTab, target: initialTarget });
  const unsaved = useFormsDirty();
  const open = (next: SettingsSection, target?: string) => {
    if (next !== tab) leaveForms(() => setView({ tab: next, target }));
  };
  const titleId = useId();
  const label = settingsTabs.find(([id]) => id === tab)?.[1] ?? "General";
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
            onClick={() => open(item)}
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
          tab === "providers" || tab === "mcp"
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
          problems={problemsElsewhere(problems, tab, !projects.length)}
          tab={tab}
          projects={projects}
          open={open}
          editProject={editProject}
        />
        <PanelBoundary resetKeys={[activeProjectId, tab]}>
          {tab === "general" && <GeneralTab target={target} />}
          {tab === "providers" && <ProvidersTab initialProvider={target} />}
          {tab === "models" && <ModelsTab manage={() => open("providers")} />}
          {tab === "skills" && <SkillsTab />}
          {tab === "mcp" && <McpTab />}
          {tab === "usage" && <UsageTab projects={projects} activeProjectId={activeProjectId} />}
        </PanelBoundary>
      </section>
    </Dialog>
  );
}
