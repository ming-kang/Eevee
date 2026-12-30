import type { EngineSettings, ModelChoice, ModelInfo } from "@eevee/protocol";
import { Check, ChevronRight, ChevronsUpDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { runAction } from "../../lib/workbench-actions.ts";
import { useProjects } from "../../store/projects-store.ts";
import { Button, Dialog, ErrorBanner, Spinner } from "../../ui/index.ts";
import { createEditor, SaveControls, settingsChanged, useEditor, useSettings } from "./forms.tsx";
import { useLabels } from "./labels.ts";
import {
  type Bindings,
  bindings,
  groupedModels,
  levels,
  modelChanges,
  type Role,
  roles,
  sameModel,
  selectModel,
} from "./models.ts";

type Manage = (providerId?: string) => void;
const modelEditor = createEditor<Bindings>();

function ChooseModel({
  role,
  models,
  current,
  choose,
  close,
}: {
  role: Role;
  models: ModelInfo[];
  current: ModelChoice | null;
  choose: (model: ModelChoice | null) => void;
  close: () => void;
}) {
  const t = useLabels();
  const [query, setQuery] = useState("");
  const groups = groupedModels(models, query);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  return (
    <Dialog
      open
      title={`${role} · ${t.model}`}
      onClose={close}
      footer={
        <>
          {current && <Button onClick={() => choose(null)}>{t.select}</Button>}
          <Button onClick={close}>{t.cancel}</Button>
        </>
      }
    >
      <input
        className="st-field st-find"
        ref={input}
        value={query}
        type="search"
        aria-label={t.modelSearch}
        placeholder={t.modelSearch}
        onChange={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && query) {
            e.preventDefault();
            setQuery("");
          }
        }}
      />
      {!groups.size && <p className="st-note">{t.noMatches}</p>}
      {Array.from(groups, ([provider, choices]) => (
        <div key={provider} className="st-choices">
          <h3>{provider}</h3>
          {choices.map((model) => (
            <button
              key={model.id}
              type="button"
              aria-pressed={sameModel(model, current)}
              onClick={() => choose(selectModel(model, current))}
            >
              <span>
                {model.id}
                {model.name !== model.id && <small>{model.name}</small>}
              </span>
              {sameModel(model, current) && <Check size={16} />}
            </button>
          ))}
        </div>
      ))}
    </Dialog>
  );
}

function RoleSettings({
  models,
  settings,
  loading,
  refresh,
}: {
  models: ModelInfo[];
  settings: EngineSettings;
  loading: boolean;
  refresh: () => void;
}) {
  const t = useLabels();
  const [choosing, setChoosing] = useState<Role>();
  const editor = useEditor(modelEditor, "roles", bindings(settings), refresh);
  const { value, busy } = editor;
  const save = () =>
    void editor.save(async () => {
      const latest = await client.getSettings();
      const changes = modelChanges(editor.base, value, bindings(latest));
      if (changes.conflict) throw new Error(`${changes.conflict} · ${t.conflict}`);
      if (Object.keys(changes.patch.models ?? {}).length) await client.patchSettings(changes.patch);
      settingsChanged();
    });
  return (
    <>
      <p className="st-note">{t.modelNote}</p>
      {roles.map((role) => {
        const choice = value[role];
        const model = models.find((model) => sameModel(model, choice));
        const supported = levels(model);
        const current =
          choice?.thinkingLevel && supported.includes(choice.thinkingLevel)
            ? choice.thinkingLevel
            : supported.includes("off")
              ? "off"
              : supported[0];
        return (
          <div className="st-model" key={role}>
            <div className="st-label">
              {role}
              <small>{t[role]}</small>
            </div>
            <button
              type="button"
              className="st-model-button"
              aria-label={`${role} · ${t.model}`}
              title={choice ? `${choice.provider} / ${choice.modelId}` : t.select}
              disabled={busy}
              onClick={() => setChoosing(role)}
            >
              <span>
                {choice?.modelId ?? t.select}
                {choice && (
                  <small className={model ? undefined : "st-warning"}>
                    {choice.provider}
                    {!model && ` · ${t.unavailable}`}
                  </small>
                )}
              </span>
              <ChevronsUpDown size={14} />
            </button>
            {choice && supported.length > 1 && (
              <select
                className="st-field"
                aria-label={`${role} · ${t.thinkingLevel}`}
                title={`${role} · ${t.thinkingLevel}`}
                disabled={busy}
                value={current}
                onChange={(event) => {
                  const thinkingLevel = supported.find(
                    (level) => level === event.currentTarget.value,
                  );
                  if (thinkingLevel)
                    editor.change({ ...value, [role]: { ...choice, thinkingLevel } });
                }}
              >
                {supported.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            )}
            {supported.length === 1 && (
              <span className="st-note" title={t.thinkingLevel}>
                {current}
              </span>
            )}
          </div>
        );
      })}
      <SaveControls editor={editor} onSave={save} disabled={loading} />
      {choosing && (
        <ChooseModel
          role={choosing}
          current={value[choosing]}
          models={models}
          close={() => setChoosing(undefined)}
          choose={(model) => {
            editor.change({ ...value, [choosing]: model });
            setChoosing(undefined);
          }}
        />
      )}
    </>
  );
}

export function Models({ active, manage }: { active: boolean; manage: Manage }) {
  const t = useLabels();
  const { projects, loading } = useProjects();
  const settings = useSettings(active);
  const catalog = useQuery("available", active, (signal) =>
    client.listModels({ available: true, signal }),
  );
  const readiness = useQuery("ready", active, client.ready);
  const { refresh } = readiness;
  const { refresh: reloadModels } = catalog;
  useEffect(() => {
    if (!active) return;
    const reload = () => {
      refresh();
      reloadModels();
    };
    window.addEventListener("eevee:settings-changed", reload);
    return () => window.removeEventListener("eevee:settings-changed", reload);
  }, [active, refresh, reloadModels]);
  const models = catalog.data?.models.filter((model) => model.available);
  const issues = readiness.data?.issues.filter(
    (issue) =>
      ["router_model", "worker_model", "auth"].includes(issue.area) &&
      issue.code !== "model_unconfigured",
  );
  const error = settings.error ?? catalog.error;
  const reload = () => {
    settings.refresh();
    reloadModels();
    refresh();
  };
  return (
    <>
      <div className="st-row">
        <h2 className="st-label">{t.defaults}</h2>
        <Button
          variant="outline"
          onClick={() => manage(issues?.find((issue) => issue.provider)?.provider)}
        >
          {t.manage}
          <ChevronRight size={15} />
        </Button>
      </div>
      {error != null ? (
        <ErrorBanner error={error} onRetry={reload} />
      ) : !models || !settings.data ? (
        <Spinner />
      ) : (
        <>
          {!models.length && <p className="st-note">{t.noModels}</p>}
          {issues?.map((issue) => (
            <ErrorBanner key={`${issue.area}:${issue.provider}:${issue.message}`} error={issue} />
          ))}
          <RoleSettings
            models={models}
            settings={settings.data}
            loading={catalog.loading || settings.loading}
            refresh={reload}
          />
        </>
      )}
      {readiness.error != null && <ErrorBanner error={readiness.error} onRetry={refresh} />}
      {readiness.data?.ready && !loading && !projects.length && (
        <div className="st-row">
          <span>{t.setupDone}</span>
          <Button variant="solid" onClick={() => runAction("new-project")}>
            {t.create}
          </Button>
        </div>
      )}
    </>
  );
}
