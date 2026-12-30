import type { UpdateCheckResponse } from "@eevee/protocol";
import { Copy, RefreshCw } from "lucide-react";
import { useState } from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { Button, ErrorBanner, IconButton, pushToast, Spinner } from "../../ui/index.ts";
import { Backup } from "./Backup.tsx";
import { useTask } from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { diagnosticsSummary } from "./maintenance.ts";
import { useMaintenanceLabels } from "./maintenance-labels.ts";

const commands = {
  restart: "ev restart",
  update: "ev update",
  confirm: "ev update --allow-breaking",
};

function UpdateCheck({ version }: { version: string }) {
  const m = useMaintenanceLabels();
  const [found, setFound] = useState<UpdateCheckResponse>();
  const task = useTask();
  return (
    <>
      <div className="st-row">
        <span>{m.version}</span>
        <div className="st-inline">
          <span>{version}</span>
          {!version.startsWith("dev") && !found && (
            <Button
              variant="outline"
              size="sm"
              loading={task.busy}
              onClick={() => void task.run(async () => setFound(await client.checkForUpdate()))}
            >
              {m.check}
            </Button>
          )}
          {found?.action === "none" && <span className="st-note">{m.latest}</span>}
        </div>
      </div>
      {found && found.action !== "none" && (
        <div>
          <p>
            {m[found.action]} · {found.latestVersion} ·{" "}
            <a
              href={`https://github.com/ming-kang/Eevee/releases/tag/v${encodeURIComponent(found.latestVersion)}`}
              target="_blank"
              rel="noreferrer"
            >
              {m.release}
            </a>
          </p>
          <div className="st-inline">
            <code>{commands[found.action]}</code>
            <IconButton
              aria-label={m.copyCommand}
              onClick={() =>
                void task.run(async () => {
                  if (found.action === "none") return;
                  await navigator.clipboard.writeText(commands[found.action]);
                  pushToast({ title: m.copied });
                })
              }
            >
              <Copy size={14} />
            </IconButton>
          </div>
        </div>
      )}
      {task.error != null && <ErrorBanner error={task.error} />}
    </>
  );
}

function Diagnostics({ version }: { version: string }) {
  const m = useMaintenanceLabels();
  const t = useLabels();
  const copy = useTask();
  const { data, error, refresh, loading } = useQuery("diagnostics", true, async (signal) => {
    const [system, mcp] = await Promise.all([
      client.getDiagnostics(signal),
      client.mcp(undefined).getState(signal),
    ]);
    return {
      system,
      servers: Object.keys(mcp.servers).length,
      connected: mcp.status.filter((item) => item.status === "connected").length,
    };
  });
  if (error != null) return <ErrorBanner error={error} onRetry={refresh} />;
  if (!data) return <Spinner />;
  const { system, connected, servers } = data;
  const projects = system.projects.filter((project) => project.state === "active");
  return (
    <>
      <dl className="st-summary">
        <dt>{m.uptime}</dt>
        <dd>
          {Math.floor(system.uptimeMs / 60000)} {m.minutes}
        </dd>
        <dt>{m.projects}</dt>
        <dd>{projects.length}</dd>
        <dt>{m.connected}</dt>
        <dd>
          {connected} / {servers}
        </dd>
      </dl>
      {projects.map(
        ({ id, title, configStatus: status }) =>
          status &&
          status.appliedGeneration !== status.desiredGeneration && (
            <p key={id} className="st-warning">
              {title} · {status.failed ? m.failed : m.applying}
            </p>
          ),
      )}
      {!!system.recentLogs.length && (
        <details className="st-fold">
          <summary>{m.logs}</summary>
          <pre>{system.recentLogs.join("\n")}</pre>
        </details>
      )}
      <details className="st-fold">
        <summary>{m.data}</summary>
        <p className="st-fold-body">{system.dataDir}</p>
      </details>
      <div className="st-inline">
        <Button
          variant="outline"
          loading={copy.busy}
          onClick={() =>
            void copy.run(async () => {
              await navigator.clipboard.writeText(
                diagnosticsSummary(version, system, connected, servers),
              );
              pushToast({ title: m.copied });
            })
          }
        >
          <Copy size={15} />
          {m.copy}
        </Button>
        <Button loading={loading} onClick={refresh}>
          <RefreshCw size={15} />
          {t.refresh}
        </Button>
      </div>
      <p className="st-note">{m.copyNote}</p>
      {copy.error != null && <ErrorBanner error={copy.error} />}
    </>
  );
}

export function Maintenance({ active }: { active: boolean }) {
  const m = useMaintenanceLabels();
  const [open, setOpen] = useState(false);
  const { data, error, refresh } = useQuery("maintenance:health", active, (signal) =>
    client.health(signal),
  );
  return (
    <>
      <section className="st-group">
        <h2 className="st-heading">{m.system}</h2>
        {error != null ? (
          <ErrorBanner error={error} onRetry={refresh} />
        ) : data ? (
          <UpdateCheck version={data.engineVersion} />
        ) : (
          <Spinner />
        )}
        <details className="st-fold" onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>{m.diagnostics}</summary>
          {open && active && data && (
            <div className="st-fold-body">
              <Diagnostics version={data.engineVersion} />
            </div>
          )}
        </details>
      </section>
      <section className="st-group">
        <Backup />
      </section>
    </>
  );
}
