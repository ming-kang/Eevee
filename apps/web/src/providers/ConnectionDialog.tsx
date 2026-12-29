import {
  deepEqualJson,
  describeProviderConnectionNote,
  type ProbeProviderRequest,
  type ProviderCatalogResponse,
  type ProviderDetail,
  type ProviderDetailResponse,
  providerBaseUrlPlaceholder,
} from "@eevee/protocol";
import { ScanSearch } from "lucide-react";
import { useState } from "react";
import { client } from "../lib/client.ts";
import { createEditor, settingsChanged, useEditor } from "../surfaces/settings/forms.tsx";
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
import { DiscoveryDialog } from "./DiscoveryDialog.tsx";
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
  const [probe, setProbe] = useState<ProbeProviderRequest>();
  const [issue, setIssue] = useState<unknown>();
  const editor = useEditor(
    drafts,
    provider ? `provider:${provider.id}` : "new",
    connectionDraft(provider?.config),
    close,
  );
  const draft = editor.value;
  const preset = customValues(draft, catalog.supportedApis, taken);
  const fields = provider ? draft : preset;
  const defaults = defaultsFor(provider, catalog);
  const api = fields.api || defaults.api;
  const schema = api ? (catalog.compatSchemas[api] ?? []) : [];
  const url = fields.baseUrl.trim() || defaults.baseUrl;
  const note = describeProviderConnectionNote(url, api);
  function edit(changes: Partial<ConnectionDraft>, invalidate = true) {
    setIssue(undefined);
    editor.change({ ...draft, ...changes, models: invalidate ? [] : draft.models });
  }
  const save = () =>
    void editor.save(async () => {
      try {
        if (provider) {
          const patch = connectionPatch(draft, provider, schema, t);
          if (!Object.keys(patch).length) return;
          const { provider: latest } = await client.getProviderDetail(provider.id);
          if (!deepEqualJson(connectionDraft(latest.config), editor.base))
            throw new Error(t.conflict);
          changed(await client.updateProvider(provider.id, patch));
        } else {
          changed(await client.createProvider(createRequest(preset, taken, schema, t)));
        }
        settingsChanged();
      } catch (error) {
        throw new Error(safeProblem(error, [draft.key, ...draft.headers.map((row) => row.value)]));
      }
    });
  return (
    <EditorDialog
      title={provider ? `${provider.name} · ${t.connection}` : t.add}
      editor={editor}
      close={close}
      save={save}
      confirm={provider ? t.save : t.addItem}
      actions={
        !provider && (
          <Button
            variant="outline"
            className="pv-start"
            disabled={editor.busy}
            onClick={() => {
              try {
                setProbe(probeRequest(preset, t));
              } catch (error) {
                setIssue(error);
              }
            }}
          >
            <ScanSearch size={14} />
            {t.discover}
          </Button>
        )
      }
    >
      <Field
        label={t.baseUrl}
        value={fields.baseUrl}
        placeholder={defaults.baseUrl || providerBaseUrlPlaceholder(api)}
        change={(baseUrl) => edit({ baseUrl })}
      />
      {note?.warning && <p className="st-warning">{t.versionWarning}</p>}
      {provider && url !== provider.baseUrl && draft.baseUrl !== editor.base.baseUrl && (
        <p className="st-warning">{t.endpointWarning}</p>
      )}
      <div className="pv-pair">
        <ApiSelect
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
      </div>
      <div className="pv-pair">
        <Field
          label={t.providerId}
          value={provider?.id ?? draft.id ?? ""}
          placeholder={preset.id}
          readOnly={!!provider}
          change={(id) => edit({ id }, false)}
        />
        <Field
          label={t.displayName}
          value={fields.name ?? ""}
          placeholder={provider?.name ?? preset.id}
          change={(name) => edit({ name }, false)}
        />
      </div>
      {!provider && <SecretField value={draft.key} change={(key) => edit({ key })} />}
      <Headers rows={draft.headers} change={(headers) => edit({ headers })} />
      <Compatibility
        draft={draft.compat}
        schema={schema}
        change={(compat) => edit({ compat }, false)}
      />
      {issue != null && <ErrorBanner error={issue} />}
      {!!draft.models.length && (
        <p className="st-note">
          {t.selected} · {draft.models.length} {t.models}
        </p>
      )}
      {probe && (
        <DiscoveryDialog
          draft={probe}
          apis={catalog.supportedApis}
          selected={draft.models}
          choose={(models) => editor.change({ ...draft, models })}
          close={() => setProbe(undefined)}
        />
      )}
    </EditorDialog>
  );
}
