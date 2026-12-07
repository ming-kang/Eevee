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
} from "@eevee/protocol";
import { Cpu, Palette, Plug, Plus, Sparkles, Trash2, Workflow } from "lucide-react";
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

const roles = [
  ["router", "Router", "Main conversation and coordination"],
  ["worker", "Worker", "Background task execution"],
  ["dreamer", "Dreamer", "Long-term memory consolidation"],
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
  const [choices, setChoices] = useState({
    router: settings.models?.router ?? null,
    worker: settings.models?.worker ?? null,
    dreamer: settings.models?.dreamer ?? null,
  });
  return (
    <SettingsForm
      label="Save default models"
      values={choices}
      save={async () => {
        await api.patchSettings({ models: choices });
      }}
    >
      <div>
        {roles.map(([role, label, description]) => (
          <section className="settings-inline-row" key={role} aria-label={t(label)}>
            <div>
              <h4>{t(label)}</h4>
              <p className="text-sm text-muted">{t(description)}</p>
            </div>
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
      </div>
    </SettingsForm>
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
  const [profiles, setProfiles] = useState<
    { key: number; id: string; model: ModelChoice | null; description: string }[]
  >(document.profiles.map((profile, key) => ({ ...profile, key })));
  const [nextKey, setNextKey] = useState(profiles.length);
  return (
    <SettingsForm
      label="Save profiles"
      values={profiles}
      save={async () => {
        const values = profiles.map(({ id, description, model }): ModelProfile => {
          if (!model || !id.trim() || !description.trim())
            throw new Error(t("Each profile needs a name, description and model."));
          return { id: id.trim(), description: description.trim(), model };
        });
        await api.putModelProfiles({ ...document, profiles: values });
      }}
    >
      <div className="settings-section-header">
        <h3>{t("Worker Profiles")}</h3>
        <button
          type="button"
          className="button"
          onClick={() => {
            setProfiles([...profiles, { key: nextKey, id: "", model: null, description: "" }]);
            setNextKey(nextKey + 1);
          }}
        >
          <Plus /> {t("Add profile")}
        </button>
      </div>
      {profiles.map((profile) => {
        const update = (fields: Partial<typeof profile>) =>
          setProfiles((current) =>
            current.map((item) => (item.key === profile.key ? { ...item, ...fields } : item)),
          );
        return (
          <section key={profile.key} className="settings-profile">
            <label>
              {t("Profile name")}
              <input
                required
                value={profile.id}
                onChange={(event) => update({ id: event.target.value })}
              />
            </label>
            <label>
              {t("Description")}
              <input
                required
                value={profile.description}
                onChange={(event) => update({ description: event.target.value })}
              />
            </label>
            <fieldset aria-label={t("Model")} className="settings-profile-model">
              <span>{t("Model")}</span>
              <ModelCascader
                value={profile.model}
                models={models}
                placement="down"
                manage={manage}
                onChange={(model) => update({ model })}
              />
            </fieldset>
            <button
              className="icon"
              type="button"
              aria-label={t("Remove profile")}
              onClick={() => setProfiles(profiles.filter((item) => item.key !== profile.key))}
            >
              <Trash2 />
            </button>
          </section>
        );
      })}
    </SettingsForm>
  );
}

const loadModels = (signal: AbortSignal) => api.listModels({ signal });

function ModelsTab({ manage }: { manage: () => void }) {
  const { t } = useI18n();
  const { data: settings, error: settingsError } = useQuery(api.getSettings);
  const { data: profiles, error: profilesError } = useQuery(api.getModelProfiles);
  const { data: models, error: modelError } = useQuery(loadModels);
  return (
    <div className="settings-model-sections">
      <section>
        <h3>{t("Default Models")}</h3>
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
            <h3>{t("Worker Profiles")}</h3>
            <ErrorLine message={profilesError} />
            {!profilesError && !modelError && <Empty>{t("Loading…")}</Empty>}
          </>
        )}
      </section>
    </div>
  );
}

const skillModes = {
  model: "Model",
  user: "User",
  disabled: "Disabled",
} as const satisfies Record<SkillTriggerMode, LocaleKey>;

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
            <option value="">
              {t("Default ({mode})", {
                mode: t(skillModes[skill.effectiveMode]),
              })}
            </option>
            <option value="model">{t("Model")}</option>
            <option value="user">{t("User")}</option>
            <option value="disabled">{t("Disabled")}</option>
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
const mcpStatuses = {
  idle: "Idle",
  connecting: "Connecting…",
  connected: "Connected",
  auth_required: "Authentication required",
  degraded: "Degraded",
  disconnected: "Disconnected",
  failed: "Failed",
  disabled: "Disabled",
  closed: "Closed",
} as const satisfies Record<McpServerSnapshot["status"], LocaleKey>;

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
                <span className="status">{t(transport === "http" ? "HTTP" : "stdio")}</span>
              )}
              {server && (
                <span className="status" data-status={server.status}>
                  {t(mcpStatuses[server.status])}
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
          <Plus /> {t("New server")}
        </button>
      </div>
      <SettingsForm
        label="Save server"
        save={async () => {
          const id = name.trim();
          if (!id) throw new Error(t("Server name is required."));
          let input: unknown;
          try {
            input = JSON.parse(config);
          } catch (cause) {
            throw new Error(t("Enter valid JSON for the MCP configuration."), { cause });
          }
          let parsed: McpServerEntryInput;
          try {
            parsed = parseWithSchema(McpServerEntryInputSchema, input, "MCP configuration");
          } catch (cause) {
            throw new Error(t("Invalid MCP server configuration."), { cause });
          }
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
              {t("stdio")}
            </button>
            <button
              className="button"
              type="button"
              onClick={() => setConfig(format(mcpExamples.http))}
            >
              {t("HTTP")}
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
          <Trash2 /> {t("Remove server")}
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
  ["appearance", "Appearance", Palette],
  ["providers", "Providers", Cpu],
  ["models", "Models", Workflow],
  ["skills", "Skills", Sparkles],
  ["mcp", "MCP", Plug],
] as const;

export type SettingsSection = (typeof settingsTabs)[number][0];

export function Settings({
  projectId,
  initialTab = "appearance",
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
          {t(settingsTabs.find(([id]) => id === tab)?.[1] ?? "Appearance")}
        </h3>
        {tab === "appearance" && <Appearance />}
        {tab === "providers" && <ProvidersTab />}
        {tab === "models" && <ModelsTab manage={() => setTab("providers")} />}
        {tab === "skills" && <SkillsTab projectId={projectId} />}
        {tab === "mcp" && <McpTab projectId={projectId} />}
      </section>
    </Dialog>
  );
}
