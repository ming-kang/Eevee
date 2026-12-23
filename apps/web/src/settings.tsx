import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  type EngineSettings,
  type ModelChoice,
  type ModelInfo,
  type ModelProfilesDocument,
  type ModelSlotsPatch,
  type ProjectId,
  type ProjectSummary,
  type SkillsListResponse,
  type SkillTriggerMode,
} from "@eevee/protocol";
import {
  BarChart3,
  CircleAlert,
  Cpu,
  Plug,
  Plus,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  Workflow,
} from "lucide-react";
import { type ComponentProps, useEffect, useId, useState } from "react";
import { api, useAction, useModelCatalog, useQuery } from "./api.ts";
import { type Problem, problemText } from "./error-messages.ts";
import { FieldError, useFormAction } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { McpTab } from "./mcp/workspace.tsx";
import { ModelCascader } from "./model-picker.tsx";
import {
  type BuiltinProfileId,
  replaceCustomModelProfiles,
  splitModelProfiles,
  updateBuiltinProfileModel,
  validateCustomProfiles,
} from "./model-profiles-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { SEARCH_THRESHOLD } from "./provider-form.ts";
import { ProvidersTab } from "./providers/workspace.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { problemsElsewhere, type ReadinessProblem } from "./readiness-core.ts";
import { SettingsForm } from "./settings-form.tsx";
import { GeneralTab } from "./settings-general.tsx";
import { UsageTab } from "./settings-usage.tsx";
import { Dialog, Empty, ErrorLine, Loading } from "./ui.tsx";
import { leaveForms, useFormsDirty, useUnsavedForm } from "./unsaved-forms.tsx";

function ModelRow({ label, ...picker }: ComponentProps<typeof ModelCascader> & { label: string }) {
  return (
    <div className="settings-inline-row">
      <h4>{label}</h4>
      <ModelCascader label={label} allowDefault {...picker} />
    </div>
  );
}

function RoleModel({
  slot,
  settings,
  ...row
}: {
  slot: "router" | "worker";
  settings: EngineSettings;
  label: string;
  emptyLabel: LocaleKey;
  models: ModelInfo[];
  manage: () => void;
}) {
  const action = useAction();
  const [choice, setChoice] = useState(settings.models?.[slot] ?? null);

  function choose(model: ModelChoice | null) {
    setChoice(model);
    void action.run(async () => {
      try {
        const saved = await api.patchSettings({ models: { [slot]: model } as ModelSlotsPatch });
        setChoice(saved.models?.[slot] ?? null);
        refreshReadiness();
      } catch (error) {
        setChoice(choice);
        throw error;
      }
    });
  }

  return (
    <>
      <ModelRow {...row} value={choice} disabled={action.busy} onChange={choose} />
      <ErrorLine message={action.error} />
    </>
  );
}

function ContextLimit({
  field,
  settings,
  fallback,
}: {
  field: "routerContextTokens" | "workerContextTokens";
  settings: EngineSettings;
  fallback: number;
}) {
  const { t } = useI18n();
  const id = useId();
  const action = useAction();
  const [saved, setSaved] = useState(settings[field]?.toString() ?? "");
  const [text, setText] = useState(saved);
  const next = text.trim();
  const valid =
    !next || (/^\d+$/.test(next) && Number.isSafeInteger(Number(next)) && Number(next) > 0);
  useUnsavedForm(next !== saved);

  function commit() {
    if (!valid || next === saved) return;
    setSaved(next);
    void action.run(async () => {
      try {
        await api.patchSettings({ [field]: next ? Number(next) : null });
      } catch (error) {
        setSaved(saved);
        throw error;
      }
    });
  }

  return (
    <div className="settings-inline-row">
      <h4 id={id}>{t("Context Size")}</h4>
      <input
        name={field}
        className="settings-token-input"
        inputMode="numeric"
        aria-labelledby={id}
        aria-invalid={!valid || undefined}
        aria-describedby={valid ? undefined : `${id}-error`}
        placeholder={fallback.toLocaleString()}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
      />
      <FieldError
        id={`${id}-error`}
        message={valid ? undefined : t("Enter a positive whole number of tokens.")}
      />
      <ErrorLine message={action.error} />
    </div>
  );
}

