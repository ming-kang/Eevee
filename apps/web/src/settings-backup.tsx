import { type ConfigBundle, parseConfigBackup } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { api, invalidateModelCatalog, useAction } from "./api.ts";
import { ProblemError } from "./error-messages.ts";
import { refreshGenuiEnabled } from "./genui/enabled.ts";
import { useI18n } from "./i18n.tsx";
import { refreshReadiness } from "./readiness.tsx";
import {
  configImportSummary,
  excludedProviderAccounts,
  removedMcpOverrides,
} from "./settings-general-core.ts";
import { showToast } from "./toast.ts";
import { ErrorLine } from "./ui.tsx";

async function previewImport(bundle: ConfigBundle) {
  const [current, { providers }] = await Promise.all([api.exportConfig(), api.listProviders()]);
  const summary = configImportSummary(
    bundle,
    current,
    providers.filter((item) => item.configured).map((item) => item.id),
  );
  if (summary.removedServers.length) {
    const { projects } = await api.listProjects();
    const names: string[] = [];
    for (const project of projects) {
      const { projectServers } = await api.mcp(project.id).getState();
      for (const name of removedMcpOverrides(projectServers, bundle.mcpServers)) {
        names.push(`${project.title} (${project.id}) → ${name}`);
      }
    }
    if (names.length) summary.parts.push({ label: "Project overrides removed", names });
  }
  return summary;
}

async function downloadConfig(includeInline: boolean) {
  const [data, { providers }] = await Promise.all([
    api.exportConfig({ includeSecrets: includeInline }),
    api.listProviders(),
  ]);
  const file = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.download = "eevee-config.json";
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return excludedProviderAccounts(providers);
}

export function ConfigBackup() {
  const { t } = useI18n();
  const [includeInline, setIncludeInline] = useState(false);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [pending, setPending] = useState<{
    fileName: string;
    bundle: ConfigBundle;
    summary: Awaited<ReturnType<typeof previewImport>>;
  }>();
  const fileInput = useRef<HTMLInputElement>(null);
  const action = useAction();
  return (
    <>
      <div className="settings-inline-row">
        <span>{t("Backup")}</span>
        <span className="settings-row-actions">
          <label className="settings-switch">
            {t("Export inline secrets in plain text")}
            <input
              type="checkbox"
              role="switch"
              aria-checked={includeInline}
              className="switch"
              disabled={action.busy}
              checked={includeInline}
              onChange={(event) => setIncludeInline(event.target.checked)}
            />
          </label>
          <button
            className="button"
            type="button"
            disabled={action.busy}
            onClick={() =>
              void action.run(async () => {
                setExcluded(await downloadConfig(includeInline));
                setIncludeInline(false);
              })
            }
          >
            <Download /> {t("Export")}
          </button>
          <button
            className="button"
            type="button"
            disabled={action.busy || Boolean(pending)}
            onClick={() => fileInput.current?.click()}
          >
            <Upload /> {t("Import")}
          </button>
        </span>
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          className="hidden"
          aria-label={t("Import config")}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file) return;
            void action.run(async () => {
              setExcluded([]);
              let bundle: ConfigBundle;
              try {
                const data: unknown = JSON.parse(await file.text());
                bundle = parseConfigBackup(data);
              } catch (cause) {
                throw new ProblemError({
                  text: "This file isn’t an Eevee config backup, or it has errors.",
                  detail: cause instanceof Error ? cause.message : String(cause),
                });
              }
              setPending({ fileName: file.name, bundle, summary: await previewImport(bundle) });
            });
          }}
        />
      </div>
      <p className="text-xs text-muted">
        {t(
          "Includes global settings, model definitions, MCP servers and skill policies. Excludes projects, chats, separately saved keys and sign-ins. On another machine, reconnect providers and MCP servers.",
        )}
      </p>
      <p className="text-xs text-muted">
        {includeInline
          ? t(
              "Inline API keys, sensitive headers, MCP environment values and client secrets, and proxy credentials will be readable in the file.",
            )
          : t(
              "Known secret fields are masked by default. URLs, commands and variable references may still be sensitive.",
            )}
      </p>
      {!!excluded.length && (
        <p className="text-xs wrap-anywhere" role="status">
          {t("Provider accounts not exported: {names}", { names: excluded.join(" · ") })}
        </p>
      )}
      {pending && (
        <ImportPreview
          {...pending}
          busy={action.busy}
          cancel={() => {
            setPending(undefined);
            action.clear();
          }}
          confirm={() =>
            void action.run(async () => {
              try {
                await api.importConfig(pending.bundle);
              } catch (error) {
                if (!isApiError(error, "config_pending")) throw error;
                setPending(undefined);
                throw new ProblemError({
                  text: "Config saved. Some open projects haven’t confirmed the change. Check Diagnostics before importing again.",
                });
              } finally {
                invalidateModelCatalog();
                refreshReadiness();
                refreshGenuiEnabled();
              }
              setPending(undefined);
              showToast("Config saved and applied to open projects");
            })
          }
        />
      )}
      <ErrorLine message={action.error} />
    </>
  );
}

function ImportPreview({
  fileName,
  bundle,
  summary,
  busy,
  cancel,
  confirm,
}: {
  fileName: string;
  bundle: ConfigBundle;
  summary: Awaited<ReturnType<typeof previewImport>>;
  busy: boolean;
  cancel: () => void;
  confirm: () => void;
}) {
  const { t } = useI18n();
  const { parts, hasRedactions, checkAuth } = summary;
  return (
    <section className="config-import" aria-label={t("Import config")}>
      <p className="wrap-anywhere">
        {t("Importing {file} replaces your global settings and everything listed here.", {
          file: fileName,
        })}
      </p>
      <dl>
        {parts.map(({ label, names }) => (
          <div key={label}>
            <dt>{t(label)}</dt>
            <dd>{names.length ? names.join(" · ") : t("None. Yours will be removed.")}</dd>
          </div>
        ))}
      </dl>
      {!bundle.modelsConfig && (
        <p>{t("No provider definitions in this file. Local definitions stay unchanged.")}</p>
      )}
      {!!checkAuth.length && (
        <p className="wrap-anywhere">
          {t("Not configured here yet. Check keys or sign in after import: {names}", {
            names: checkAuth.join(" · "),
          })}
        </p>
      )}
      {hasRedactions && (
        <p className="text-xs text-muted">
          {t(
            "Masked fields reuse matching local values. Missing values are omitted. Other fields can overwrite local secrets.",
          )}
        </p>
      )}
      <p>
        {t(
          "Only import trusted files. They can run commands and redirect requests using local credentials.",
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="primary" disabled={busy} onClick={confirm}>
          {t("Import")}
        </button>
        <button type="button" className="button" disabled={busy} onClick={cancel}>
          {t("Cancel")}
        </button>
      </div>
    </section>
  );
}
