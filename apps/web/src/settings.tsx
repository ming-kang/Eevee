import {
  type EngineSettings,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type McpServerSnapshot,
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
import { Blocks, Cpu, Plug, Plus, Sparkles, Trash2, Workflow } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { modelDefaultPlaceholder, providerFieldPatch, providerFields } from "./provider-form.ts";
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
        <section className="settings-card stack" key={role}>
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
  const initial = providerFields(provider);
  const [fields, setFields] = useState(initial);
  const input = providerFieldPatch(fields, provider ? initial : undefined);
  return (
    <SettingsForm
      disabled={provider !== undefined && Object.keys(input).length === 0}
      save={async () => {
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
        <input
          value={fields.name}
          onChange={(event) => setFields({ ...fields, name: event.target.value })}
        />
      </label>
      <label>
        Base URL
        <input
          type="url"
          required={!provider}
          value={fields.baseUrl}
          placeholder={provider ? modelDefaultPlaceholder(provider, "baseUrl") : undefined}
          onChange={(event) => setFields({ ...fields, baseUrl: event.target.value })}
        />
      </label>
      <label>
        API type
        <input
          required={!provider}
          value={fields.api}
          placeholder={provider ? modelDefaultPlaceholder(provider, "api") : "openai-completions"}
          onChange={(event) => setFields({ ...fields, api: event.target.value })}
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
  const remove = useAction();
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
      <div className="settings-models">
        <h3>
          Models <span className="status">{provider.models.length}</span>
        </h3>
        {provider.models.map((model) => (
          <div className="settings-model" key={model.id}>
            <span className="grow truncate">{model.name}</span>
            {model.isCustom && (
              <button
                type="button"
                className="icon"
                aria-label={`Remove model ${model.name}`}
                disabled={remove.busy}
                onClick={() => {
                  if (!window.confirm(`Remove ${model.name}?`)) return;
                  void remove.run(async () => {
                    await api.deleteProviderModel(provider.id, model.id);
                    refresh(provider.id);
                  });
                }}
              >
                <Trash2 />
              </button>
            )}
          </div>
        ))}
      </div>
      <ErrorLine message={remove.error} />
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
  const [selection, setSelection] = useState<string>();
  const [revision, setRevision] = useState(0);
  const providers = useQuery(api.listProviders, revision);
  const items = [...(providers.data?.providers ?? [])].sort(
    (a, b) => Number(b.configured) - Number(a.configured),
  );
  const id = selection ?? items.find((provider) => provider.configured)?.id ?? "";
  const load = useCallback(
    (signal: AbortSignal) => (id ? api.getProviderDetail(id, signal) : Promise.resolve(undefined)),
    [id],
  );
  const detail = useQuery(load, revision);
  const refresh = (providerId: string) => {
    setSelection(providerId);
    setRevision((value) => value + 1);
  };
  return (
    <div className="stack">
      <div className="settings-cards scroll">
        <button
          type="button"
          className="row settings-choice"
          aria-current={!id}
          onClick={() => setSelection("")}
        >
          <Plus /> New provider
        </button>
        {items.map((provider) => (
          <button
            type="button"
            className="row settings-choice"
            key={provider.id}
            aria-current={provider.id === id}
            onClick={() => setSelection(provider.id)}
          >
            <Cpu />
            <span className="grow truncate">{provider.name}</span>
            {provider.configured && (
              <span className="status" data-status="finished">
                Configured
              </span>
            )}
          </button>
        ))}
      </div>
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
  servers,
  refresh,
}: {
  scope?: string;
  configs: Record<string, McpServerEntryInput>;
  servers: McpServerSnapshot[];
  refresh: () => void;
}) {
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
  ["Models & Providers", Cpu],
  ["Roles", Workflow],
  ["Profiles", Blocks],
  ["Skills", Sparkles],
  ["MCP", Plug],
] as const;

export function Settings({ projectId, close }: { projectId?: string; close: () => void }) {
  const [tab, setTab] = useState<(typeof settingsTabs)[number][0]>("Models & Providers");
  return (
    <Dialog wide title="Settings" onClose={close}>
      <nav className="settings-tabs" aria-label="Settings sections">
        {settingsTabs.map(([item, Icon]) => (
          <button
            type="button"
            className="row"
            key={item}
            aria-current={tab === item}
            onClick={() => setTab(item)}
          >
            <Icon aria-hidden="true" />
            {item}
          </button>
        ))}
      </nav>
      <section className="settings-content scroll" key={tab} aria-labelledby="settings-section">
        <h3 id="settings-section" className="settings-heading">
          {tab}
        </h3>
        {tab === "Roles" && <RolesTab />}
        {tab === "Models & Providers" && <ProvidersTab />}
        {tab === "Profiles" && <ProfilesTab />}
        {tab === "Skills" && <SkillsTab projectId={projectId} />}
        {tab === "MCP" && <McpTab projectId={projectId} />}
      </section>
    </Dialog>
  );
}