function ProfileEditor({
  document,
  models,
  manage,
}: {
  document: ModelProfilesDocument;
  models: ModelInfo[];
  manage: () => void;
}) {
  const { t } = useI18n();
  const builtinAction = useAction();
  const [persisted, setPersisted] = useState(document);
  const { builtins, custom: persistedCustom } = splitModelProfiles(persisted.profiles);
  const [custom, setCustom] = useState<
    { key: number; id: string; model: ModelChoice | null; description: string }[]
  >(() => persistedCustom.map((profile, key) => ({ ...profile, key })));
  const [nextKey, setNextKey] = useState(persistedCustom.length);
  const form = useFormAction();

  function saveBuiltin(id: BuiltinProfileId, model: ModelChoice | null) {
    const previous = persisted;
    const next = updateBuiltinProfileModel(previous, id, model);
    setPersisted(next);
    void builtinAction.run(async () => {
      try {
        const saved = await api.putModelProfiles(next);
        setPersisted(saved);
        refreshReadiness();
      } catch (error) {
        setPersisted(previous);
        throw error;
      }
    });
  }

  const showCustomForm = custom.length > 0 || persistedCustom.length > 0;

  return (
    <section aria-label={t("Worker Profile")}>
      <header className="settings-section-head">
        <h3>{t("Worker Profile")}</h3>
        <button
          type="button"
          className="button"
          onClick={() => {
            setCustom([...custom, { key: nextKey, id: "", model: null, description: "" }]);
            setNextKey(nextKey + 1);
          }}
        >
          <Plus /> {t("Add profile")}
        </button>
      </header>
      {builtins.map(({ id, description, model }) => (
        <div key={id} className="settings-profile">
          <h4>{id}</h4>
          <p>{description}</p>
          {model && (
            <button
              type="button"
              className="icon"
              aria-label={`${t("Reset")} · ${id}`}
              title={t("Reset")}
              disabled={builtinAction.busy}
              onClick={() => saveBuiltin(id, null)}
            >
              <RotateCcw />
            </button>
          )}
          <ModelCascader
            label={id}
            allowDefault
            value={model}
            models={models}
            emptyLabel="Not set"
            disabled={builtinAction.busy}
            manage={manage}
            onChange={(next) => saveBuiltin(id, next)}
          />
        </div>
      ))}
      <ErrorLine message={builtinAction.error} />
      {showCustomForm && (
        <SettingsForm
          form={form}
          values={custom}
          reset={setCustom}
          disabled={builtinAction.busy}
          save={async () => {
            const validated = validateCustomProfiles(custom, t);
            const next = replaceCustomModelProfiles(persisted, validated);
            const saved = await api.putModelProfiles(next);
            setPersisted(saved);
          }}
        >
          {custom.map((profile, index) => {
            const errorId = form.errorId(`${index}`);
            const error =
              form.issues[`${index}-id`] ??
              form.issues[`${index}-description`] ??
              form.issues[`${index}-model`];
            const update = (fields: Partial<typeof profile>) =>
              setCustom((current) =>
                current.map((item) => (item.key === profile.key ? { ...item, ...fields } : item)),
              );
            return (
              <div key={profile.key} className="settings-profile">
                <input
                  name={`customProfileId-${profile.key}`}
                  {...form.field(`${index}-id`)}
                  aria-describedby={form.issues[`${index}-id`] ? errorId : undefined}
                  aria-label={t("Profile name")}
                  placeholder={t("Profile name")}
                  value={profile.id}
                  onChange={(event) => update({ id: event.target.value })}
                />
                <input
                  name={`customProfileDescription-${profile.key}`}
                  {...form.field(`${index}-description`)}
                  aria-describedby={form.issues[`${index}-description`] ? errorId : undefined}
                  aria-label={t("Description")}
                  placeholder={t("Description in English")}
                  value={profile.description}
                  onChange={(event) => update({ description: event.target.value })}
                />
                <button
                  className="icon"
                  type="button"
                  aria-label={t("Remove profile")}
                  title={t("Remove profile")}
                  onClick={() => {
                    setCustom(custom.filter((item) => item.key !== profile.key));
                    form.reset();
                  }}
                >
                  <Trash2 />
                </button>
                <ModelCascader
                  value={profile.model}
                  models={models}
                  manage={manage}
                  error={form.issueText(`${index}-model`)}
                  onChange={(model) => {
                    update({ model });
                    form.clear(`${index}-model`);
                  }}
                />
                <FieldError id={errorId} message={error} />
              </div>
            );
          })}
        </SettingsForm>
      )}
    </section>
  );
}

function ModelsTab({ manage }: { manage: () => void }) {
  const { t } = useI18n();
  const { data: settings, error: settingsError } = useQuery(api.getSettings);
  const { data: profiles, error: profilesError } = useQuery(api.getModelProfiles);
  const { data: catalog, error: modelError } = useModelCatalog("available");
  const error = settingsError || modelError;
  if (error) return <ErrorLine message={error} />;
  if (!settings || !catalog) return <Loading />;
  const { models } = catalog;
  return (
    <div className="settings-model-sections">
      <section aria-label={t("Router")}>
        <h3>{t("Router")}</h3>
        <RoleModel
          slot="router"
          label={t("Model")}
          emptyLabel="Not selected"
          settings={settings}
          models={models}
          manage={manage}
        />
        <ContextLimit
          field="routerContextTokens"
          settings={settings}
          fallback={DEFAULT_ROUTER_CONTEXT_TOKENS}
        />
      </section>
      <section aria-label={t("Worker")}>
        <h3>{t("Worker")}</h3>
        <RoleModel
          slot="worker"
          label={t("Default model")}
          emptyLabel="Same as Router"
          settings={settings}
          models={models}
          manage={manage}
        />
        <ContextLimit
          field="workerContextTokens"
          settings={settings}
          fallback={DEFAULT_WORKER_CONTEXT_TOKENS}
        />
      </section>
      <ErrorLine message={profilesError} />
      {profiles ? (
        <ProfileEditor document={profiles} models={models} manage={manage} />
      ) : (
        !profilesError && <Loading />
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
          problems={problemsElsewhere(problems, tab)}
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
