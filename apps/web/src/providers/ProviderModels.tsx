import type {
  ModelDetail,
  ProviderCatalogResponse,
  ProviderDetail,
  ProviderDetailResponse,
  SmokeTestModelResponse,
  ThinkingLevel,
} from "@eevee/protocol";
import { FlaskConical, Pencil, Plus, RefreshCw, ScanSearch } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import type { RoleBindings } from "../surfaces/settings/models.ts";
import { Button, Dialog, ErrorBanner, IconButton, pushToast } from "../ui/index.ts";
import { DiscoveryDialog } from "./DiscoveryDialog.tsx";
import { Filter } from "./EditorFields.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";
import { ModelDialog } from "./ModelDialog.tsx";

function TestDialog({ model, close }: { model: ModelDetail; close: () => void }) {
  const t = useLabels();
  const task = useTask();
  const [result, setResult] = useState<SmokeTestModelResponse>();
  const [thinkingLevel, setThinking] = useState<ThinkingLevel>();
  const [tools, setTools] = useState(false);
  const request = useRef<AbortController>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const run = () =>
    void task.run(async () => {
      const controller = new AbortController();
      request.current = controller;
      setResult(undefined);
      const response = await client.testProviderModel(
        model.provider,
        model.id,
        { thinkingLevel, testTools: tools },
        controller.signal,
      );
      if (!response.ok) throw new Error(response.error || t.testFailed);
      setResult(response);
    });
  return (
    <Dialog
      open
      title={`${t.test} · ${model.name}`}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>{t.cancel}</Button>
          <Button variant="solid" loading={task.busy} onClick={run}>
            {t.testRun}
          </Button>
        </>
      }
    >
      <fieldset disabled={task.busy} className="pv-stack">
        <p className="st-note">{t.testHint}</p>
        {model.supportedThinkingLevels.length > 0 && (
          <label className="st-field-label">
            {t.thinkingLevel}
            <select
              className="st-field"
              value={thinkingLevel ?? ""}
              onChange={(event) => {
                setThinking(
                  model.supportedThinkingLevels.find(
                    (level) => level === event.currentTarget.value,
                  ),
                );
                setResult(undefined);
                task.clear();
              }}
            >
              <option value="">{t.default}</option>
              {model.supportedThinkingLevels.map((level) => (
                <option value={level} key={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="pv-check">
          <input
            type="checkbox"
            checked={tools}
            onChange={(event) => {
              setTools(event.currentTarget.checked);
              setResult(undefined);
              task.clear();
            }}
          />
          {t.testTools}
        </label>
        {task.error != null && <ErrorBanner title={t.testFailed} error={safeProblem(task.error)} />}
        {result && (
          <span role="status">
            {t.testPassed} · {Math.round(result.totalMs)} ms
            {result.usage && ` · ${result.usage.totalTokens} tokens`}
          </span>
        )}
      </fieldset>
    </Dialog>
  );
}

type Props = {
  bindings: RoleBindings;
  provider: ProviderDetail;
  catalog: ProviderCatalogResponse;
  changed: (result: ProviderDetailResponse) => void;
};

export function ProviderModels({ provider, catalog, changed, bindings }: Props) {
  const t = useLabels();
  const locale = useLocale();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const [editor, setEditor] = useState<ModelDetail | "new">();
  const [test, setTest] = useState<ModelDetail>();
  const [importing, setImporting] = useState(false);
  const task = useTask();
  const matches = provider.models.filter((model) =>
    `${model.name} ${model.id}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const refresh = () =>
    void task.run(async () => {
      const response = await client.refreshModels({ providers: [provider.id], force: true });
      settingsChanged();
      const problem = response.errors[provider.id];
      if (problem) throw new Error(safeProblem(problem));
      pushToast({ title: t.refreshed, tone: "success" });
    });
  return (
    <section className="pv-models">
      <div className="pv-toolbar">
        <h3 className="pv-subhead">
          {t.models} · {provider.models.length}
        </h3>
        <div className="pv-actions">
          <IconButton aria-label={t.refresh} size="sm" loading={task.busy} onClick={refresh}>
            <RefreshCw size={14} />
          </IconButton>
          <Button
            size="sm"
            variant="outline"
            disabled={task.busy}
            onClick={() => setImporting(true)}
          >
            <ScanSearch size={14} />
            {t.import}
          </Button>
          <Button size="sm" variant="outline" disabled={task.busy} onClick={() => setEditor("new")}>
            <Plus size={14} />
            {t.addModel}
          </Button>
        </div>
      </div>
      {task.error != null && <ErrorBanner error={task.error} onRetry={refresh} />}
      {(provider.models.length > 8 || query) && (
        <Filter
          label={t.filter}
          value={query}
          change={(next) => {
            setLimit(50);
            setQuery(next);
          }}
        />
      )}
      {!matches.length && (
        <p className="st-note">{provider.models.length ? t.noResults : t.noModels}</p>
      )}
      {matches.slice(0, limit).map((model) => {
        const meta = [
          model.name !== model.id && model.id,
          model.isCustom ? t.custom : model.hasOverride ? t.override : undefined,
          model.contextWindow ? `${model.contextWindow.toLocaleString(locale)} tokens` : undefined,
          model.reasoning && t.reasoning,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <div key={model.id} className="pv-row">
            <div className="pv-name">
              <span title={model.name}>{model.name}</span>
              <small className="st-note" title={meta}>
                {meta}
              </small>
            </div>
            <div className="pv-actions">
              <Button
                size="sm"
                aria-label={`${t.test} · ${model.name}`}
                onClick={() => setTest(model)}
              >
                <FlaskConical size={14} />
                {t.test}
              </Button>
              <IconButton
                size="sm"
                aria-label={`${t.edit} · ${model.name}`}
                onClick={() => setEditor(model)}
              >
                <Pencil size={14} />
              </IconButton>
            </div>
          </div>
        );
      })}
      {matches.length > limit && <Button onClick={() => setLimit(limit + 50)}>{t.more}</Button>}
      {editor && (
        <ModelDialog
          bindings={bindings}
          provider={provider}
          catalog={catalog}
          model={editor === "new" ? undefined : editor}
          close={() => setEditor(undefined)}
          changed={changed}
        />
      )}
      {importing && (
        <DiscoveryDialog
          provider={provider}
          apis={catalog.supportedApis}
          close={() => setImporting(false)}
        />
      )}
      {test && <TestDialog model={test} close={() => setTest(undefined)} />}
    </section>
  );
}
