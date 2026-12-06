import {
  type EngineSettings,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type ModelChoice,
  type ModelInfo,
  type ModelProfile,
  type ModelProfilesDocument,
  type ProviderDetail,
  parseWithSchema,
  type SkillTriggerMode,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "@eevee/protocol";
import { Plus, Trash2 } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { Dialog, Empty, ErrorLine } from "./ui.tsx";

function SettingsForm({
  save,
  children,
  disabled,
  label = "Save",
}: {
  save: () => Promise<void>;
  children: ReactNode;
  disabled?: boolean;
  label?: string;
}) {
  const action = useAction();
  const [saved, setSaved] = useState(false);
  return (
    <form
      className="stack settings-form"
      onChange={() => setSaved(false)}
      onSubmit={(event) => {
        event.preventDefault();
        void action.run(async () => {
          await save();
          setSaved(true);
        });
      }}
    >
      <fieldset className="stack" disabled={action.busy}>
        {children}
      </fieldset>
      <ErrorLine message={action.error} />
      <div className="flex items-center justify-end gap-2">
        {saved && (
          <span className="status" role="status">
            Saved
          </span>
        )}
        <button className="primary" type="submit" disabled={action.busy || disabled}>
          {label}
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
  const key = value ? modelKey(value) : "";
  const current = models.find((model) => modelKey(choice(model)) === key);
  const levels = current?.supportedThinkingLevels ?? THINKING_LEVELS;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_7.5rem] gap-2">
      <label>
        Model
        <select
          value={key}
          required={!allowDefault}
          onChange={(event) => {
            const model = models.find((item) => modelKey(choice(item)) === event.target.value);
            change(model ? choice(model) : null);
          }}
        >
          <option value="">{allowDefault ? "Default" : "Select model"}</option>
          {value && !current && <option value={key}>{key}</option>}
          {models.map((model) => (
            <option key={modelKey(choice(model))} value={modelKey(choice(model))}>
              {model.name} · {model.provider}
              {model.available ? "" : " (unavailable)"}
            </option>
          ))}
        </select>
      </label>
      <label>
        Reasoning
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
          <option value="">Default</option>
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

function Roles({ settings, models }: { settings: EngineSettings; models: ModelInfo[] }) {
  const [choices, setChoices] = useState({
    router: settings.models?.router ?? null,
    worker: settings.models?.worker ?? null,
    dreamer: settings.models?.dreamer ?? null,
  });
  return (
    <SettingsForm
      save={async () => {
        await api.patchSettings({ models: choices });
      }}
    >
      {roles.map((role) => (
        <section className="stack" key={role}>
          <h3 className="capitalize">{role}</h3>
          <ModelFields
            value={choices[role]}
            models={models}
            allowDefault
            change={(model) => setChoices({ ...choices, [role]: model })}
          />
        </section>
      ))}
    </SettingsForm>
  );
}

function RolesTab() {
  const { data, error } = useQuery(api.getSettings);
  const { data: models, error: modelError } = useQuery(loadModels);
  return (
    <>
      <ErrorLine message={error || modelError} />
      {data && models ? (
        <Roles settings={data} models={models.models} />
      ) : (
        !error && !modelError && <Empty>Loading…</Empty>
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
                Profile name
                <input
                  required
                  value={profile.id}
                  onChange={(event) => update({ id: event.target.value })}
                />
              </label>
              <button
                className="icon"
                type="button"
                aria-label="Remove profile"
                onClick={() => setProfiles(profiles.filter((item) => item.key !== profile.key))}
              >
                <Trash2 />
              </button>
            </div>
            <label>
              Description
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
  const { data, error } = useQuery(api.getModelProfiles);
  const { data: models, error: modelError } = useQuery(loadModels);
  return (
    <>
      <ErrorLine message={error || modelError} />
      {data && models ? (
        <ProfileEditor document={data} models={models.models} />
      ) : (
        !error && !modelError && <Empty>Loading…</Empty>
      )}
    </>
  );
}

function ProviderForm({
  provider,
  saved,
}: {
  provider?: ProviderDetail;
  saved: (id: string) => void;
}) {
  const [id, setId] = useState(provider?.id ?? "");
  const [name, setName] = useState(provider?.config?.name ?? "");
  const [baseUrl, setBaseUrl] = useState(provider?.config?.baseUrl ?? "");
  const [apiType, setApiType] = useState(provider?.config?.api ?? "");
  return (
    <SettingsForm
      save={async () => {
        const input = {
          name: name.trim() || null,
          baseUrl: baseUrl.trim() || null,
          api: apiType.trim() || null,
        };
        const result = provider
          ? await api.updateProvider(provider.id, input)
          : await api.createProvider({ id: id.trim(), ...input });
        saved(result.provider.id);
      }}
      label={provider ? "Save provider" : "Add provider"}
    >
      {!provider && (
        <label>
          Provider ID
          <input value={id} onChange={(event) => setId(event.target.value)} required />
        </label>
      )}
      <label>
        Name
        <input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label>
        Base URL
        <input
          type="url"
          required={!provider}
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
        />
      </label>
      <label>
        API type
        <input
          required={!provider}
          value={apiType}
          placeholder="openai-completions"
          onChange={(event) => setApiType(event.target.value)}
        />
      </label>
    </SettingsForm>
  );
}

function ProviderDetailForm({
  provider,
  refresh,
}: {
  provider: ProviderDetail;
  refresh: (id: string) => void;
}) {
  const [key, setKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [modelName, setModelName] = useState("");
  return (
    <div className="stack">
      <ProviderForm provider={provider} saved={refresh} />
      <SettingsForm
        disabled={!key.trim()}
        label="Set key"
        save={async () => {
          await api.setProviderApiKey(provider.id, { key: key.trim() });
          setKey("");
          refresh(provider.id);
        }}
      >
        <label>
          API key
          <input
            type="password"
            autoComplete="off"
            value={key}
            onChange={(event) => setKey(event.target.value)}
          />
        </label>
      </SettingsForm>
      <SettingsForm
        label="Add model"
        save={async () => {
          await api.createProviderModel(provider.id, {
            id: modelId.trim(),
            name: modelName.trim() || null,
          });
          setModelId("");
          setModelName("");
          refresh(provider.id);
        }}
      >
        <h3>Models ({provider.models.length})</h3>
        <label>
          Model ID
          <input value={modelId} onChange={(event) => setModelId(event.target.value)} required />
        </label>
        <label>
          Model name
          <input value={modelName} onChange={(event) => setModelName(event.target.value)} />
        </label>
      </SettingsForm>
    </div>
  );
}

function ProvidersTab() {
  const [id, setId] = useState("");
  const [revision, setRevision] = useState(0);
  const providers = useQuery(api.listProviders, revision);
  const load = useCallback(
    (signal: AbortSignal) => (id ? api.getProviderDetail(id, signal) : Promise.resolve(undefined)),
    [id],
  );
  const detail = useQuery(load, revision);
  const refresh = (providerId: string) => {
    setId(providerId);
    setRevision((value) => value + 1);
  };
  return (
    <div className="stack">
      <label>
        Provider
        <select value={id} onChange={(event) => setId(event.target.value)}>
          <option value="">New provider</option>
          {providers.data?.providers.map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.name}
              {provider.configured ? " · configured" : ""}
            </option>
          ))}
        </select>
      </label>
      <ErrorLine message={providers.error || detail.error} />
      {!id ? (
        <ProviderForm saved={refresh} />
      ) : (
        detail.data?.provider.id === id && (
          <ProviderDetailForm key={id} provider={detail.data.provider} refresh={refresh} />
        )
      )}
    </div>
  );
}

function SkillsTab({ projectId }: { projectId?: string }) {
  const [scope, setScope] = useState(projectId);
  const [revision, setRevision] = useState(0);
  const action = useAction();
  const load = useCallback((signal: AbortSignal) => api.skills(scope).list(signal), [scope]);
  const { data, error } = useQuery(load, revision);
  return (
    <div className="stack">
      {projectId && (
        <label>
          Scope
          <select
            value={scope ?? ""}
            onChange={(event) => setScope(event.target.value || undefined)}
          >
            <option value={projectId}>Project</option>
            <option value="">Global</option>
          </select>
        </label>
      )}
      <ErrorLine message={action.error || error} />
      {data && !data.skills.length && <Empty>No skills found.</Empty>}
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
            <option value="model">Model</option>
            <option value="user">User</option>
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
  refresh,
}: {
  scope?: string;
  configs: Record<string, McpServerEntryInput>;
  refresh: () => void;
}) {
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [config, setConfig] = useState(format(mcpExamples.stdio));
  const remove = useAction();
  return (
    <div className="stack">
      <label>
        Server
        <select
          value={selected}
          onChange={(event) => {
            const next = event.target.value;
            setSelected(next);
            setName(next);
            setConfig(format(configs[next] ?? mcpExamples.stdio));
          }}
        >
          <option value="">New server</option>
          {Object.keys(configs).map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
      </label>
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
          Server name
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
          Configuration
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
  const [scope, setScope] = useState<string>();
  const [revision, setRevision] = useState(0);
  const load = useCallback((signal: AbortSignal) => api.mcp(scope).getState(signal), [scope]);
  const { data, error } = useQuery(load, revision);
  return (
    <div className="stack">
      {projectId && (
        <label>
          Scope
          <select
            value={scope ?? ""}
            onChange={(event) => setScope(event.target.value || undefined)}
          >
            <option value="">Global</option>
            <option value={projectId}>Project</option>
          </select>
        </label>
      )}
      <ErrorLine message={error} />
      {data && (
        <>
          {data.status.map((server) => (
            <div key={server.name} className="settings-card">
              <div className="flex justify-between gap-2">
                <h3>{server.name}</h3>
                <span className="status">
                  {server.transport} · {server.status}
                </span>
              </div>
              <ErrorLine message={server.error} />
            </div>
          ))}
          <McpForm
            key={scope ?? "global"}
            scope={scope}
            configs={"servers" in data ? data.servers : data.projectServers}
            refresh={() => setRevision((value) => value + 1)}
          />
        </>
      )}
    </div>
  );
}

const settingsTabs = ["Roles", "Providers", "Profiles", "Skills", "MCP"] as const;

export function Settings({ projectId, close }: { projectId?: string; close: () => void }) {
  const [tab, setTab] = useState<(typeof settingsTabs)[number]>("Roles");
  return (
    <Dialog drawer title="Settings" onClose={close}>
      <nav className="settings-tabs" aria-label="Settings sections">
        {settingsTabs.map((item) => (
          <button
            type="button"
            className="tab"
            key={item}
            aria-pressed={tab === item}
            onClick={() => setTab(item)}
          >
            {item}
          </button>
        ))}
      </nav>
      {tab === "Roles" && <RolesTab />}
      {tab === "Providers" && <ProvidersTab />}
      {tab === "Profiles" && <ProfilesTab />}
      {tab === "Skills" && <SkillsTab projectId={projectId} />}
      {tab === "MCP" && <McpTab projectId={projectId} />}
    </Dialog>
  );
}
