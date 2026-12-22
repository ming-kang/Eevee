import {
  DEFAULT_MCP_EXPOSURE,
  MCP_EXPOSURES,
  type McpExposure,
  type McpServerEntryInput,
  type McpServerSnapshot,
} from "@eevee/protocol";
import { ChevronRight, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useAction, useQuery } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import { OAuthPanel } from "../providers/auth.tsx";
import { Select } from "../select.tsx";
import { ConfirmDialog, ErrorLine } from "../ui.tsx";
import { globalMcp, MCP_EXPOSURE_LABELS, MCP_STATUS_LABELS, needsAttention } from "./client.ts";
import { McpConnection } from "./connection.tsx";
import {
  roleEnabled,
  withEnabled,
  withRole,
  withServerExposure,
  withToolExposure,
} from "./form.ts";

export function McpStatusDot({ status }: { status: McpServerSnapshot["status"] | undefined }) {
  const { t } = useI18n();
  return (
    <span
      className="status-dot"
      data-status={status}
      role="img"
      aria-label={status && t(MCP_STATUS_LABELS[status])}
    />
  );
}

export function McpServerPane({
  name,
  config,
  server,
  refresh,
  removed,
}: {
  name: string;
  config: McpServerEntryInput | undefined;
  server: McpServerSnapshot | undefined;
  refresh: () => void;
  removed: () => void;
}) {
  const { t } = useI18n();
  const action = useAction();
  const [confirming, setConfirming] = useState(false);
  const [logRevision, setLogRevision] = useState(0);
  const save = (next: McpServerEntryInput) =>
    void action.run(async () => {
      await globalMcp.upsertServer(name, { config: next });
      refresh();
    });
  const enabled = config?.enabled !== false;
  return (
    <>
      <header className="settings-split-head">
        <h4 className="settings-split-title">{name}</h4>
        <div className="settings-actions">
          {enabled && (
            <button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await globalMcp.reconnect({ server: name });
                  refresh();
                  setLogRevision((value) => value + 1);
                })
              }
            >
              <RefreshCw /> {t("Reconnect")}
            </button>
          )}
          {config && (
            <button
              type="button"
              className="button danger"
              disabled={action.busy}
              onClick={() => setConfirming(true)}
            >
              <Trash2 /> {t("Remove")}
            </button>
          )}
          {config && (
            <input
              type="checkbox"
              role="switch"
              className="switch"
              aria-label={t("Enabled")}
              aria-checked={enabled}
              checked={enabled}
              disabled={action.busy}
              onChange={(event) => save(withEnabled(config, event.target.checked))}
            />
          )}
        </div>
      </header>
      {server && (
        <p className="mcp-status">
          <McpStatusDot status={server.status} />
          {t(MCP_STATUS_LABELS[server.status])}
          {server.signedIn && (
            <button
              type="button"
              className="button"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await globalMcp.logoutProvider(name);
                  refresh();
                })
              }
            >
              {t("Sign out")}
            </button>
          )}
        </p>
      )}
      {server?.error && server.status !== "auth_required" && (
        <ErrorLine message={{ text: "Couldn’t connect to this server.", detail: server.error }} />
      )}
      <ErrorLine message={action.error} />
      {server?.status === "auth_required" && server.transport === "http" && (
        <OAuthPanel
          providerId={name}
          label={t("Sign in")}
          client={globalMcp}
          promptLabel={t(
            "Paste the redirect URL if your browser can’t open the page after signing in.",
          )}
          refresh={refresh}
        />
      )}
      {config && !!server?.tools?.length && (
        <McpTools config={config} tools={server.tools} busy={action.busy} save={save} />
      )}
      {config && (
        <section className="settings-section mcp-roles">
          <h4>{t("Available to")}</h4>
          <span className="settings-row-actions">
            {(["router", "worker"] as const).map((role) => (
              <label key={role} className="settings-switch">
                {t(role === "router" ? "Router" : "Worker")}
                <input
                  type="checkbox"
                  role="switch"
                  className="switch"
                  aria-checked={roleEnabled(config, role)}
                  checked={roleEnabled(config, role)}
                  disabled={action.busy}
                  onChange={(event) => save(withRole(config, role, event.target.checked))}
                />
              </label>
            ))}
          </span>
        </section>
      )}
      {config && (
        <section className="settings-section">
          <h4>{t("Connection")}</h4>
          <McpConnection name={name} config={config} saved={refresh} />
        </section>
      )}
      <McpLogs
        name={name}
        revision={logRevision}
        troubled={!!server && server.status !== "auth_required" && needsAttention(server.status)}
      />
      {confirming && (
        <ConfirmDialog
          title={t("Remove server")}
          message={t("Remove {name}?", { name })}
          confirm={t("Remove")}
          onClose={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void action.run(async () => {
              await globalMcp.deleteServer(name);
              removed();
            });
          }}
        />
      )}
    </>
  );
}

