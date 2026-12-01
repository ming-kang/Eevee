import {
  ContentCopyIcon,
  DownloadIcon,
  RefreshIcon,
  UploadIcon,
} from "@earendil-works/elanor-icons-react";
import { Button, PageHeader, Section, TextArea } from "@earendil-works/elanor-react";
import {
  ConfigBundleSchema,
  type ProjectDreamerState,
  parseWithSchema,
  type ReadinessReport,
  type SystemDiagnosticsResponse,
} from "@eevee/protocol";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import { downloadTextFile } from "../../lib/transcript-export.ts";
import { refreshEngineSettingsAndModels } from "../../lib/useEngineSettings.ts";

function formatUptime(ms: number): string {
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function dreamerStateTone(state: ProjectDreamerState): "info" | "positive" | "negative" | "muted" {
  switch (state) {
    case "running":
      return "info";
    case "idle":
      return "positive";
    case "failing":
      return "negative";
    case "disabled":
    case "hibernated":
      return "muted";
  }
}

export function SystemTab() {
  const { t } = useI18n();
  const [bundleJson, setBundleJson] = useState("");
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [transferError, setTransferError] = useState<string | undefined>(undefined);

  const [diag, setDiag] = useState<SystemDiagnosticsResponse | undefined>(undefined);
  const [readiness, setReadiness] = useState<ReadinessReport | undefined>(undefined);
  const [loadingDiag, setLoadingDiag] = useState(false);
  const [diagError, setDiagError] = useState<string | undefined>(undefined);

  const loadConfigBundle = useCallback(
    async (notify: boolean) => {
      setExporting(true);
      setTransferError(undefined);
      try {
        const bundle = await api.exportConfig();
        setBundleJson(JSON.stringify(bundle, null, 2));
        if (notify) showToast(t("config.exportedNotice"));
      } catch (err) {
        setTransferError(err instanceof Error ? err.message : String(err));
      } finally {
        setExporting(false);
      }
    },
    [t],
  );

  const loadDiagnostics = useCallback(async () => {
    setLoadingDiag(true);
    setDiagError(undefined);
    try {
      const [nextDiag, nextReady] = await Promise.all([api.getDiagnostics(), api.ready()]);
      setDiag(nextDiag);
      setReadiness(nextReady);
    } catch (err) {
      setDiagError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDiag(false);
    }
  }, []);

  useEffect(() => {
    void loadConfigBundle(false);
    void loadDiagnostics();
  }, [loadConfigBundle, loadDiagnostics]);

  const handleCopyBundle = async () => {
    if (!bundleJson.trim()) return;
    try {
      await navigator.clipboard.writeText(bundleJson);
      showToast(t("transcript.copied"));
    } catch (err) {
      setTransferError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadBundle = () => {
    if (!bundleJson.trim()) return;
    downloadTextFile("eevee-config.json", bundleJson, "application/json");
    showToast(t("config.exportedNotice"));
  };

  const handleImport = async () => {
    setImporting(true);
    setTransferError(undefined);
    try {
      const parsed = parseWithSchema(ConfigBundleSchema, JSON.parse(bundleJson), "ConfigBundle");
      await api.importConfig(parsed);
      await refreshEngineSettingsAndModels(true);
      await loadDiagnostics();
      showToast(t("config.importedNotice"));
    } catch (err) {
      setTransferError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="ev-settings-stack ev-settings-narrow">
      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("config.transferTitle")}
            </PageHeader.Title>
            <PageHeader.Actions>
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<ContentCopyIcon width={14} height={14} />}
                disabled={bundleJson.trim().length === 0 || exporting}
                onClick={() => void handleCopyBundle()}
              >
                {t("config.copyJson")}
              </Button>
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<DownloadIcon width={14} height={14} />}
                disabled={bundleJson.trim().length === 0 || exporting}
                onClick={handleDownloadBundle}
              >
                {t("system.download")}
              </Button>
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<RefreshIcon width={14} height={14} />}
                pending={exporting}
                onClick={() => void loadConfigBundle(true)}
              >
                {t("config.export")}
              </Button>
              <Button
                hierarchy="primary"
                density="compact"
                iconStart={<UploadIcon width={14} height={14} />}
                disabled={bundleJson.trim().length === 0 || exporting}
                pending={importing}
                onClick={() => void handleImport()}
              >
                {t("config.import")}
              </Button>
            </PageHeader.Actions>
          </PageHeader.Row>
        </PageHeader.Root>

        {transferError && <div className="ev-error-banner">{transferError}</div>}

        <div className="ev-settings-card">
          <TextArea
            monospace
            rows={10}
            value={bundleJson}
            onValueChange={setBundleJson}
            placeholder="ConfigBundle JSON"
          />
        </div>
      </Section.Root>

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("system.readiness.title")}
            </PageHeader.Title>
            <PageHeader.Actions>
              <Button
                hierarchy="secondary"
                density="compact"
                iconStart={<RefreshIcon width={14} height={14} />}
                pending={loadingDiag}
                onClick={() => void loadDiagnostics()}
              >
                {t("common.refresh")}
              </Button>
            </PageHeader.Actions>
          </PageHeader.Row>
        </PageHeader.Root>

        {readiness && (
          <div className="ev-settings-card ev-form-stack">
            <div className="ev-inline-actions">
              <span className="eevee-badge" data-tone={readiness.ready ? "positive" : "warning"}>
                {readiness.ready ? t("system.readiness.ready") : t("system.readiness.notReady")}
              </span>
              {readiness.ready && (
                <span className="ev-inline-muted">{t("system.readiness.allChecksPassed")}</span>
              )}
            </div>
            {readiness.issues.length > 0 && (
              <div className="ev-diagnostic-list">
                {readiness.issues.map((issue) => (
                  <div key={`${issue.area}:${issue.code}`} className="ev-diagnostic-item">
                    <span className="eevee-badge" data-tone="warning">
                      {issue.area}
                    </span>
                    <span className="ev-chip-id">{issue.code}</span>
                    <span>{issue.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Section.Root>

      <Section.Root className="ev-settings-section">
        <PageHeader.Root className="ev-section-header">
          <PageHeader.Row>
            <PageHeader.Title level={2} className="ev-section-title">
              {t("system.diagnostics.title")}
            </PageHeader.Title>
          </PageHeader.Row>
        </PageHeader.Root>

        {diagError && <div className="ev-error-banner">{diagError}</div>}

        {diag && (
          <div className="ev-settings-card ev-form-stack">
            <div className="ev-system-kv-grid">
              <div>
                <div className="ev-field-label">{t("system.diagnostics.uptime")}</div>
                <div className="ev-mono">{formatUptime(diag.uptimeMs)}</div>
              </div>
              <div>
                <div className="ev-field-label">{t("system.diagnostics.dataDir")}</div>
                <div className="ev-mono ev-truncate">{diag.dataDir}</div>
              </div>
            </div>

            {diag.projects.length > 0 && (
              <div className="ev-prompt-template-list">
                {diag.projects.map((p) => {
                  const dreamer = p.dreamer;
                  const distinctLastError =
                    dreamer?.lastError && !dreamer.reason.includes(dreamer.lastError)
                      ? dreamer.lastError
                      : undefined;
                  return (
                    <div key={p.id} className="ev-prompt-template-row ev-system-project-row">
                      <div className="ev-system-project-head">
                        <span className="ev-truncate">{p.title}</span>
                        <span
                          className="eevee-badge"
                          data-tone={p.state === "active" ? "info" : undefined}
                        >
                          {p.state}
                        </span>
                        {p.activeTickets !== undefined && p.totalTickets !== undefined && (
                          <span className="ev-mono ev-prompt-template-preview">
                            {t("system.diagnostics.ticketsCount", {
                              active: p.activeTickets,
                              total: p.totalTickets,
                            })}
                          </span>
                        )}
                        {p.pendingInbox !== undefined && p.pendingInbox > 0 && (
                          <span className="eevee-badge" data-tone="warning">
                            {t("system.diagnostics.inboxCount", { count: p.pendingInbox })}
                          </span>
                        )}
                        {dreamer !== undefined ? (
                          <span className="eevee-badge" data-tone={dreamerStateTone(dreamer.state)}>
                            {t("system.diagnostics.dreamerState", {
                              state: t(`system.diagnostics.dreamer.${dreamer.state}`),
                            })}
                          </span>
                        ) : (
                          p.dreamerRunning && (
                            <span className="eevee-badge" data-tone="info">
                              Dreamer
                            </span>
                          )
                        )}
                      </div>
                      {dreamer !== undefined && (
                        <div
                          className="ev-system-dreamer-reason"
                          data-tone={dreamer.state === "failing" ? "negative" : undefined}
                        >
                          <span>{dreamer.reason}</span>
                          {distinctLastError && (
                            <span className="ev-system-dreamer-error">
                              {t("memory.dreamer.lastError", { error: distinctLastError })}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {diag.recentLogs.length > 0 && (
              <details>
                <summary className="ev-field-label" style={{ cursor: "pointer" }}>
                  {t("system.diagnostics.logs")} ({diag.recentLogs.length})
                </summary>
                <pre
                  className="ev-mono"
                  style={{
                    marginTop: 8,
                    maxHeight: 220,
                    overflow: "auto",
                    fontSize: "0.75rem",
                    whiteSpace: "pre-wrap",
                  }}
                >
                  {diag.recentLogs.join("\n")}
                </pre>
              </details>
            )}
          </div>
        )}
      </Section.Root>
    </div>
  );
}
