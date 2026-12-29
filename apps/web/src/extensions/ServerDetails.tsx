import {
  DEFAULT_MCP_EXPOSURE,
  deepEqualJson,
  MCP_EXPOSURES,
  type McpExposure,
  type McpServerConfigPayload,
  type McpServerSnapshot,
} from "@eevee/protocol";
import { LogOut, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { useQuery } from "../lib/use-query.ts";
import { LoginDialog } from "../login/LoginDialog.tsx";
import { Confirm, settingsChanged, useTask } from "../surfaces/settings/forms.tsx";
import { Button, ErrorBanner, Spinner } from "../ui/index.ts";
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
  server,
  save,
  busy,
}: {
  config: McpServerConfigPayload;
  server?: McpServerSnapshot;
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
      {!!server?.tools?.length && (
        <details className="ext-fold">
          <summary>{t.tools}</summary>
          {server.tools.map((tool) => (
            <div className="ext-tool" key={tool.name}>
              <div>
                <code>{tool.name}</code>
                {tool.description && <span className="ext-description">{tool.description}</span>}
              </div>
              <Exposure
                label={tool.name}
                value={tool.exposure}
                change={(value) => save(withToolExposure(config, tool.name, value))}
              />
            </div>
          ))}
        </details>
      )}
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

type Decision = { kind: "remove" | "signOut"; config?: McpServerConfigPayload };

export function ServerDetails({
  name,
  config,
  server,
  busy,
  edit,
  removed,
  draft,
}: {
  name: string;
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
  return (
    <div className="ext-server-body">
      {server?.error && <ErrorBanner error={server.error} />}
      {!server && !config && <p className="st-note">{t.missing}</p>}
      {(config?.description || server?.description) && (
        <span className="ext-description">{config?.description || server?.description}</span>
      )}
      {!confirm && action.error != null && <ErrorBanner error={action.error} />}
      <div className="ext-options">
        <div className="st-inline">
          {enabled && server?.status === "auth_required" && server.transport === "http" && (
            <Button variant="solid" disabled={locked} onClick={() => setLoggingIn(true)}>
              {t.signIn}
            </Button>
          )}
          {enabled && (
            <Button
              variant="outline"
              disabled={locked}
              onClick={() =>
                void action.run(async () => {
                  await commit(() => mcp.reconnect({ server: name }));
                  setLogVersion((version) => version + 1);
                })
              }
            >
              <RefreshCw size={14} />
              {t.reconnect}
            </Button>
          )}
          {(config || draft) && (
            <Button variant="outline" disabled={locked} onClick={edit}>
              {t.edit}
            </Button>
          )}
          {server?.signedIn && (
            <Button
              disabled={locked}
              onClick={() => {
                action.clear();
                setConfirm({ kind: "signOut", config });
              }}
            >
              {t.signOut}
            </Button>
          )}
        </div>
        {config && (
          <label className="ext-check">
            {t.enabled}
            <input
              type="checkbox"
              role="switch"
              className="st-switch"
              aria-checked={!!enabled}
              checked={!!enabled}
              disabled={locked}
              onChange={(e) => save(withEnabled(config, e.currentTarget.checked))}
            />
          </label>
        )}
      </div>
      {config && <Permissions config={config} server={server} busy={locked} save={save} />}
      {(server || config) && <Logs key={logVersion} name={name} />}
      {config && (
        <Button
          size="sm"
          danger
          variant="outline"
          disabled={locked || draft}
          title={draft ? t.unsaved : undefined}
          onClick={() => {
            action.clear();
            setConfirm({ kind: "remove", config });
          }}
        >
          <Trash2 size={14} />
          {t.remove}
        </Button>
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
          danger
          icon={confirm.kind === "remove" ? <Trash2 size={15} /> : <LogOut size={15} />}
          busy={action.busy}
          disabled={busy}
          error={action.error}
          onClose={close}
          onConfirm={() =>
            void action.run(async () => {
              await commit(
                () =>
                  confirm.kind === "remove" ? mcp.deleteServer(name) : mcp.logoutProvider(name),
                confirm.config,
              );
              setConfirm(undefined);
              if (confirm.kind === "remove") removed();
            })
          }
        >
          {confirm.kind === "remove" ? t.removeNote : t.logoutNote}
        </Confirm>
      )}
    </div>
  );
}
