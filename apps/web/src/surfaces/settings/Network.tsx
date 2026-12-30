import type { NetworkProxy } from "@eevee/protocol";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { client } from "../../lib/client.ts";
import { ErrorBanner, IconButton, Spinner } from "../../ui/index.ts";
import {
  createEditor,
  SaveControls,
  settingsChanged,
  useEditor,
  type useSettings,
} from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { type ProxyDraft, proxyChange, proxyDraft, proxyValue } from "./maintenance.ts";
import { useMaintenanceLabels } from "./maintenance-labels.ts";

const proxyEditor = createEditor<ProxyDraft>();
let paused: NetworkProxy | undefined;

export function Network({ settings }: { settings: ReturnType<typeof useSettings> }) {
  const t = useLabels();
  const m = useMaintenanceLabels();
  const [visible, setVisible] = useState(false);
  const editor = useEditor(
    proxyEditor,
    "proxy",
    proxyDraft(settings.data?.proxy, paused),
    settings.refresh,
  );
  const { value, change, busy } = editor;
  const valid = proxyValue(value) !== undefined;
  const locked = busy || settings.loading || !settings.data;
  const save = () =>
    void editor.save(async () => {
      const current = (await client.getSettings()).proxy;
      const result = proxyChange(editor.base, value, current);
      if (result.invalid) throw new Error(m.invalid);
      if (result.conflict) throw new Error(t.conflict);
      if (result.patch) await client.patchSettings(result.patch);
      paused = value.enabled ? undefined : value;
      setVisible(false);
      settingsChanged();
    });
  return (
    <>
      <div className="st-head">
        <h2 id="st-network" tabIndex={-1} className="st-heading">
          {m.proxy}
        </h2>
        {settings.data || editor.dirty ? (
          <label className="st-switch-hit">
            <input
              id="st-proxy-enabled"
              type="checkbox"
              role="switch"
              aria-label={m.proxy}
              aria-checked={value.enabled}
              checked={value.enabled}
              disabled={locked}
              onChange={(event) => {
                setVisible(false);
                change({ ...value, enabled: event.currentTarget.checked });
              }}
            />
          </label>
        ) : (
          settings.loading && <Spinner />
        )}
      </div>
      {settings.error != null && <ErrorBanner error={settings.error} onRetry={settings.refresh} />}
      {(settings.data || editor.dirty) && (
        <>
          {!value.enabled && <p className="st-note">{m.proxyNote}</p>}
          <div className="st-proxy-row">
            <label htmlFor="st-proxy">{m.url}</label>
            <div className="st-secret">
              <input
                id="st-proxy"
                className="st-field"
                type={visible ? "text" : "password"}
                autoComplete="new-password"
                aria-invalid={!valid}
                aria-describedby={valid ? undefined : "st-proxy-error"}
                spellCheck={false}
                placeholder="http://127.0.0.1:7890"
                value={value.url}
                disabled={locked || !value.enabled}
                onChange={(event) => change({ ...value, url: event.currentTarget.value })}
              />
              {value.enabled && (
                <IconButton
                  aria-label={visible ? m.hide : m.show}
                  disabled={locked}
                  onClick={() => setVisible(!visible)}
                >
                  {visible ? <EyeOff size={15} /> : <Eye size={15} />}
                </IconButton>
              )}
            </div>
            {!valid && (
              <span className="st-warning" id="st-proxy-error">
                {m.invalid}
              </span>
            )}
          </div>
          <label className="st-proxy-row">
            {m.bypass}
            <input
              className="st-field"
              value={value.noProxy ?? ""}
              spellCheck={false}
              autoComplete="off"
              disabled={locked || !value.enabled}
              placeholder="localhost, 127.0.0.1"
              onChange={(event) => change({ ...value, noProxy: event.currentTarget.value })}
            />
          </label>
          {editor.dirty && (
            <SaveControls
              editor={editor}
              saveLabel={m.saveProxy}
              disabled={!valid || locked}
              onSave={save}
            />
          )}
        </>
      )}
    </>
  );
}
