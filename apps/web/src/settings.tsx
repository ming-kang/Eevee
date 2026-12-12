import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  type EngineSettings,
  MAX_CONTEXT_RATIO,
  MIN_CONTEXT_RATIO,
  type ModelChoice,
  type ModelInfo,
  type ModelProfilesDocument,
  type ModelSlotsPatch,
  type ProjectSummary,
  type SkillTriggerMode,
} from "@eevee/protocol";
import { BarChart3, Cpu, Plug, Plus, Settings2, Sparkles, Trash2, Workflow, X } from "lucide-react";
import { useId, useState } from "react";
import { api, invalidateQueryCache, useAction, useQuery } from "./api.ts";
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
import { ProvidersTab } from "./providers/workspace.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { SettingsForm } from "./settings-form.tsx";
import { GeneralTab } from "./settings-general.tsx";
import { UsageTab } from "./settings-usage.tsx";
import { showToast } from "./toast.tsx";
import { Dialog, Empty, ErrorLine } from "./ui.tsx";

const roles = [
  ["router", "Router"],
  ["worker", "Worker"],
  ["dreamer", "Dreamer"],
] as const;

function Roles({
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
  const [choices, setChoices] = useState({
    router: settings.models?.router ?? null,
    worker: settings.models?.worker ?? null,
    dreamer: settings.models?.dreamer ?? null,
  });

  function updateRole(role: (typeof roles)[number][0], model: ModelChoice | null) {
    const previous = choices[role];
    setChoices((current) => ({ ...current, [role]: model }));
    void action.run(async () => {
      try {
        const saved = await api.patchSettings({ models: { [role]: model } as ModelSlotsPatch });
        setChoices({
          router: saved.models?.router ?? null,
          worker: saved.models?.worker ?? null,
          dreamer: saved.models?.dreamer ?? null,
        });
        invalidateQueryCache("settings");
        refreshReadiness();
        showToast("Settings saved");
      } catch (error) {
        setChoices((current) => ({ ...current, [role]: previous }));
        throw error;
      }
    });
  }

  return (
    <div className="stack">
      <div>
        {roles.map(([role, label]) => (
          <section className="settings-inline-row" key={role} aria-label={t(label)}>
            <h4>{t(label)}</h4>
            <ModelCascader
              value={choices[role]}
              models={models}
              placement="down"
              allowDefault
              disabled={action.busy}
              manage={manage}
              onChange={(model) => updateRole(role, model)}
            />
          </section>
        ))}
      </div>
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

  function saveBuiltin(id: BuiltinProfileId, model: ModelChoice | null) {
    const previous = persisted;
    const next = updateBuiltinProfileModel(previous, id, model);
    setPersisted(next);
    void builtinAction.run(async () => {
      try {
        const saved = await api.putModelProfiles(next);
        invalidateQueryCache("model-profiles");
        setPersisted(saved);
        refreshReadiness();
        showToast("Settings saved");
      } catch (error) {
        setPersisted(previous);
        throw error;
      }
    });
  }

  const showCustomForm = custom.length > 0 || persistedCustom.length > 0;

  return (
    <div className="stack">
      <h3>{t("Worker profiles")}</h3>
      <div>
        {builtins.map((profile) => (
          <section className="settings-inline-row" key={profile.id} aria-label={profile.id}>
            <h4 title={profile.description}>{profile.id}</h4>
            <div className="settings-profile-actions">
              <ModelCascader
                value={profile.model}
                models={models}
                placement="down"
                emptyLabel="Not set"
                disabled={builtinAction.busy}
                manage={manage}
                onChange={(model) => saveBuiltin(profile.id, model)}
              />
              <button
                type="button"
                className="icon"
                aria-label={`${t("Clear model")}: ${profile.id}`}
                title={t("Clear model")}
                disabled={!profile.model || builtinAction.busy}
                onClick={() => saveBuiltin(profile.id, null)}
              >
                <X />
              </button>
            </div>
          </section>
        ))}
      </div>
      <ErrorLine message={builtinAction.error} />
      <div className="settings-custom-profiles">
        {showCustomForm && (
          <SettingsForm
            label="Save profiles"
            values={custom}
            disabled={builtinAction.busy}
            save={async () => {
              const validated = validateCustomProfiles(custom, t);
              const next = replaceCustomModelProfiles(persisted, validated);
              const saved = await api.putModelProfiles(next);
              invalidateQueryCache("model-profiles");
              setPersisted(saved);
            }}
          >
            {custom.map((profile) => {
              const update = (fields: Partial<typeof profile>) =>
                setCustom((current) =>
                  current.map((item) => (item.key === profile.key ? { ...item, ...fields } : item)),
                );
              return (
                <section key={profile.key} className="settings-profile">
                  <input
                    name={`customProfileId-${profile.key}`}
                    aria-label={t("Profile name")}
                    placeholder={t("Profile name")}
                    required
                    value={profile.id}
                    onChange={(event) => update({ id: event.target.value })}
                  />
                  <input
                    name={`customProfileDescription-${profile.key}`}
                    aria-label={t("Description")}
                    placeholder={t("Description")}
                    required
                    value={profile.description}
                    onChange={(event) => update({ description: event.target.value })}
                  />
                  <div className="settings-profile-model">
                    <ModelCascader
                      value={profile.model}
                      models={models}
                      placement="down"
                      manage={manage}
                      onChange={(model) => update({ model })}
                    />
                  </div>
                  <button
                    className="icon"
                    type="button"
                    aria-label={t("Remove profile")}
                    title={t("Remove profile")}
                    onClick={() => setCustom(custom.filter((item) => item.key !== profile.key))}
                  >
                    <Trash2 />
                  </button>
                </section>
              );
            })}
          </SettingsForm>
        )}
        <button
          type="button"
          className="button justify-self-start"
          onClick={() => {
            setCustom([...custom, { key: nextKey, id: "", model: null, description: "" }]);
            setNextKey(nextKey + 1);
          }}
        >
          <Plus /> {t("Add profile")}
        </button>
      </div>
    </div>
  );
}

const loadModels = (signal: AbortSignal) => api.listModels({ available: true, signal });

const contextBudgetFields = [
  {
    field: "routerContextTokens",
    label: "Router context tokens",
    kind: "tokens",
    placeholder: DEFAULT_ROUTER_CONTEXT_TOKENS.toLocaleString(),
  },
  {
    field: "routerMemoryViewRatio",
    label: "Router memory view ratio",
    kind: "ratio",
    placeholder: formatPercent(DEFAULT_ROUTER_MEMORY_VIEW_RATIO),
  },
  {
    field: "workerContextTokens",
    label: "Worker context tokens",
    kind: "tokens",
    placeholder: DEFAULT_WORKER_CONTEXT_TOKENS.toLocaleString(),
  },
  {
    field: "workerKeepRecentRatio",
    label: "Worker keep recent ratio",
    kind: "ratio",
    placeholder: formatPercent(DEFAULT_WORKER_KEEP_RECENT_RATIO),
  },
] as const satisfies readonly {
  field: keyof EngineSettings;
  label: LocaleKey;
  kind: "tokens" | "ratio";
  placeholder: string;
}[];

type ContextBudgetField = (typeof contextBudgetFields)[number]["field"];

function formatPercent(ratio: number) {
  return String(Number((ratio * 100).toFixed(2)));
}

function validPercent(text: string) {
  const percent = Number(text);
  return (
    /^\d+(\.\d{1,2})?$/.test(text) &&
    percent >= MIN_CONTEXT_RATIO * 100 &&
    percent <= MAX_CONTEXT_RATIO * 100
  );
}

function ContextBudget({ settings }: { settings: EngineSettings }) {
  const { t } = useI18n();
  const initial: Record<ContextBudgetField, string> = {
    routerContextTokens: settings.routerContextTokens?.toString() ?? "",
    routerMemoryViewRatio:
      settings.routerMemoryViewRatio === undefined
        ? ""
        : formatPercent(settings.routerMemoryViewRatio),
    workerContextTokens: settings.workerContextTokens?.toString() ?? "",
    workerKeepRecentRatio:
      settings.workerKeepRecentRatio === undefined
        ? ""
        : formatPercent(settings.workerKeepRecentRatio),
  };
  const [saved, setSaved] = useState(initial);
  const [values, setValues] = useState(initial);
  const dirty = contextBudgetFields.some(({ field }) => values[field] !== saved[field]);

  function parseTokens(value: string) {
    const text = value.trim();
    if (!text) return null;
    const count = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(count) || count <= 0) {
      throw new Error(t("Enter a positive whole number of tokens."));
    }
    return count;
  }

  function parseRatio(value: string) {
    const text = value.trim().replace(/%$/, "").trim();
    if (!text) return null;
    if (!validPercent(text)) throw new Error(t("Enter a percentage from 1 to 85."));
    return Number((Number(text) / 100).toFixed(4));
  }

  return (
    <section>
      <h3>{t("Context budget")}</h3>
      <SettingsForm
        disabled={!dirty}
        values={values}
        save={async () => {
          const patch = Object.fromEntries(
            contextBudgetFields
              .filter(({ field }) => values[field] !== saved[field])
              .map(({ field, kind }) => [
                field,
                kind === "ratio" ? parseRatio(values[field]) : parseTokens(values[field]),
              ]),
          );
          await api.patchSettings(patch);
          invalidateQueryCache("settings");
          setSaved(values);
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {contextBudgetFields.map(({ field, label, kind, placeholder }) => {
            const text = values[field].trim().replace(/%$/, "").trim();
            const invalid = kind === "ratio" && text !== "" && !validPercent(text);
            return (
              <label key={field} className={kind === "ratio" ? "settings-percent" : undefined}>
                {t(label)}
                <input
                  name={field}
                  inputMode={kind === "ratio" ? "decimal" : "numeric"}
                  placeholder={placeholder}
                  aria-invalid={invalid || undefined}
                  value={values[field]}
                  onChange={(event) => setValues({ ...values, [field]: event.target.value })}
                />
                {kind === "ratio" && <span aria-hidden="true">%</span>}
              </label>
            );
          })}
        </div>
      </SettingsForm>
    </section>
  );
}

function ModelsTab({ manage }: { manage: () => void }) {
  const { t } = useI18n();
  const { data: settings, error: settingsError } = useQuery(api.getSettings);
  const { data: profiles, error: profilesError } = useQuery(api.getModelProfiles);
  const { data: models, error: modelError } = useQuery(loadModels);
  return (
    <div className="settings-model-sections">
      <section>
        <h3>{t("Default models")}</h3>
        <ErrorLine message={settingsError || modelError} />
        {settings && models ? (
          <Roles settings={settings} models={models.models} manage={manage} />
        ) : (
          !settingsError && !modelError && <Empty>{t("Loading…")}</Empty>
        )}
      </section>
      <section>
        {profiles && models ? (
          <ProfileEditor document={profiles} models={models.models} manage={manage} />
        ) : (
          <>
            <h3>{t("Worker profiles")}</h3>
            <ErrorLine message={profilesError} />
            {!profilesError && !modelError && <Empty>{t("Loading…")}</Empty>}
          </>
        )}
      </section>
      {settings && <ContextBudget settings={settings} />}
    </div>
  );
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
  const { data, error } = useQuery(globalSkills.list, revision);
  return (
    <div className="grid">
      <ErrorLine message={action.error || error} />
      {data && !data.skills.length && <Empty>{t("No skills found.")}</Empty>}
      {data?.skills.map((skill) => (
        <div className="skill-row" key={skill.path}>
          <div className="skill-name">
            <span className="truncate font-medium">{skill.name}</span>
            {skill.description && (
              <span className="skill-description" title={skill.description}>
                {skill.description}
              </span>
            )}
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
                    const policy = { ...data.globalPolicy };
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
        <ErrorLine key={diagnostic.path + diagnostic.message} message={diagnostic.message} />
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

export function Settings({
  initialTab = "general",
  projects,
  activeProjectId,
  close,
}: {
  initialTab?: SettingsSection;
  projects: ProjectSummary[];
  activeProjectId?: string;
  close: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState(initialTab);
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
            onClick={() => setTab(item)}
          >
            <Icon aria-hidden="true" />
            {t(label)}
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
        <PanelBoundary resetKeys={[activeProjectId, tab]}>
          {tab === "general" && <GeneralTab />}
          {tab === "providers" && <ProvidersTab />}
          {tab === "models" && <ModelsTab manage={() => setTab("providers")} />}
          {tab === "skills" && <SkillsTab />}
          {tab === "mcp" && <McpTab />}
          {tab === "usage" && <UsageTab projects={projects} activeProjectId={activeProjectId} />}
        </PanelBoundary>
      </section>
    </Dialog>
  );
}
