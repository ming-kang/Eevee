import {
  DEFAULT_MCP_EXPOSURE,
  deepEqualJson,
  MCP_EXPOSURES,
  type McpExposure,
  type McpServerConfigPayload,
  type McpServerSnapshot,
} from "@eevee/protocol";
import { ChevronRight, LogOut, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { useQuery } from "../lib/use-query.ts";
import { LoginDialog } from "../login/LoginDialog.tsx";
import { Confirm, settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { Button, ErrorBanner, Spinner } from "../ui/index.ts";
import { ConnectionTarget } from "./ConnectionReview.tsx";
import { useLabels } from "./labels.ts";
import { mcp, mcpState } from "./mcp-state.ts";
import { serverConfig, withEnabled, withExposure, withRole, withToolExposure } from "./policies.ts";

function Exposure({
  label,
  value,
  change,
}: {
  label: string;
  value: McpExposure;
  change: (value: McpExposure) => void;
}) {
  const t = useLabels();
  return (
    <select
      className="st-field ext-exposure"
      aria-label={label}
      value={value}
      onChange={(e) => {
        const next = MCP_EXPOSURES.find((item) => item === e.currentTarget.value);
        if (next) change(next);
      }}
    >
      {MCP_EXPOSURES.map((option) => (
        <option key={option} value={option}>
          {t[option]}
        </option>
      ))}
    </select>
  );
}

function Permissions({
  config,
  save,
  busy,
}: {
  config: McpServerConfigPayload;
  save: (next: McpServerConfigPayload) => void;
  busy: boolean;
}) {
  const t = useLabels();
  return (
    <fieldset className="ext-permissions" disabled={busy}>
      <div className="ext-options">
        <span>{t.roles}</span>
        <div className="st-inline">
          {(["router", "worker"] as const).map((role) => (
            <label className="ext-check" key={role}>
              <input
                type="checkbox"
                checked={config.roles?.[role] !== false}
                onChange={(e) => save(withRole(config, role, e.currentTarget.checked))}
              />
              {role === "router" ? "Router" : "Worker"}
            </label>
          ))}
        </div>
      </div>
      <div className="ext-options">
        <span>{t.defaultTools}</span>
        <Exposure
          label={t.defaultTools}
          value={config.exposure ?? DEFAULT_MCP_EXPOSURE}
          change={(value) => save(withExposure(config, value))}
        />
      </div>
    </fieldset>
  );
}

function Logs({ name }: { name: string }) {
  const t = useLabels();
  const [open, setOpen] = useState(false);
  const { data, loading, error, refresh } = useQuery(`global-logs:${name}`, open, (signal) =>
    mcp.getLogs(name, signal),
  );
  return (
    <details className="ext-fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t.logs}</summary>
      {error != null && <ErrorBanner error={error} onRetry={refresh} />}
      {loading && !data && <Spinner />}
      {data && (
        <>
          {data.lines.length ? (
            <pre>{data.lines.join("\n")}</pre>
          ) : (
            <p className="st-note">{t.noLogs}</p>
          )}
          <Button size="sm" disabled={loading} onClick={refresh}>
            <RefreshCw size={13} />
            {t.refresh}
          </Button>
        </>
      )}
    </details>
  );
}

type Decision =
  | { kind: "remove" | "signOut" | "reconnect"; config?: McpServerConfigPayload }
  | { kind: "enabled"; config: McpServerConfigPayload };

export function ServerDetails({
  name,
  expanded,
  toggle,
  config,
  server,
  busy,
  edit,
  removed,
  draft,
}: {
  name: string;
  expanded: boolean;
  toggle: () => void;
  config?: McpServerConfigPayload;
  server?: McpServerSnapshot;
  busy: boolean;
  edit: () => void;
  removed: () => void;
  draft: boolean;
}) {
  const t = useLabels();
  const action = useTask();
  const [confirm, setConfirm] = useState<Decision>();
  const [loggingIn, setLoggingIn] = useState(false);
  const [logVersion, setLogVersion] = useState(0);
  const enabled = config ? config.enabled !== false : server?.enabled;
  const state = server?.status ?? (config?.enabled === false ? "disabled" : "idle");
  const transport = server?.transport ?? (config && ("url" in config ? "http" : "stdio"));
  const locked = busy || action.busy;
  function commit(write: () => Promise<unknown>, before = config) {
    return mcpState
      .change((latest) => {
        if (!deepEqualJson(serverConfig(latest, name), before)) throw new Error(t.changed);
        return write();
      }, t.changed)
      .then(settingsChanged);
  }
  const save = (next: McpServerConfigPayload) =>
    void action.run(() => commit(() => mcp.upsertServer(name, { config: next })));
  const close = () => {
    action.clear();
    setConfirm(undefined);
  };
  const ask = (decision: Decision) => {
    action.clear();
    setConfirm(decision);
  };
  function decide(decision: Decision) {
    switch (decision.kind) {
      case "enabled":
        return mcp.upsertServer(name, { config: withEnabled(decision.config, true) });
      case "reconnect":
        return mcp.reconnect({ server: name });
      case "remove":
        return mcp.deleteServer(name);
      case "signOut":
        return mcp.logoutProvider(name);
    }
  }
  return (
    <section className="ext-server">
      <div className="ext-row">
        <button
          type="button"
          className="ext-summary"
          aria-expanded={expanded}
          title={name}
          onClick={toggle}
        >
          <ChevronRight size={15} aria-hidden="true" />
          <span className="st-label">{name}</span>
          {transport && (
            <span className="ext-transport">{transport === "http" ? "HTTP" : "stdio"}</span>
          )}
          <span className="ext-count" data-state={state}>
            {draft && <span className="st-warning">{t.unsaved} · </span>}
            {server && state === "connected"
              ? t.tools(server.toolCount)
              : server || config
                ? t.status[state]
                : t.missing}
          </span>
        </button>
        {config && (
          <label className="ext-check ext-toggle">
            <input
              type="checkbox"
              role="switch"
              aria-label={name}
              aria-checked={!!enabled}
              checked={!!enabled}
              disabled={locked}
              onChange={(e) =>
                e.currentTarget.checked
                  ? ask({ kind: "enabled", config })
                  : save(withEnabled(config, false))
              }
            />
          </label>
        )}
      </div>
      {!confirm && action.error != null && <ErrorBanner error={action.error} />}
      {expanded && (
        <div className="ext-server-body">
          {server?.error && <ErrorBanner error={server.error} />}
          {!server && !config && <p className="st-note">{t.missing}</p>}
          <div className="st-inline">
            {enabled && state === "auth_required" && transport === "http" && (
              <Button variant="solid" disabled={locked} onClick={() => setLoggingIn(true)}>
                {t.signIn}
              </Button>
            )}
            {enabled && state !== "connected" && state !== "connecting" && (
              <Button
                variant="outline"
                disabled={locked}
                onClick={() => ask({ kind: "reconnect", config })}
              >
                <RefreshCw size={14} />
                {t.reconnect}
              </Button>
            )}
          </div>
          {config && (
            <fieldset className="ext-permissions" disabled={locked}>
              {server?.tools?.map((tool) => (
                <div className="ext-tool" key={tool.name}>
                  <div>
                    {tool.description ? (
                      <details>
                        <summary>
                          <code>{tool.name}</code>
                        </summary>
                        <span className="ext-tool-info">{tool.description}</span>
                      </details>
                    ) : (
                      <code>{tool.name}</code>
                    )}
                  </div>
                  <Exposure
                    label={tool.name}
                    value={tool.exposure}
                    change={(value) => save(withToolExposure(config, tool.name, value))}
                  />
                </div>
              ))}
            </fieldset>
          )}
          <div className="ext-options">
            <details className="ext-fold ext-details">
              <summary>{t.details}</summary>
              {config && <ConnectionTarget config={config} />}
              {(config?.description || server?.description) && (
                <p className="ext-tool-info">{config?.description || server?.description}</p>
              )}
              <div className="st-inline">
                {(config || draft) && (
                  <Button variant="outline" disabled={locked} onClick={edit}>
                    {t.edit}
                  </Button>
                )}
                {enabled && state === "connected" && (
                  <Button
                    variant="outline"
                    disabled={locked}
                    onClick={() => ask({ kind: "reconnect", config })}
                  >
                    <RefreshCw size={14} />
                    {t.reconnect}
                  </Button>
                )}
                {server?.signedIn && (
                  <Button disabled={locked} onClick={() => ask({ kind: "signOut", config })}>
                    {t.signOut}
                  </Button>
                )}
              </div>
              {config && <Permissions config={config} busy={locked} save={save} />}
              {(server || config) && <Logs key={logVersion} name={name} />}
            </details>
            {config && (
              <Button
                danger
                disabled={locked || draft}
                title={draft ? t.unsaved : undefined}
                onClick={() => ask({ kind: "remove", config })}
              >
                {t.remove}
              </Button>
            )}
          </div>
        </div>
      )}
      {loggingIn && (
        <LoginDialog
          api={mcp}
          id={name}
          title={`${t.signIn} · ${name}`}
          onClose={() => setLoggingIn(false)}
          onSuccess={() => {
            settingsChanged();
            mcpState.refresh();
          }}
        />
      )}
      {confirm && (
        <Confirm
          title={`${t[confirm.kind]} · ${name}`}
          confirm={t[confirm.kind]}
          danger={confirm.kind === "remove" || confirm.kind === "signOut"}
          icon={
            confirm.kind === "remove" ? (
              <Trash2 size={15} />
            ) : confirm.kind === "signOut" ? (
              <LogOut size={15} />
            ) : undefined
          }
          busy={action.busy}
          disabled={busy}
          error={action.error}
          onClose={close}
          onConfirm={() =>
            void action.run(async () => {
              await commit(() => decide(confirm), confirm.config);
              if (confirm.kind === "reconnect") setLogVersion((v) => v + 1);
              setConfirm(undefined);
              if (confirm.kind === "remove") removed();
            })
          }
        >
          {confirm.kind === "remove" ? (
            t.removeNote
          ) : confirm.kind === "signOut" ? (
            t.logoutNote
          ) : (
            <>
              {confirm.config && <ConnectionTarget config={confirm.config} />}
              <span className="st-warning">{t.trust}</span>
            </>
          )}
        </Confirm>
      )}
    </section>
  );
}