function McpTools({
  config,
  tools,
  busy,
  save,
}: {
  config: McpServerEntryInput;
  tools: NonNullable<McpServerSnapshot["tools"]>;
  busy: boolean;
  save: (config: McpServerEntryInput) => void;
}) {
  const { t } = useI18n();
  const options = MCP_EXPOSURES.map((value) => ({ value, label: t(MCP_EXPOSURE_LABELS[value]) }));
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <h4>
          {t("Tools")} <span className="settings-section-count">{tools.length}</span>
        </h4>
        <span className="mcp-default">
          {t("Default")}
          <Select<McpExposure>
            className="mcp-exposure"
            ariaLabel={t("Default")}
            value={config.exposure ?? DEFAULT_MCP_EXPOSURE}
            options={options}
            disabled={busy}
            minWidth={140}
            onChange={(value) => save(withServerExposure(config, value))}
          />
        </span>
      </div>
      <ul className="mcp-tools">
        {tools.map((tool) => (
          <li key={tool.name} className="mcp-tool" data-exposure={tool.exposure}>
            <span className="mcp-tool-name">{tool.name}</span>
            {tool.description && (
              <span className="mcp-tool-description" title={tool.description}>
                {tool.description}
              </span>
            )}
            <span className="mcp-tool-exposure">
              <Select<McpExposure>
                className="mcp-exposure"
                ariaLabel={tool.name}
                value={tool.exposure}
                options={options}
                disabled={busy}
                minWidth={140}
                onChange={(value) => save(withToolExposure(config, tool.name, value))}
              />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function McpLogs({
  name,
  revision,
  troubled,
}: {
  name: string;
  revision: number;
  troubled: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(troubled);
  useEffect(() => {
    if (troubled) setOpen(true);
  }, [troubled]);
  return (
    <details
      className="settings-section mcp-logs"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <ChevronRight aria-hidden="true" />
        <h4>{t("Logs")}</h4>
      </summary>
      {open && <McpLogLines name={name} revision={revision} />}
    </details>
  );
}

function McpLogLines({ name, revision }: { name: string; revision: number }) {
  const { t } = useI18n();
  const [refreshed, setRefreshed] = useState(0);
  const load = useCallback((signal: AbortSignal) => globalMcp.getLogs(name, signal), [name]);
  const { data, error } = useQuery(load, revision + refreshed);
  return (
    <>
      <ErrorLine message={error} />
      {data &&
        (data.lines.length ? (
          <pre className="mcp-log scroll">{data.lines.join("\n")}</pre>
        ) : (
          <p className="text-xs text-muted">{t("No logs yet.")}</p>
        ))}
      <button
        type="button"
        className="button justify-self-start"
        onClick={() => setRefreshed((value) => value + 1)}
      >
        <RefreshCw /> {t("Refresh logs")}
      </button>
    </>
  );
}
