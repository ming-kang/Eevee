import {
  type BuiltinModelCandidate,
  deepEqualJson,
  type ModelDetail,
  type ProviderCatalogResponse,
  type ProviderDetail,
  type ProviderDetailResponse,
  providerBaseUrlPlaceholder,
  THINKING_LEVELS,
  type ThinkingLevelConfig,
} from "@eevee/protocol";
import { RotateCcw, ScanSearch, Trash2 } from "lucide-react";
import { useState } from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import {
  Confirm,
  createEditor,
  settingsChanged,
  useEditor,
  useTask,
} from "../surfaces/settings/forms.tsx";
import type { RoleBindings } from "../surfaces/settings/models.ts";
import { Button, Dialog, ErrorBanner } from "../ui/index.ts";
import { ApiSelect, Compatibility, EditorDialog, Field, Filter, Headers } from "./EditorFields.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";
import {
  ADVANCED_FIELDS,
  applyCandidate,
  COST_FIELDS,
  inheritedCompat,
  type ModelDraft,
  modelDefaults,
  modelDraft,
  modelPatch,
  thinkingRules,
} from "./model.ts";
import { RoleUsage } from "./RoleUsage.tsx";

function MatchDialog({
  provider,
  model,
  api,
  initial,
  choose,
  close,
}: {
  provider: ProviderDetail;
  model?: ModelDetail;
  api?: string;
  initial: string;
  choose: (candidate: BuiltinModelCandidate) => void;
  close: () => void;
}) {
  const t = useLabels();
  const [text, setText] = useState(initial);
  const [query, setQuery] = useState(initial.trim());
  const result = useQuery(query, !!query, async (signal) => {
    await Promise.resolve();
    signal.throwIfAborted();
    let anchor: Pick<ModelDetail, "provider" | "id"> | undefined =
      model ?? provider.models.find((m) => m.api === api) ?? provider.models[0];
    if (!anchor) {
      const { models } = await client.listModels({ signal });
      anchor = models.find((m) => m.api === api) ?? models[0];
    }
    if (!anchor) throw new Error(t.noResults);
    return client.matchBuiltinModel(anchor.provider, anchor.id, { query, limit: 8 }, signal);
  });
  return (
    <Dialog open title={t.match} onClose={close}>
      <p className="st-note">{t.matchHint}</p>
      <form
        className="pv-toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          if (query === text.trim()) result.refresh();
          else setQuery(text.trim());
        }}
      >
        <Filter label={t.filter} value={text} change={setText} />
        <Button type="submit" variant="outline" loading={result.loading} disabled={!text.trim()}>
          {t.match}
        </Button>
      </form>
      {result.error != null && (
        <ErrorBanner error={safeProblem(result.error)} onRetry={result.refresh} />
      )}
      {result.data?.candidates.length === 0 && <p className="st-note">{t.noResults}</p>}
      {result.data?.candidates.map((item) => (
        <div className="pv-row" key={JSON.stringify([item.providerId, item.modelId])}>
          <div className="pv-name">
            <span title={item.name}>{item.name}</span>
            <small className="st-note" title={item.modelId}>
              {item.providerId} / {item.modelId}
            </small>
          </div>
          <Button size="sm" variant="outline" onClick={() => choose(item)}>
            {t.autoFill}
          </Button>
        </div>
      ))}
    </Dialog>
  );
}

