import {
  deepEqualJson,
  type ImportProviderModelsRequest,
  type ProbeProviderRequest,
  type ProviderCatalogResponse,
  type ProviderDetail,
  type ProviderDetailResponse,
} from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useId, useRef, useState } from "react";
import { client } from "../lib/client.ts";
import { Confirm, createEditor, settingsChanged, useEditor } from "../surfaces/settings/forms.tsx";
import { Button, ErrorBanner } from "../ui/index.ts";
import {
  type ConnectionDraft,
  connectionDraft,
  connectionPatch,
  createRequest,
  customValues,
  defaultsFor,
  probeRequest,
} from "./connection.ts";
import { useConnectionLabels } from "./connection-labels.ts";
import { DiscoveryDialog, ManualModelDialog } from "./DiscoveryDialog.tsx";
import {
  ApiSelect,
  Compatibility,
  EditorDialog,
  Field,
  Headers,
  SecretField,
} from "./EditorFields.tsx";
import { safeProblem } from "./fields.ts";
import { useLabels } from "./labels.ts";
import { baseExample, requestPreview, validBaseUrl } from "./presets.ts";
import "./connection.css";

const drafts = createEditor<ConnectionDraft>();

type ConnectionProps = {
  provider?: ProviderDetail;
  catalog: ProviderCatalogResponse;
  taken?: ReadonlySet<string>;
  close: () => void;
  changed: (result: ProviderDetailResponse) => void;
};

