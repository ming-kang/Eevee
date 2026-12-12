import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  type EngineSettings,
  MAX_CONTEXT_RATIO,
  MCP_EXPOSURES,
  type McpExposure,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type McpServerSnapshot,
  MIN_CONTEXT_RATIO,
  type ModelChoice,
  type ModelInfo,
  type ModelProfilesDocument,
  type ModelSlotsPatch,
  type ProjectSummary,
  parseWithSchema,
  type SkillTriggerMode,
} from "@eevee/protocol";
import {
  BarChart3,
  Cpu,
  Plug,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { api, invalidateQueryCache, useAction, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import {
  emptyMcpForm,
  type McpFormState,
  mcpConfigFromForm,
  mcpFormFromConfig,
} from "./mcp-form.ts";
import { ModelCascader } from "./model-picker.tsx";
import {
  type BuiltinProfileId,
  replaceCustomModelProfiles,
  splitModelProfiles,
  updateBuiltinProfileModel,
  validateCustomProfiles,
} from "./model-profiles-core.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { OAuthPanel } from "./providers/auth.tsx";
import { HeadersEditor } from "./providers/fields.tsx";
import { ProvidersTab } from "./providers/workspace.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { Select } from "./select.tsx";
import { SettingsForm } from "./settings-form.tsx";
import { GeneralTab } from "./settings-general.tsx";
import { UsageTab } from "./settings-usage.tsx";
import { showToast } from "./toast.tsx";
import { Dialog, Empty, ErrorLine } from "./ui.tsx";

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
      <h3>{t("Worker Profiles")}</h3>
      <div>
        {builtins.map((profile) => (
          <section className="settings-inline-row" key={profile.id} aria-label={profile.id}>
            <div className="min-w-0">
              <h4>{profile.id}</h4>
              <p className="text-sm text-muted">{profile.description}</p>
            </div>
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
        <div className="settings-section-header">
          <h4>{t("Custom Profiles")}</h4>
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
        </div>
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
            {custom.length > 0 && (
              <>
                <div className="settings-profile-head" aria-hidden="true">
                  <span>{t("Profile name")}</span>
                  <span>{t("Description")}</span>
                  <span>{t("Model")}</span>
                  <span />
                </div>
                {custom.map((profile) => {
                  const update = (fields: Partial<typeof profile>) =>
                    setCustom((current) =>
                      current.map((item) =>
                        item.key === profile.key ? { ...item, ...fields } : item,
                      ),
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
              </>
            )}
          </SettingsForm>
        )}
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
      <h3>{t("Context Budget")}</h3>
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
        <p className="text-xs text-muted">
          {t("Leave blank to use the defaults: 400k tokens and 10% (1–85%).")}
        </p>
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
      {settings && <ContextBudget settings={settings} />}
    </div>
  );
}

const skillModes = [
  ["model", "Model", "The model can use it on its own"],
  ["user", "User", "Only through / commands"],
  ["disabled", "Disable", "Unavailable"],
] as const satisfies readonly (readonly [SkillTriggerMode, LocaleKey, LocaleKey])[];

const globalSkills = api.skills(undefined);

function SkillsTab() {
  const { t } = useI18n();
  const [revision, setRevision] = useState(0);
  const action = useAction();
  const { data, error } = useQuery(globalSkills.list, revision);
  return (
    <div className="stack">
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
            {skillModes.map(([mode, label, hint]) => (
              <button
                key={mode}
                type="button"
                className="tab"
                title={t(hint)}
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
const mcpExposures = {
  direct: "Direct",
  deferred: "Deferred",
  hidden: "Hidden",
} as const satisfies Record<McpExposure, LocaleKey>;

const globalMcp = api.mcp(undefined);

function McpLogs({
  name,
  revision,
  refresh,
}: {
  name: string;
  revision: number;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const load = useCallback((signal: AbortSignal) => globalMcp.getLogs(name, signal), [name]);
  const { data, error } = useQuery(load, revision);
  return (
    <section
      className="mt-1 rounded-lg border border-line bg-surface px-2.5 pb-2"
      aria-label={t("Logs")}
    >
      <div className="flex items-center justify-between text-xs text-muted">
        <span>{t("Logs")}</span>
        <button
          type="button"
          className="icon"
          aria-label={t("Refresh logs")}
          title={t("Refresh logs")}
          onClick={refresh}
        >
          <RefreshCw />
        </button>
      </div>
      <ErrorLine message={error} />
      {!data && !error && <p className="text-xs text-muted">{t("Loading…")}</p>}
      {data &&
        (data.lines.length ? (
          <pre className="scroll max-h-56 whitespace-pre-wrap wrap-anywhere font-mono text-xs">
            {data.lines.join("\n")}
          </pre>
        ) : (
          <p className="text-xs text-muted">{t("No logs yet.")}</p>
        ))}
    </section>
  );
}

function McpRowTools({
  name,
  refresh,
  children,
}: {
  name: string;
  refresh: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [logsOpen, setLogsOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const reconnect = useAction();
  const refreshLogs = () => setRevision((value) => value + 1);
  return (
    <>
      <div className="flex min-w-0 items-center gap-1">
        {children}
        <button
          type="button"
          className="icon"
          aria-label={t("Reconnect")}
          title={t("Reconnect")}
          disabled={reconnect.busy}
          onClick={() =>
            void reconnect.run(async () => {
              await globalMcp.reconnect({ server: name });
              refresh();
              refreshLogs();
            })
          }
        >
          <RefreshCw />
        </button>
        <button
          type="button"
          className="icon"
          aria-label={t("Logs")}
          title={t("Logs")}
          aria-expanded={logsOpen}
          onClick={() => setLogsOpen(!logsOpen)}
        >
          <Terminal />
        </button>
      </div>
      {logsOpen && <McpLogs name={name} revision={revision} refresh={refreshLogs} />}
      <ErrorLine message={reconnect.error} />
    </>
  );
}

function McpForm({
  configs,
  servers,
  refresh,
}: {
  configs: Record<string, McpServerEntryInput>;
  servers: McpServerSnapshot[];
  refresh: () => void;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState("");
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [form, setForm] = useState<McpFormState>(() => emptyMcpForm());
  const nextEnvId = useRef(0);
  const remove = useAction();
  function update(patch: Partial<McpFormState>) {
    setForm((current) => ({ ...current, ...patch }));
  }
  function open(next: string) {
    setEditing(true);
    setSelected(next);
    setName(next);
    const nextForm = mcpFormFromConfig(configs[next]);
    setForm(nextForm);
    nextEnvId.current = nextForm.envRows.reduce((max, row) => Math.max(max, row.id + 1), 0);
  }
  const ids = Array.from(
    new Set([...Object.keys(configs), ...servers.map((server) => server.name)]),
  );
  return (
    <div className="stack">
      <div className="grid gap-2">
        {!ids.length && !editing && <Empty>{t("No MCP servers yet.")}</Empty>}
        {ids.map((id) => {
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
              {server?.exposure && (
                <span className="status">{t(mcpExposures[server.exposure])}</span>
              )}
            </>
          );
          return (
            <div key={id}>
              <McpRowTools name={id} refresh={refresh}>
                {configs[id] ? (
                  <button
                    type="button"
                    className="row settings-choice"
                    aria-current={editing && selected === id}
                    onClick={() => open(id)}
                  >
                    {content}
                  </button>
                ) : (
                  <div className="row settings-choice">{content}</div>
                )}
              </McpRowTools>
              <ErrorLine message={server?.error} />
              {server?.status === "auth_required" && server.transport === "http" && (
                <OAuthPanel
                  providerId={id}
                  label={t("Authenticate MCP server")}
                  promptLabel={t(
                    "Paste the redirect URL if the browser cannot reach the callback.",
                  )}
                  client={globalMcp}
                  refresh={refresh}
                />
              )}
            </div>
          );
        })}
        <button
          type="button"
          className="button justify-self-start"
          aria-current={editing && !selected}
          onClick={() => open("")}
        >
          <Plus /> {t("New server")}
        </button>
      </div>
      {editing && (
        <SettingsForm
          label="Save server"
          values={form}
          save={async () => {
            const id = name.trim();
            if (!id) throw new Error(t("Server name is required."));
            const built = mcpConfigFromForm(form, t);
            let parsed: McpServerEntryInput;
            try {
              parsed = parseWithSchema(McpServerEntryInputSchema, built, "MCP configuration");
            } catch (cause) {
              throw new Error(t("Invalid MCP server configuration."), { cause });
            }
            await globalMcp.upsertServer(id, { config: parsed });
            setSelected(id);
            refresh();
          }}
        >
          <label>
            {t("Server name")}
            <input
              name="mcpServerName"
              required
              value={name}
              readOnly={Boolean(selected)}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <div className="field">
            <span>{t("Transport")}</span>
            <fieldset className="segments" aria-label={t("Transport")}>
              {(["stdio", "http"] as const).map((transport) => (
                <button
                  key={transport}
                  type="button"
                  className="tab"
                  aria-pressed={form.transport === transport}
                  onClick={() => update({ transport })}
                >
                  {t(transport === "http" ? "HTTP" : "stdio")}
                </button>
              ))}
            </fieldset>
          </div>
          {form.transport === "stdio" ? (
            <>
              <label>
                {t("Command")}
                <input
                  name="mcpCommand"
                  className="font-mono"
                  spellCheck={false}
                  value={form.command}
                  onChange={(event) => update({ command: event.target.value })}
                  required
                />
              </label>
              <label>
                {t("Arguments (one per line)")}
                <textarea
                  name="mcpArgs"
                  className="font-mono"
                  spellCheck={false}
                  rows={3}
                  value={form.argsText}
                  onChange={(event) => update({ argsText: event.target.value })}
                />
              </label>
              <label>
                {t("Working directory")}
                <input
                  name="mcpCwd"
                  spellCheck={false}
                  value={form.cwd}
                  onChange={(event) => update({ cwd: event.target.value })}
                />
              </label>
              <div className="grid gap-2">
                <span className="font-medium">{t("Environment variables")}</span>
                {form.envRows.map((row, index) => (
                  <div key={row.id} className="flex items-center gap-2">
                    <input
                      name={`mcpEnvName-${row.id}`}
                      aria-label={t("Variable name {count}", { count: index + 1 })}
                      placeholder={t("Name")}
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      value={row.name}
                      onChange={(event) =>
                        update({
                          envRows: form.envRows.map((item) =>
                            item.id === row.id ? { ...item, name: event.target.value } : item,
                          ),
                        })
                      }
                    />
                    <input
                      name={`mcpEnvValue-${row.id}`}
                      aria-label={t("Variable value {count}", { count: index + 1 })}
                      placeholder={t("Value")}
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      value={row.value}
                      onChange={(event) =>
                        update({
                          envRows: form.envRows.map((item) =>
                            item.id === row.id ? { ...item, value: event.target.value } : item,
                          ),
                        })
                      }
                    />
                    <button
                      type="button"
                      className="icon"
                      aria-label={t("Remove variable {count}", { count: index + 1 })}
                      onClick={() =>
                        update({ envRows: form.envRows.filter((item) => item.id !== row.id) })
                      }
                    >
                      <Trash2 />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="button justify-self-start"
                  onClick={() => {
                    const id = nextEnvId.current++;
                    update({ envRows: [...form.envRows, { id, name: "", value: "" }] });
                  }}
                >
                  <Plus /> {t("Add variable")}
                </button>
              </div>
            </>
          ) : (
            <>
              <label>
                {t("Server URL")}
                <input
                  type="url"
                  name="mcpUrl"
                  spellCheck={false}
                  value={form.url}
                  onChange={(event) => update({ url: event.target.value })}
                  required
                />
              </label>
              <div className="grid gap-2">
                <span className="font-medium">{t("Headers")}</span>
                <HeadersEditor rows={[...form.headers]} change={(headers) => update({ headers })} />
              </div>
            </>
          )}
          <label>
            {t("Description")}
            <input
              name="mcpDescription"
              value={form.description}
              onChange={(event) => update({ description: event.target.value })}
            />
          </label>
          <div className="field">
            <span>{t("Tool exposure")}</span>
            <Select
              variant="field"
              ariaLabel={t("Tool exposure")}
              value={form.exposure}
              options={[
                { value: "", label: t("Default") },
                ...MCP_EXPOSURES.map((value) => ({ value, label: t(mcpExposures[value]) })),
              ]}
              onChange={(value) => update({ exposure: value })}
            />
          </div>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              name="mcpEnabled"
              checked={form.enabled}
              onChange={(event) => update({ enabled: event.target.checked })}
            />{" "}
            {t("Enabled")}
          </label>
        </SettingsForm>
      )}
      {editing && (
        <div className="flex gap-2">
          {selected && (
            <button
              className="button provider-danger"
              type="button"
              disabled={remove.busy}
              onClick={() =>
                void remove.run(async () => {
                  await globalMcp.deleteServer(selected);
                  setSelected("");
                  setName("");
                  setForm(emptyMcpForm());
                  setEditing(false);
                  refresh();
                })
              }
            >
              <Trash2 /> {t("Remove server")}
            </button>
          )}
          <button type="button" className="button" onClick={() => setEditing(false)}>
            {t("Cancel")}
          </button>
        </div>
      )}
      <ErrorLine message={remove.error} />
    </div>
  );
}

function McpTab() {
  const [revision, setRevision] = useState(0);
  const { data, error } = useQuery(globalMcp.getState, revision);
  const [lastData, setLastData] = useState<typeof data>();
  useEffect(() => {
    if (data) setLastData(data);
  }, [data]);
  const visible = data ?? lastData;
  return (
    <div className="stack">
      <ErrorLine message={error} />
      {visible && (
        <McpForm
          configs={visible.servers}
          servers={visible.status}
          refresh={() => setRevision((value) => value + 1)}
        />
      )}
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
          {t(settingsTabs.find(([id]) => id === tab)?.[1] ?? "General")}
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
