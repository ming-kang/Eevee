import { type McpServerConfigPayload, REDACTED_SECRET } from "@eevee/protocol";
import { TriangleAlert } from "lucide-react";
import { connectionTarget } from "./connection.ts";
import type { ServerEntry } from "./import.ts";
import { useLabels } from "./labels.ts";

export function ConnectionTarget({
  config,
  editing,
}: {
  config: McpServerConfigPayload;
  editing?: boolean;
}) {
  const t = useLabels();
  const local = "command" in config;
  const fields = local ? config.env : config.headers;
  const keys = Object.keys(fields ?? {});
  const oauth = !local && config.oauth;
  const reused =
    Object.values(fields ?? {}).includes(REDACTED_SECRET) ||
    (oauth && oauth.clientSecret === REDACTED_SECRET);
  return (
    <div className="ext-target">
      <code dir="ltr">{connectionTarget(config)}</code>
      {local && config.cwd && (
        <span>
          {t.cwd} · {config.cwd}
        </span>
      )}
      {!!keys.length && (
        <span>
          {local ? t.env : t.headers} · {keys.join(", ")}
        </span>
      )}
      {oauth && <span>OAuth</span>}
      {editing && reused && <span className="st-warning">{t.carried}</span>}
    </div>
  );
}

export function ConnectionReview({
  entries,
  editing,
  change,
}: {
  entries: ServerEntry[];
  editing: boolean;
  change: (name: string, enabled: boolean) => void;
}) {
  const t = useLabels();
  const enabled = entries.some(([, config]) => config.enabled !== false);
  return (
    <div className="ext-review">
      {entries.map(([name, config]) => (
        <div key={name}>
          <div className="ext-options">
            <span>
              <strong>{name}</strong> · {"command" in config ? "stdio" : "HTTP"}
            </span>
            <label className="ext-check">
              {t.enabled}
              <input
                type="checkbox"
                role="switch"
                aria-label={`${t.enabled} · ${name}`}
                checked={config.enabled !== false}
                aria-checked={config.enabled !== false}
                onChange={(e) => change(name, e.currentTarget.checked)}
              />
            </label>
          </div>
          <ConnectionTarget config={config} editing={editing} />
        </div>
      ))}
      {enabled ? (
        <div className="ext-trust st-warning">
          <TriangleAlert aria-hidden="true" size={16} />
          {t.trust}
        </div>
      ) : (
        <span className="st-note">{t.statusOff}</span>
      )}
    </div>
  );
}