export function ConnectionDialog({
  provider,
  catalog,
  taken = new Set(),
  close,
  changed,
}: ConnectionProps) {
  const t = useLabels();
  const copy = useConnectionLabels();
  const first = useRef<HTMLInputElement>(null);
  const description = useId();
  const [step, setStep] = useState<{ manual: boolean; draft: ProbeProviderRequest }>();
  const [issue, setIssue] = useState<unknown>();
  const [rejected, reject] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const editor = useEditor(
    drafts,
    provider ? `provider:${provider.id}` : "new",
    connectionDraft(provider?.config),
    close,
    copy.saved,
  );
  const draft = editor.value;
  const preset = customValues(draft, catalog.supportedApis, taken);
  const fields = provider ? draft : preset;
  const defaults = defaultsFor(provider, catalog);
  const api = fields.api || defaults.api;
  const schema = api ? (catalog.compatSchemas[api] ?? []) : [];
  const url = fields.baseUrl.trim() || defaults.baseUrl;
  const invalid = rejected || (!!url && !validBaseUrl(url));
  const example = baseExample(api);
  const preview = requestPreview(url || (!provider ? example : ""), api, provider);
  const previewLabel = provider?.models.length
    ? copy.defaultExample
    : url
      ? copy.preview
      : copy.example;
  const changedUrl = provider && url !== provider.baseUrl && draft.baseUrl !== editor.base.baseUrl;

  function edit(changes: Partial<ConnectionDraft>) {
    setIssue(undefined);
    editor.change({ ...draft, ...changes });
  }
  function next(manual: boolean) {
    try {
      if (invalid) throw new Error(t.badUrl);
      createRequest(preset, taken, schema, t);
      setStep({ manual, draft: probeRequest(preset, t) });
    } catch (error) {
      setIssue(error);
    }
  }
  function save(models: ImportProviderModelsRequest["models"] = []) {
    void editor.save(async () => {
      try {
        if (invalid) throw new Error(t.badUrl);
        if (provider) {
          const patch = connectionPatch(draft, provider, schema, t);
          if (!Object.keys(patch).length) return;
          const { provider: latest } = await client.getProviderDetail(provider.id);
          if (!deepEqualJson(connectionDraft(latest.config), editor.base))
            throw new Error(t.conflict);
          changed(await client.updateProvider(provider.id, patch));
        } else {
          changed(await client.createProvider(createRequest(preset, taken, schema, t, models)));
        }
        settingsChanged();
      } catch (error) {
        throw new Error(safeProblem(error, [draft.key, ...draft.headers.map((row) => row.value)]));
      }
    });
  }
  if (step) {
    const props = {
      draft: step.draft,
      name: preset.name || preset.id,
      busy: editor.busy,
      error: editor.error,
      choose: save,
      close: () => setStep(undefined),
    };
    return step.manual ? (
      <ManualModelDialog {...props} />
    ) : (
      <DiscoveryDialog
        {...props}
        apis={catalog.supportedApis}
        manual={() => setStep({ ...step, manual: true })}
      />
    );
  }
  return (
    <EditorDialog
      className="pv-setup"
      initialFocusRef={first}
      title={provider ? `${provider.name} · ${t.connection}` : t.newCustom}
      editor={editor}
      close={close}
      save={() => (changedUrl && !invalid ? setConfirm(true) : save())}
      footer={
        provider ? undefined : (
          <>
            {issue != null && <ErrorBanner error={issue} />}
            <Button disabled={editor.busy} onClick={() => next(true)}>
              {copy.manual}
            </Button>
            <Button disabled={editor.busy} variant="solid" onClick={() => next(false)}>
              {t.discover}
            </Button>
          </>
        )
      }
    >
      <Field
        inputRef={first}
        label={copy.name}
        value={draft.name ?? ""}
        placeholder={provider?.name ?? (preset.name || preset.id)}
        change={(name) => edit({ name })}
      />
      <ApiSelect
        label="API Type"
        apis={catalog.supportedApis}
        value={fields.api ?? ""}
        change={(api) => edit({ api })}
        fallback={
          defaults.api
            ? `${t.default} · ${defaults.api}`
            : provider?.kind === "builtin"
              ? t.default
              : undefined
        }
      />
      <div className="pv-target">
        <Field
          label="BaseURL"
          describedBy={description}
          invalid={invalid}
          value={fields.baseUrl}
          placeholder={defaults.baseUrl || example}
          change={(baseUrl) => {
            const sensitive = /[@?#]/.test(baseUrl);
            reject(sensitive);
            edit({ baseUrl: sensitive ? "" : baseUrl });
          }}
        />
        <div id={description} className="st-note" aria-live="polite">
          {invalid ? (
            <span className="st-warning">{t.badUrl}</span>
          ) : preview ? (
            <>
              <span>{previewLabel}</span>
              <code>{preview}</code>
            </>
          ) : provider || (api && url) ? (
            copy.dynamic
          ) : null}
        </div>
      </div>
      {!provider && (
        <SecretField
          value={draft.key}
          placeholder={copy.optional}
          change={(key) => edit({ key })}
        />
      )}
      <details className="pv-advanced">
        <summary>
          <ChevronRight size={15} />
          {t.advanced}
        </summary>
        <div className="pv-stack">
          <Field
            label={t.providerId}
            value={provider?.id ?? draft.id ?? ""}
            placeholder={preset.id}
            readOnly={!!provider}
            change={(id) => edit({ id })}
          />
          <label className="st-field-label">
            {t.authHeader}
            <select
              className="st-field"
              value={fields.authHeader === undefined ? "" : String(fields.authHeader)}
              onChange={(event) => {
                const value = event.currentTarget.value;
                edit({ authHeader: value === "" ? undefined : value === "true" });
              }}
            >
              <option value="">{t.default}</option>
              <option value="true">{t.bearer}</option>
              <option value="false">{t.native}</option>
            </select>
          </label>
          <Headers rows={draft.headers} change={(headers) => edit({ headers })} />
          <Compatibility
            draft={draft.compat}
            schema={schema}
            change={(compat) => edit({ compat })}
          />
          {!provider && (
            <Button disabled={!editor.dirty} loading={editor.busy} onClick={() => save()}>
              {copy.only}
            </Button>
          )}
        </div>
      </details>
      {confirm && provider && (
        <Confirm
          danger
          title={`${provider.name} · ${copy.change}`}
          confirm={t.save}
          busy={editor.busy}
          onClose={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            save();
          }}
        >
          <p>{t.endpointWarning}</p>
          <code>{url || t.default}</code>
        </Confirm>
      )}
    </EditorDialog>
  );
}
