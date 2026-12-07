import {
  type EngineSettings,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type McpServerSnapshot,
  type ModelChoice,
  type ModelInfo,
  type ModelProfile,
  type ModelProfilesDocument,
  parseWithSchema,
  type SkillTriggerMode,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "@eevee/protocol";
import { Blocks, Cpu, Palette, Plug, Plus, Sparkles, Trash2, Workflow } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { Appearance } from "./appearance.tsx";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { ModelCascader } from "./model-picker.tsx";
import { ProvidersTab } from "./providers/workspace.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { showToast } from "./toast.tsx";
import { Dialog, Empty, ErrorLine } from "./ui.tsx";

function SettingsForm({
  save,
  children,
  disabled,
  label = "Save",
  values,
}: {
  save: () => Promise<void>;
  children: ReactNode;
  disabled?: boolean;
  label?: LocaleKey;
  values?: unknown;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [saved, setSaved] = useState<{ values: unknown }>();
  return (
    <form
      className="stack settings-form"
      onChange={() => setSaved(undefined)}
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(async () => {
          await save();
          setSaved({ values });
          refreshReadiness();
          showToast("Settings saved");
        });
      }}
    >
      <fieldset className="stack" disabled={action.busy}>
        {children}
      </fieldset>
      <ErrorLine message={action.error} />
      <div className="flex items-center justify-end gap-2">
        {saved && saved.values === values && (
          <span className="status" role="status">
            {t("Saved")}
          </span>
        )}
        <button className="primary" type="submit" disabled={action.busy || disabled}>
          {t(label)}
        </button>
      </div>
    </form>
  );
}

const modelKey = (model: ModelChoice) => `${model.provider}/${model.modelId}`;
const choice = (model: ModelInfo): ModelChoice => ({ provider: model.provider, modelId: model.id });

