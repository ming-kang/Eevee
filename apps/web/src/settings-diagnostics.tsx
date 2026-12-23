import { Check, Copy, RefreshCw } from "lucide-react";
import { type ReactNode, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useCopyText } from "./copy-text.ts";
import { useI18n } from "./i18n.tsx";
import { type Diagnostics, diagnosticsReport } from "./settings-general-core.ts";
import { ErrorLine, Loading } from "./ui.tsx";
import { UpdateCheck } from "./update-check.tsx";

const loadDiagnostics = async (signal: AbortSignal): Promise<Diagnostics> => {
  const [system, health, mcp] = await Promise.all([
    api.getDiagnostics(signal),
    api.health(signal),
    api.mcp(undefined).getState(signal),
  ]);
  return { system, health, mcp };
};

export function DiagnosticsPanel() {
  const { t, locale } = useI18n();
  const [revision, setRevision] = useState(0);
  const { data, error } = useQuery(loadDiagnostics, revision);
  const { copied, copy } = useCopyText();
  const number = new Intl.NumberFormat(locale);
  const activeProjects = data?.system.projects.filter(({ state }) => state === "active") ?? [];
  const mcpServers = data ? Object.keys(data.mcp.servers).length : 0;
  const rows: ReadonlyArray<readonly [string, ReactNode]> | undefined = data && [
    [t("Version"), <UpdateCheck key="version" version={data.health.engineVersion} />],
    [t("Data directory"), data.system.dataDir],
    [
      t("Uptime"),
      t("{count} min", { count: number.format(Math.floor(data.system.uptimeMs / 60000)) }),
    ],
    [t("Active projects"), number.format(activeProjects.length)],
    ...(mcpServers
      ? [
          [
            t("MCP"),
            t("{count} of {total} connected", {
              count: number.format(
                data.mcp.status.filter(({ status }) => status === "connected").length,
              ),
              total: number.format(mcpServers),
            }),
          ] as const,
        ]
      : []),
  ];
  return (
    <div className="grid gap-3">
      <ErrorLine message={error} />
      {!data && !error && <Loading />}
      {rows && (
        <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] items-baseline gap-x-6 gap-y-2 text-sm">
          {rows.map(([label, value]) => (
            <div className="contents" key={label}>
              <dt className="text-muted">{label}</dt>
              <dd className="min-w-0 wrap-anywhere tabular-nums">{value}</dd>
            </div>
          ))}
          {activeProjects.map(({ id, title, configStatus }) =>
            configStatus && configStatus.desiredGeneration !== configStatus.appliedGeneration ? (
              <div key={id} className="contents">
                <dt className="text-muted">{title}</dt>
                <dd>{configStatus.failed ? t("Saved, not applied") : t("Applying settings…")}</dd>
              </div>
            ) : null,
          )}
        </dl>
      )}
      {!!data?.system.recentLogs.length && (
        <section className="grid gap-2">
          <h4 className="text-sm text-muted">{t("Recent log")}</h4>
          <pre className="mcp-log scroll">{data.system.recentLogs.join("\n")}</pre>
        </section>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="button"
          disabled={!data}
          onClick={() => data && void copy(diagnosticsReport(data, navigator.userAgent))}
        >
          {copied ? <Check /> : <Copy />} {t(copied ? "Copied" : "Copy diagnostics")}
        </button>
        <button type="button" className="button" onClick={() => setRevision(revision + 1)}>
          <RefreshCw /> {t("Refresh")}
        </button>
      </div>
      <p className="text-xs text-muted">{t("The copy includes directory paths and log lines.")}</p>
    </div>
  );
}
