import { deepEqualJson, isValidProxyUrl, type NetworkProxy } from "@eevee/protocol";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { client } from "../../lib/client.ts";
import { IconButton } from "../../ui/index.ts";
import {
  createEditor,
  SaveControls,
  settingsChanged,
  useEditor,
  type useSettings,
} from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { proxyValue } from "./maintenance.ts";
import { useMaintenanceLabels } from "./maintenance-labels.ts";

const proxyEditor = createEditor<NetworkProxy>();

export function Network({ settings }: { settings: ReturnType<typeof useSettings> }) {
  const t = useLabels();
  const m = useMaintenanceLabels();
  const [visible, setVisible] = useState(false);
  const editor = useEditor(
    proxyEditor,
    "proxy",
    settings.data?.proxy ?? { url: "" },
    settings.refresh,
  );
  const { value, change, busy } = editor;
  const next = proxyValue(value);
  const valid = !next || isValidProxyUrl(next.url);
  const save = () =>
    void editor.save(async () => {
      const current = (await client.getSettings()).proxy ?? null;
      if (!deepEqualJson(current, next)) {
        if (!deepEqualJson(current, proxyValue(editor.base))) throw new Error(t.conflict);
        await client.patchSettings({ proxy: next });
      }
      setVisible(false);
      settingsChanged();
    });
  return (
    <>
      <h2 id="st-network" tabIndex={-1} className="st-heading">
        {m.proxy}
      </h2>
      <p className="st-note">{m.proxyNote}</p>
      {(settings.data || editor.dirty) && (
        <>
          <div className="st-field-label">
            <label htmlFor="st-proxy">{m.url}</label>
            <div className="st-secret">
              <input
                id="st-proxy"
                className="st-field"
                type={visible ? "text" : "password"}
                autoComplete="new-password"
                aria-invalid={!valid}
                spellCheck={false}
                placeholder="http://127.0.0.1:7890"
                value={value.url}
                disabled={busy}
                onChange={(event) => change({ ...value, url: event.currentTarget.value })}
              />
              <IconButton
                aria-label={visible ? m.hide : m.show}
                onClick={() => setVisible(!visible)}
              >
                {visible ? <EyeOff size={15} /> : <Eye size={15} />}
              </IconButton>
            </div>
            {!valid && <span className="st-warning">{m.invalid}</span>}
          </div>
          {!!next && (
            <label className="st-field-label">
              {m.bypass}
              <input
                className="st-field"
                value={value.noProxy ?? ""}
                spellCheck={false}
                autoComplete="off"
                disabled={busy}
                placeholder="localhost, 127.0.0.1"
                onChange={(event) => change({ ...value, noProxy: event.currentTarget.value })}
              />
            </label>
          )}
          <SaveControls
            editor={editor}
            disabled={!valid || !settings.data || settings.loading}
            onSave={save}
          />
        </>
      )}
    </>
  );
}
