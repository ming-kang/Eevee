import { deepEqualJson, type McpServerConfigPayload } from "@eevee/protocol";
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
import { Button, Dialog, ErrorBanner, SegmentedControl } from "../ui/index.ts";
import { ConnectionFields } from "./ConnectionFields.tsx";
import { ConnectionReview } from "./ConnectionReview.tsx";
import {
  buildConfig,
  type Connection,
  connection,
  connectionChanged,
  validateName,
} from "./connection.ts";
import { importServers, parseServers, type ServerEntry, updateServerChoice } from "./import.ts";
import { useLabels } from "./labels.ts";
import { mcp, mcpState } from "./mcp-state.ts";
import { serverConfig, withEnabled } from "./policies.ts";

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
  const [review, setReview] = useState<{
    entries: ServerEntry[];
    before?: McpServerConfigPayload;
  }>();
  const [issue, setIssue] = useState<string>();
  const enabling = review?.entries.filter(([, entry]) => entry.enabled !== false).length;
  const close = () => {
    if (!editor.busy) onClose();
  };
  function inspect() {
    setIssue(undefined);
    try {
      if (mode === "json") {
        setReview({ entries: parseServers(json.value, names, t) });
      } else {
        const id = name ?? form.value.name.trim();
        if (!name) validateName(id, names, t);
        else if (connectionChanged(form.base, config)) throw new Error(settings.conflict);
        const next = buildConfig(form.value, locale, config);
        setReview({ entries: [[id, next]], before: config });
      }
    } catch (error) {
      setIssue(errorDetail(error));
    }
  }
  function save() {
    if (!review) return;
    void editor.save(async () => {
      let partial = false;
      await mcpState.change(async (latest) => {
        if (name) {
          const entry = review.entries[0];
          if (!entry || !deepEqualJson(review.before, serverConfig(latest, name)))
            throw new Error(settings.conflict);
          await mcp.upsertServer(name, { config: entry[1] });
          return;
        }
        const result = await importServers(
          review.entries,
          latest,
          (id, config) => mcp.upsertServer(id, { config }),
          t,
        );
        if (result) {
          partial = true;
          imports.publish("", { base: "", value: result.text, busy: false, error: result.error });
          setReview(undefined);
        }
      }, t.changed);
      settingsChanged();
      if (!partial) onClose();
    });
  }
  if (review)
    return (
      <Dialog
        key="review"
        open
        className="ext-edit"
        title={t.reviewServers}
        onClose={close}
        footer={
          <>
            {editor.error != null && <ErrorBanner title={t.saveFailed} error={editor.error} />}
            <Button disabled={editor.busy} onClick={() => setReview(undefined)}>
              {t.back}
            </Button>
            <Button variant="solid" disabled={!editor.dirty} loading={editor.busy} onClick={save}>
              {enabling ? t.enableCount(enabling) : t.onlySave}
            </Button>
          </>
        }
      >
        <fieldset className="ext-form" disabled={editor.busy}>
          <ConnectionReview
            editing={!!name}
            entries={review.entries}
            change={(id, enabled) => {
              if (mode === "json") json.change(updateServerChoice(json.value, id, enabled, t));
              else form.change({ ...form.value, start: enabled });
              const entries = review.entries.map(
                (entry): ServerEntry =>
                  entry[0] === id ? [id, withEnabled(entry[1], enabled)] : entry,
              );
              setReview({ ...review, entries });
            }}
          />
        </fieldset>
      </Dialog>
    );
  return (
    <Dialog
      key="form"
      open
      className="ext-edit"
      title={name ? `${t.edit} · ${name}` : t.addServer}
      onClose={close}
      footer={
        <>
          {issue && (
            <span className="ext-issue" role="status">
              {issue}
            </span>
          )}
          {!editor.dirty && <Button onClick={close}>{settings.cancel}</Button>}
          <SaveControls
            editor={editor}
            onSave={inspect}
            saveLabel={t.review}
            disabled={!!name && !config}
          />
        </>
      }
    >
      <fieldset disabled={editor.busy} className="ext-form" onInput={() => setIssue(undefined)}>
        {!name && (
          <SegmentedControl<"form" | "json">
            label={t.add}
            value={mode}
            options={[
              { value: "form", label: t.form },
              { value: "json", label: t.json },
            ]}
            onChange={(value) => {
              setIssue(undefined);
              setMode(value);
            }}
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
        {mode === "form" && (
          <label className="ext-check ext-start">
            {t.start}
            <input
              type="checkbox"
              className="st-switch"
              role="switch"
              aria-checked={form.value.start}
              checked={form.value.start}
              onChange={(e) => form.change({ ...form.value, start: e.currentTarget.checked })}
            />
          </label>
        )}
        {name && !config && <p className="st-note">{t.missing}</p>}
      </fieldset>
    </Dialog>
  );
}