function Thinking({
  rules,
  change,
}: {
  rules: ThinkingLevelConfig;
  change: (value: ThinkingLevelConfig) => void;
}) {
  const t = useLabels();
  return (
    <details className="pv-details">
      <summary>
        {t.thinkingLevels} · {THINKING_LEVELS.filter((level) => rules[level].enabled).length}
      </summary>
      {THINKING_LEVELS.map((level) => {
        const rule = rules[level];
        const update = (next: Partial<typeof rule>) =>
          change({ ...rules, [level]: { ...rule, ...next, inherited: false } });
        return (
          <div className="pv-rule" key={level}>
            <label className="pv-check">
              <input
                type="checkbox"
                checked={rule.enabled}
                onChange={(event) => update({ enabled: event.currentTarget.checked })}
              />
              {level}
            </label>
            <input
              className="st-field"
              aria-label={`${level} · ${t.map}`}
              disabled={!rule.enabled}
              value={rule.mappedTo ?? ""}
              placeholder={level}
              onChange={(event) => update({ mappedTo: event.currentTarget.value || undefined })}
            />
            {rule.inherited && <span className="st-note">{t.inherited}</span>}
          </div>
        );
      })}
    </details>
  );
}

const drafts = createEditor<ModelDraft>();
export function ModelDialog({
  bindings,
  provider,
  model,
  catalog,
  close,
  changed,
}: {
  provider: ProviderDetail;
  model?: ModelDetail;
  catalog: ProviderCatalogResponse;
  close: () => void;
  bindings: RoleBindings;
  changed: (result: ProviderDetailResponse) => void;
}) {
  const t = useLabels();
  const [matching, setMatching] = useState(false);
  const [removing, setRemoving] = useState(false);
  const task = useTask();
  const editor = useEditor(
    drafts,
    JSON.stringify([provider.id, model?.id]),
    modelDraft(provider, model),
    close,
    t.modelSaved,
  );
  const draft = editor.value;
  const edit = (patch: Partial<ModelDraft>) => editor.change({ ...draft, ...patch });
  const defaults = modelDefaults(provider, model);
  const api = draft.api || model?.api || defaults.api;
  const schema = api ? (catalog.compatSchemas[api] ?? []) : [];
  const removeLabel = model?.isCustom ? t.delete : t.reset;
  async function checkLatest() {
    if (!model) return;
    const { provider: latest } = await client.getProviderDetail(provider.id);
    const current = latest.models.find((item) => item.id === model?.id);
    if (
      !current ||
      current.isCustom !== model.isCustom ||
      !deepEqualJson(editor.base, modelDraft(latest, current))
    )
      throw new Error(t.conflict);
  }
  const save = () =>
    void editor.save(async () => {
      try {
        const patch = modelPatch(draft, provider, model, schema, t);
        if (!Object.keys(patch).length) return;
        await checkLatest();
        const result = model
          ? await client.updateProviderModel(provider.id, model.id, patch)
          : await client.createProviderModel(provider.id, patch);
        changed(result);
        settingsChanged();
      } catch (error) {
        throw new Error(
          safeProblem(
            error,
            draft.headers.map((row) => row.value),
          ),
        );
      }
    });
  return (
    <EditorDialog
      editor={editor}
      close={close}
      save={save}
      title={model ? `${t.editModel} · ${model.name}` : t.addModel}
      confirm={model ? t.save : t.addModel}
      actions={
        (model?.hasOverride || model?.isCustom) && (
          <Button
            className="pv-start"
            danger
            variant="outline"
            disabled={editor.busy || editor.dirty}
            onClick={() => setRemoving(true)}
          >
            {model.isCustom ? <Trash2 size={15} /> : <RotateCcw size={15} />}
            {removeLabel}
          </Button>
        )
      }
    >
      <div className="pv-pair">
        <Field
          label={t.modelId}
          value={draft.id}
          readOnly={!!model}
          change={(id) => edit({ id })}
        />
        <Field
          label={t.displayName}
          value={draft.name}
          placeholder={draft.id}
          change={(name) => edit({ name })}
        />
      </div>
      <div>
        <Button size="sm" variant="outline" onClick={() => setMatching(true)}>
          <ScanSearch size={14} />
          {t.match}
        </Button>
      </div>
      {(!model || model.isCustom) && (
        <div className="pv-pair">
          <ApiSelect
            value={draft.api}
            change={(api) => edit({ api })}
            apis={catalog.supportedApis}
            fallback={defaults.api ? `${t.default} · ${defaults.api}` : undefined}
          />
          <Field
            label={t.baseUrl}
            value={draft.baseUrl}
            placeholder={defaults.baseUrl || providerBaseUrlPlaceholder(api)}
            change={(baseUrl) => edit({ baseUrl })}
          />
        </div>
      )}
      {draft.baseUrl !== editor.base.baseUrl && <p className="st-warning">{t.endpointWarning}</p>}
      <div className="pv-pair">
        {(["contextWindow", "maxTokens"] as const).map((key) => (
          <Field
            key={key}
            label={t[key]}
            numeric
            value={draft[key]}
            change={(value) => edit({ [key]: value })}
          />
        ))}
      </div>
      <div className="pv-actions">
        <span>{t.inputType}</span>
        {(["text", "image"] as const).map((type) => (
          <label className="pv-check" key={type}>
            <input
              type="checkbox"
              checked={draft.input.includes(type)}
              onChange={(event) =>
                edit({
                  input: event.currentTarget.checked
                    ? [...draft.input, type]
                    : draft.input.filter((item) => item !== type),
                })
              }
            />
            {t[type]}
          </label>
        ))}
        <label className="pv-check">
          <input
            type="checkbox"
            checked={draft.reasoning}
            onChange={(event) => edit({ reasoning: event.currentTarget.checked })}
          />
          {t.reasoning}
        </label>
      </div>
      {draft.reasoning && (
        <Thinking
          rules={draft.thinkingLevels ?? thinkingRules()}
          change={(thinkingLevels) => edit({ thinkingLevels })}
        />
      )}
      <details className="pv-details">
        <summary>{t.cost}</summary>
        <div className="pv-cost">
          {COST_FIELDS.map((key) => (
            <Field
              key={key}
              label={t[key]}
              numeric
              placeholder="0"
              value={draft.cost[key]}
              change={(value) => edit({ cost: { ...draft.cost, [key]: value } })}
            />
          ))}
        </div>
      </details>
      <Compatibility
        draft={draft.compat}
        schema={schema}
        inherited={inheritedCompat(provider, model)}
        change={(compat) => edit({ compat })}
      />
      <Headers rows={draft.headers} change={(headers) => edit({ headers })} />
      <details className="pv-details">
        <summary>{t.advanced} · JSON</summary>
        {ADVANCED_FIELDS.map((key) => (
          <label key={key} className="st-field-label">
            {t[key]}
            <textarea
              className="st-field"
              rows={3}
              spellCheck={false}
              placeholder="{}"
              value={draft.advanced[key]}
              onChange={(event) =>
                edit({ advanced: { ...draft.advanced, [key]: event.currentTarget.value } })
              }
            />
          </label>
        ))}
      </details>
      {matching && (
        <MatchDialog
          provider={provider}
          model={model}
          initial={draft.id}
          api={api}
          close={() => setMatching(false)}
          choose={(candidate) => {
            editor.change(applyCandidate(draft, candidate, api));
            setMatching(false);
          }}
        />
      )}
      {removing && model && (
        <Confirm
          danger
          icon={model.isCustom ? <Trash2 size={15} /> : <RotateCcw size={15} />}
          title={`${removeLabel} · ${model.name}`}
          confirm={removeLabel}
          busy={task.busy}
          error={task.error}
          onClose={() => {
            task.clear();
            setRemoving(false);
          }}
          onConfirm={() =>
            void task.run(async () => {
              await checkLatest();
              changed(await client.deleteProviderModel(provider.id, model.id));
              settingsChanged();
              close();
            })
          }
        >
          {model.isCustom ? t.removeModel : t.resetModel}
          <RoleUsage provider={provider.id} modelId={model.id} bindings={bindings} />
        </Confirm>
      )}
    </EditorDialog>
  );
}
