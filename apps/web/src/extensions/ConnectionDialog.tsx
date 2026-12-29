import type { McpServerConfigPayload } from "@eevee/protocol";
import { useState, useSyncExternalStore } from "react";
import { useLocale } from "../i18n.ts";
import { errorDetail } from "../lib/errors.ts";
import {
  createEditor,
  SaveControls,
  settingsChanged,
  useEditor,
} from "../surfaces/settings/forms.tsx";
import { useLabels as useSettingLabels } from "../surfaces/settings/labels.ts";
import { Dialog, SegmentedControl } from "../ui/index.ts";
import { ConnectionFields } from "./ConnectionFields.tsx";
import {
  buildConfig,
  type Connection,
  connection,
  connectionChanged,
  validateName,
} from "./connection.ts";
import { importServers, parseServers } from "./import.ts";
import { useLabels } from "./labels.ts";
import { mcp, mcpState } from "./mcp-state.ts";
import { serverConfig, serverNames } from "./policies.ts";

const forms = createEditor<Connection>();
const imports = createEditor<string>();

export function useConnectionDrafts() {
  useSyncExternalStore(forms.subscribe, () => forms.pending.size);
  const json = useSyncExternalStore(imports.subscribe, () => imports.pending.has(""));
  const drafts = new Set(forms.pending.keys());
  if (json) drafts.add("");
  return drafts;
}

export function ConnectionDialog({
  name,
  config,
  names,
  onClose,
}: {
  name?: string;
  config?: McpServerConfigPayload;
  names: string[];
  onClose: () => void;
}) {
  const t = useLabels();
  const locale = useLocale();
  const settings = useSettingLabels();
  const form = useEditor(forms, name ?? "", connection(name, config), mcpState.refresh);
  const json = useEditor(imports, "", "", mcpState.refresh);
  const [mode, setMode] = useState<"form" | "json">(
    !name && json.dirty && !form.dirty ? "json" : "form",
  );
  const editor = mode === "json" ? json : form;
  let preview: ReturnType<typeof parseServers> | undefined;
  let issue: string | undefined;
  if (editor.dirty) {
    try {
      if (mode === "json") preview = parseServers(json.value, editor.busy ? [] : names, t);
      else if (!editor.busy) {
        if (!name) validateName(form.value.name.trim(), names, t);
        buildConfig(form.value, locale, config);
      }
    } catch (error) {
      issue = errorDetail(error);
    }
  }
  const enabling = preview?.filter(([, entry]) => entry.enabled !== false).length;
  let saveLabel: string | undefined;
  if (enabling) saveLabel = t.enableCount(enabling);
  if (!name && mode === "form" && form.value.start) saveLabel = t.saveAndEnable;
  function save() {
    void editor.save(async () => {
      let partial = false;
      await mcpState.change(async (latest) => {
        if (mode === "json") {
          const result = await importServers(
            json.value,
            latest,
            (id, config) => mcp.upsertServer(id, { config }),
            t,
          );
          if (result) {
            partial = true;
            imports.publish("", { base: "", value: result.text, busy: false, error: result.error });
          }
          return;
        }
        const id = name ?? form.value.name.trim();
        const previous = serverConfig(latest, id);
        if (name) {
          if (connectionChanged(form.base, previous)) throw new Error(settings.conflict);
        } else validateName(id, serverNames(latest), t);
        const config = buildConfig(form.value, locale, previous);
        await mcp.upsertServer(id, { config });
      }, t.changed);
      settingsChanged();
      if (!partial) onClose();
    });
  }
  return (
    <Dialog
      open
      className="ext-edit"
      title={name ? `${t.edit} · ${name}` : t.add}
      onClose={() => {
        if (!editor.busy) onClose();
      }}
      footer={
        <>
          {issue && (
            <span className="ext-issue" role="status">
              {issue}
            </span>
          )}
          <SaveControls
            editor={editor}
            onSave={save}
            saveLabel={saveLabel}
            disabled={!!issue || (!!name && !config)}
          />
        </>
      }
    >
      <fieldset disabled={editor.busy} className="ext-form">
        {!name && (
          <SegmentedControl<"form" | "json">
            label={t.add}
            value={mode}
            options={[
              { value: "form", label: t.form },
              { value: "json", label: t.json },
            ]}
            onChange={setMode}
          />
        )}
        {mode === "json" ? (
          <label className="st-field-label">
            <span className="st-note">{t.importHint}</span>
            <textarea
              className="st-field ext-json"
              rows={12}
              autoComplete="off"
              spellCheck={false}
              aria-label="JSON"
              value={json.value}
              onChange={(e) => json.change(e.currentTarget.value)}
            />
          </label>
        ) : (
          <ConnectionFields
            value={form.value}
            change={form.change}
            taken={name ? undefined : names}
          />
        )}
        {preview && (
          <div className="ext-review">
            <strong>
              {t.importReview} · {preview.length}
            </strong>
            {preview.map(([id, entry]) => (
              <div key={id}>
                <span>{id}</span>
                <span>
                  {"url" in entry ? "HTTP" : "stdio"} ·{" "}
                  {entry.enabled === false ? t.status.disabled : t.enabled}
                </span>
              </div>
            ))}
          </div>
        )}
        {!name && mode === "form" && (
          <label className="ext-check">
            <input
              type="checkbox"
              className="st-switch"
              role="switch"
              aria-checked={form.value.start}
              checked={form.value.start}
              onChange={(e) => form.change({ ...form.value, start: e.currentTarget.checked })}
            />
            {t.start}
          </label>
        )}
        <p className="st-note">
          {name && !config
            ? t.missing
            : !name && mode === "form" && !form.value.start
              ? t.statusOff
              : t.trust}
        </p>
      </fieldset>
    </Dialog>
  );
}