function ModelFields({
  value,
  models,
  change,
  allowDefault = false,
}: {
  value: ModelChoice | null;
  models: ModelInfo[];
  change: (value: ModelChoice | null) => void;
  allowDefault?: boolean;
}) {
  const { t } = useI18n();
  const key = value ? modelKey(value) : "";
  const current = models.find((model) => modelKey(choice(model)) === key);
  const levels = current?.supportedThinkingLevels ?? THINKING_LEVELS;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_7.5rem] gap-2">
      <label>
        {t("Model")}
        <select
          value={key}
          required={!allowDefault}
          onChange={(event) => {
            const model = models.find((item) => modelKey(choice(item)) === event.target.value);
            change(model ? choice(model) : null);
          }}
        >
          <option value="">{allowDefault ? t("Default") : t("Select model")}</option>
          {value && !current && <option value={key}>{key}</option>}
          {models.map((model) => (
            <option key={modelKey(choice(model))} value={modelKey(choice(model))}>
              {model.name} · {model.provider}
              {model.available ? "" : ` (${t("Unavailable")})`}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("Reasoning")}
        <select
          value={value?.thinkingLevel ?? ""}
          disabled={!value}
          onChange={(event) =>
            value &&
            change({
              provider: value.provider,
              modelId: value.modelId,
              ...(event.target.value ? { thinkingLevel: event.target.value as ThinkingLevel } : {}),
            })
          }
        >
          <option value="">{t("Default")}</option>
          {value?.thinkingLevel && !levels.includes(value.thinkingLevel) && (
            <option value={value.thinkingLevel}>{value.thinkingLevel}</option>
          )}
          {levels.map((level) => (
            <option value={level} key={level}>
              {level}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

const roles = ["router", "worker", "dreamer"] as const;

function Roles({
  settings,
  models,
  manage,
}: {
  settings: EngineSettings;
  models: ModelInfo[];
  manage: () => void;
}) {
  const [choices, setChoices] = useState({
    router: settings.models?.router ?? null,
    worker: settings.models?.worker ?? null,
    dreamer: settings.models?.dreamer ?? null,
  });
  return (
    <SettingsForm
      values={choices}
      save={async () => {
        await api.patchSettings({ models: choices });
      }}
    >
      {roles.map((role) => (
        <section className="settings-card stack" key={role}>
          <h3 className="capitalize">{role}</h3>
          <ModelCascader
            value={choices[role]}
            models={models}
            placement="down"
            allowDefault
            manage={manage}
            onChange={(model) => setChoices((current) => ({ ...current, [role]: model }))}
          />
        </section>
      ))}
    </SettingsForm>
  );
}

function RolesTab({ manage }: { manage: () => void }) {
  const { t } = useI18n();
  const { data, error } = useQuery(api.getSettings);
  const { data: models, error: modelError } = useQuery(loadModels);
  return (
    <>
      <ErrorLine message={error || modelError} />
      {data && models ? (
        <Roles settings={data} models={models.models} manage={manage} />
      ) : (
        !error && !modelError && <Empty>{t("Loading…")}</Empty>
      )}
    </>
  );
}

function ProfileEditor({
  document,
  models,
}: {
  document: ModelProfilesDocument;
  models: ModelInfo[];
}) {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState<
    { key: number; id: string; model: ModelChoice | null; description: string }[]
  >(document.profiles.map((profile, key) => ({ ...profile, key })));
  const [nextKey, setNextKey] = useState(profiles.length);
  return (
    <SettingsForm
      save={async () => {
        const values = profiles.map(({ id, description, model }): ModelProfile => {
          if (!model || !id.trim() || !description.trim())
            throw new Error("Each profile needs a name, description and model.");
          return { id: id.trim(), description: description.trim(), model };
        });
        await api.putModelProfiles({ ...document, profiles: values });
      }}
    >
      {profiles.map((profile) => {
        const update = (fields: Partial<typeof profile>) =>
          setProfiles((current) =>
            current.map((item) => (item.key === profile.key ? { ...item, ...fields } : item)),
          );
        return (
          <section key={profile.key} className="settings-card stack">
            <div className="flex items-end gap-2">
              <label className="grow">
                {t("Profile name")}
                <input
                  required
                  value={profile.id}
                  onChange={(event) => update({ id: event.target.value })}
                />
              </label>
              <button
                className="icon"
                type="button"
                aria-label={t("Remove profile")}
                onClick={() => setProfiles(profiles.filter((item) => item.key !== profile.key))}
              >
                <Trash2 />
              </button>
            </div>
            <label>
              {t("Description")}
              <input
                required
                value={profile.description}
                onChange={(event) => update({ description: event.target.value })}
              />
            </label>
            <ModelFields
              value={profile.model}
              models={models}
              change={(model) => update({ model })}
            />
          </section>
        );
      })}
      <button
        type="button"
        className="button self-start"
        onClick={() => {
          setProfiles([...profiles, { key: nextKey, id: "", model: null, description: "" }]);
          setNextKey(nextKey + 1);
        }}
      >
        <Plus /> Add profile
      </button>
    </SettingsForm>
  );
}

const loadModels = (signal: AbortSignal) => api.listModels({ signal });

function ProfilesTab() {
  const { t } = useI18n();
  const { data, error } = useQuery(api.getModelProfiles);
  const { data: models, error: modelError } = useQuery(loadModels);
  return (
    <>
      <ErrorLine message={error || modelError} />
      {data && models ? (
        <ProfileEditor document={data} models={models.models} />
      ) : (
        !error && !modelError && <Empty>{t("Loading…")}</Empty>
      )}
    </>
  );
}

function SkillsTab({ projectId }: { projectId?: string }) {
  const { t } = useI18n();
  const [scope, setScope] = useState(projectId);
  const [revision, setRevision] = useState(0);
  const action = useAction();
  const load = useCallback((signal: AbortSignal) => api.skills(scope).list(signal), [scope]);
  const { data, error } = useQuery(load, revision);
  return (
    <div className="stack">
      {projectId && (
        <label>
          {t("Scope")}
          <select
            value={scope ?? ""}
            onChange={(event) => setScope(event.target.value || undefined)}
          >
            <option value={projectId}>{t("Project")}</option>
            <option value="">{t("Global")}</option>
          </select>
        </label>
      )}
      <ErrorLine message={action.error || error} />
      {data && !data.skills.length && <Empty>{t("No skills found.")}</Empty>}
      {data?.skills.map((skill) => (
        <label className="skill-row" key={skill.path} title={skill.description}>
          <span className="truncate">{skill.name}</span>
          <select
            disabled={action.busy}
            value={(scope ? skill.projectOverride : skill.globalOverride) ?? ""}
            onChange={(event) => {
              const mode = (event.target.value || null) as SkillTriggerMode | null;
              void action.run(async () => {
                const policy = { ...(scope ? data.projectPolicy : data.globalPolicy) };
                if (mode) policy[skill.name] = mode;
                else delete policy[skill.name];
                await api.skills(scope).putPolicy({ policy });
                setRevision((value) => value + 1);
              });
            }}
          >
            <option value="">Default ({skill.effectiveMode})</option>
            <option value="model">{t("Model")}</option>
            <option value="user">{t("User")}</option>
            <option value="disabled">Disabled</option>
          </select>
        </label>
      ))}
      {data?.diagnostics.map((diagnostic) => (
        <ErrorLine key={diagnostic.path + diagnostic.message} message={diagnostic.message} />
      ))}
    </div>
  );
}

const mcpExamples = {
  stdio: { type: "stdio", command: "", args: [] },
  http: { type: "http", url: "", headers: {} },
};
const format = (value: unknown) => JSON.stringify(value, null, 2);

function McpForm({
  scope,
  configs,
  servers,
  refresh,
}: {
  scope?: string;
  configs: Record<string, McpServerEntryInput>;
  servers: McpServerSnapshot[];
  refresh: () => void;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [config, setConfig] = useState(format(mcpExamples.stdio));
  const remove = useAction();
  function open(next: string) {
    setSelected(next);
    setName(next);
    setConfig(format(configs[next] ?? mcpExamples.stdio));
  }
  return (
    <div className="stack">
      <div className="settings-cards scroll">
        {Array.from(
          new Set([...Object.keys(configs), ...servers.map((server) => server.name)]),
        ).map((id) => {
          const server = servers.find((item) => item.name === id);
          const config = configs[id];
          const transport =
            server?.transport ??
            (config && ("command" in config ? "stdio" : "url" in config ? "http" : undefined));
          const content = (
            <>
              <Plug />
              <span className="grow truncate">{id}</span>
              {transport && (
                <span className="status">{transport === "http" ? "HTTP" : transport}</span>
              )}
              {server && (
                <span className="status" data-status={server.status}>
                  {server.status}
                </span>
              )}
            </>
          );
          return (
            <div key={id}>
              {configs[id] ? (
                <button
                  type="button"
                  className="row settings-choice"
                  aria-current={selected === id}
                  onClick={() => open(id)}
                >
                  {content}
                </button>
              ) : (
                <div className="row settings-choice">{content}</div>
              )}
              <ErrorLine message={server?.error} />
            </div>
          );
        })}
        <button
          type="button"
          className="row settings-choice"
          aria-current={!selected}
          onClick={() => open("")}
        >
          <Plus /> New server
        </button>
      </div>
      <SettingsForm
        label="Save server"
        save={async () => {
          const id = name.trim();
          if (!id) throw new Error("Server name is required.");
          const parsed = parseWithSchema(
            McpServerEntryInputSchema,
            JSON.parse(config),
            "MCP configuration",
          );
          await api.mcp(scope).upsertServer(id, { config: parsed });
          setSelected(id);
          refresh();
        }}
      >
        <label>
          {t("Server name")}
          <input
            required
            value={name}
            readOnly={Boolean(selected)}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        {!selected && (
          <div className="flex gap-2">
            <button
              className="button"
              type="button"
              onClick={() => setConfig(format(mcpExamples.stdio))}
            >
              stdio
            </button>
            <button
              className="button"
              type="button"
              onClick={() => setConfig(format(mcpExamples.http))}
            >
              HTTP
            </button>
          </div>
        )}
        <label>
          {t("Configuration")}
          <textarea
            className="font-mono"
            spellCheck={false}
            rows={9}
            value={config}
            onChange={(event) => setConfig(event.target.value)}
            required
          />
        </label>
      </SettingsForm>
      {selected && (
        <button
          className="button self-start"
          type="button"
          disabled={remove.busy}
          onClick={() =>
            void remove.run(async () => {
              await api.mcp(scope).deleteServer(selected);
              setSelected("");
              setName("");
              setConfig(format(mcpExamples.stdio));
              refresh();
            })
          }
        >
          <Trash2 /> Remove server
        </button>
      )}
      <ErrorLine message={remove.error} />
    </div>
  );
}

function McpTab({ projectId }: { projectId?: string }) {
  const { t } = useI18n();
  const [scope, setScope] = useState<string>();
  const [revision, setRevision] = useState(0);
  const load = useCallback((signal: AbortSignal) => api.mcp(scope).getState(signal), [scope]);
  const { data, error } = useQuery(load, revision);
  return (
    <div className="stack">
      {projectId && (
        <label>
          {t("Scope")}
          <select
            value={scope ?? ""}
            onChange={(event) => setScope(event.target.value || undefined)}
          >
            <option value="">{t("Global")}</option>
            <option value={projectId}>{t("Project")}</option>
          </select>
        </label>
      )}
      <ErrorLine message={error} />
      {data && (
        <McpForm
          key={scope ?? "global"}
          scope={scope}
          configs={"servers" in data ? data.servers : data.projectServers}
          servers={data.status}
          refresh={() => setRevision((value) => value + 1)}
        />
      )}
    </div>
  );
}

const settingsTabs = [
  ["providers", "Models & Providers", Cpu],
  ["appearance", "Appearance", Palette],
  ["roles", "Roles", Workflow],
  ["profiles", "Profiles", Blocks],
  ["skills", "Skills", Sparkles],
  ["mcp", "MCP", Plug],
] as const;

export type SettingsSection = (typeof settingsTabs)[number][0];

export function Settings({
  projectId,
  initialTab = "providers",
  close,
}: {
  projectId?: string;
  initialTab?: SettingsSection;
  close: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState(initialTab);
  return (
    <Dialog wide title={t("Settings")} onClose={close}>
      <nav className="settings-tabs" aria-label={t("Settings sections")}>
        {settingsTabs.map(([item, label, Icon]) => (
          <button
            type="button"
            className="row"
            key={item}
            aria-current={tab === item}
            onClick={() => setTab(item)}
          >
            <Icon aria-hidden="true" />
            {t(label)}
          </button>
        ))}
      </nav>
      <section
        className={
          tab === "providers" ? "settings-content provider-content" : "settings-content scroll"
        }
        key={tab}
        aria-labelledby="settings-section"
      >
        <h3 id="settings-section" className="settings-heading">
          {t(settingsTabs.find(([id]) => id === tab)?.[1] ?? "Models & Providers")}
        </h3>
        {tab === "roles" && <RolesTab manage={() => setTab("providers")} />}
        {tab === "appearance" && <Appearance />}
        {tab === "providers" && <ProvidersTab />}
        {tab === "profiles" && <ProfilesTab />}
        {tab === "skills" && <SkillsTab projectId={projectId} />}
        {tab === "mcp" && <McpTab projectId={projectId} />}
      </section>
    </Dialog>
  );
}
