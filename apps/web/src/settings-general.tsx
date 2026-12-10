import { type ConfigBundle, ConfigBundleSchema, parseWithSchema } from "@eevee/protocol";
import { ChevronRight, Download, RefreshCw, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { api, invalidateModelCatalog, invalidateQueryCache, useAction, useQuery } from "./api.ts";
import { Appearance } from "./appearance.tsx";
import { notificationsEnabled, setNotificationsEnabled } from "./attention.ts";
import { readSendShortcut, type SendShortcut, writeSendShortcut } from "./composer-gates.ts";
import { useI18n } from "./i18n.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

function NotificationsToggle() {
  const { t } = useI18n();
  const supported = typeof Notification !== "undefined";
  const [enabled, setEnabled] = useState(() => notificationsEnabled());
  const [blocked, setBlocked] = useState(() => supported && Notification.permission === "denied");
  async function toggle(next: boolean) {
    if (next && supported && Notification.permission !== "granted") {
      const result = await Notification.requestPermission();
      if (result !== "granted") {
        setBlocked(result === "denied");
        return;
      }
    }
    setNotificationsEnabled(next);
    setEnabled(next);
    setBlocked(false);
  }
  return (
    <section className="grid gap-3 border-t border-line py-4">
      <h4>{t("Browser notifications")}</h4>
      <div className="settings-inline-row">
        <p className="text-sm text-muted">
          {t("Get a system notification when Inbox needs you or a Worker finishes.")}
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="browserNotifications"
            checked={enabled}
            disabled={!supported}
            onChange={(event) => void toggle(event.target.checked)}
          />
          {t(enabled ? "Enabled" : "Disabled")}
        </label>
      </div>
      {blocked && (
        <p className="text-sm text-muted">
          {t("Browser notifications are blocked by the browser.")}
        </p>
      )}
    </section>
  );
}

function SendShortcutSetting() {
  const { t } = useI18n();
  const [pref, setPref] = useState<SendShortcut>(() => readSendShortcut());
  function choose(next: SendShortcut) {
    setPref(next);
    writeSendShortcut(next);
  }
  return (
    <section className="grid gap-3 border-t border-line py-4">
      <h4>{t("Composer")}</h4>
      <div className="settings-inline-row">
        <div>
          <h3 id="send-shortcut">{t("Send shortcut")}</h3>
          <p className="text-sm text-muted">{t("On touch devices, Mod+Enter always sends.")}</p>
        </div>
        <fieldset className="segments appearance-pair" aria-labelledby="send-shortcut">
          <button
            type="button"
            className="tab"
            aria-pressed={pref === "enter"}
            onClick={() => choose("enter")}
          >
            {t("Send with Enter")}
          </button>
          <button
            type="button"
            className="tab"
            aria-pressed={pref === "mod_enter"}
            onClick={() => choose("mod_enter")}
          >
            {t("Send with Mod+Enter")}
          </button>
        </fieldset>
      </div>
    </section>
  );
}

function ConfigBackup() {
  const { t } = useI18n();
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [pending, setPending] = useState<{ fileName: string; bundle: ConfigBundle }>();
  const [feedback, setFeedback] = useState<"Config exported" | "Config imported">();
  const fileInput = useRef<HTMLInputElement>(null);
  const action = useAction();
  return (
    <section className="grid gap-3 border-t border-line py-4">
      <h4>{t("Config Backup")}</h4>
      <div className="flex flex-wrap items-center gap-2">
        <button
          className="button"
          type="button"
          disabled={action.busy || Boolean(pending)}
          onClick={() =>
            void action.run(async () => {
              setFeedback(undefined);
              const data = await api.exportConfig({ includeSecrets });
              const file = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
              const url = URL.createObjectURL(file);
              const link = document.createElement("a");
              link.download = "eevee-config.json";
              link.href = url;
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
              setFeedback("Config exported");
            })
          }
        >
          <Download /> {t("Export config")}
        </button>
        <button
          className="button"
          type="button"
          disabled={action.busy || Boolean(pending)}
          onClick={() => fileInput.current?.click()}
        >
          <Upload /> {t("Import config")}
        </button>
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
              setFeedback(undefined);
              try {
                const data: unknown = JSON.parse(await file.text());
                const bundle = parseWithSchema(ConfigBundleSchema, data, "configuration backup");
                setPending({ fileName: file.name, bundle });
              } catch (cause) {
                throw new Error(t("Invalid config backup."), { cause });
              }
            });
          }}
        />
        <label className="flex flex-row items-center gap-2 text-sm text-muted">
          <input
            type="checkbox"
            checked={includeSecrets}
            onChange={(event) => setIncludeSecrets(event.target.checked)}
          />
          {t("Include secrets")}
        </label>
      </div>
      {pending && (
        <div className="grid gap-2 rounded-lg border border-line bg-surface p-3">
          <p className="wrap-anywhere">
            {t("Import {file}? This changes your global configuration.", {
              file: pending.fileName,
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="primary"
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await api.importConfig(pending.bundle);
                  invalidateModelCatalog();
                  invalidateQueryCache("model-profiles");
                  setPending(undefined);
                  setFeedback("Config imported");
                  refreshReadiness();
                })
              }
            >
              {t("Confirm import")}
            </button>
            <button
              className="button"
              type="button"
              disabled={action.busy}
              onClick={() => {
                setPending(undefined);
                void action.run(async () => {});
              }}
            >
              {t("Cancel")}
            </button>
          </div>
        </div>
      )}
      <ErrorLine message={action.error} />
      {feedback && (
        <p className="text-sm text-muted" role="status">
          {t(feedback)}
        </p>
      )}
    </section>
  );
}

const loadDiagnostics = async (signal: AbortSignal) => {
  const [system, health, mcp] = await Promise.all([
    api.getDiagnostics(signal),
    api.health(signal),
    api.mcp(undefined).getState(signal),
  ]);
  return { system, health, mcp };
};

function DiagnosticsRows() {
  const { t, locale } = useI18n();
  const [revision, setRevision] = useState(0);
  const { data, error } = useQuery(loadDiagnostics, revision);
  const number = new Intl.NumberFormat(locale);
  const activeProjects = data?.system.projects.filter(({ state }) => state === "active") ?? [];
  const rows = data && [
    [t("Version"), data.health.engineVersion],
    [t("Data directory"), data.system.dataDir],
    [
      t("Uptime"),
      t("{count} min", { count: number.format(Math.floor(data.system.uptimeMs / 60000)) }),
    ],
    [t("Active projects"), number.format(activeProjects.length)],
    [
      t("Dreamer"),
      t("{running} running · {failing} failing", {
        running: number.format(
          activeProjects.filter(({ dreamerRunning }) => dreamerRunning).length,
        ),
        failing: number.format(
          activeProjects.filter(({ dreamer }) => dreamer?.state === "failing").length,
        ),
      }),
    ],
    [
      t("MCP"),
      t("{count} of {total} connected", {
        count: number.format(data.mcp.status.filter(({ status }) => status === "connected").length),
        total: number.format(Object.keys(data.mcp.servers).length),
      }),
    ],
  ];
  return (
    <div className="grid gap-2">
      <button
        type="button"
        className="icon justify-self-end"
        title={t("Refresh diagnostics")}
        aria-label={t("Refresh diagnostics")}
        onClick={() => setRevision(revision + 1)}
      >
        <RefreshCw />
      </button>
      <ErrorLine message={error} />
      {!data && !error && <Empty>{t("Loading…")}</Empty>}
      {rows && (
        <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-6 gap-y-2 text-sm">
          {rows.map(([label, value]) => (
            <div className="contents" key={label}>
              <dt className="text-muted">{label}</dt>
              <dd className="min-w-0 wrap-anywhere tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

export function GeneralTab() {
  const { t } = useI18n();
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  return (
    <>
      <h4 className="mb-3">{t("Appearance")}</h4>
      <Appearance />
      <NotificationsToggle />
      <SendShortcutSetting />
      <ConfigBackup />
      <details
        className="group border-t border-line py-4"
        onToggle={(event) => setDiagnosticsOpen(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 font-medium [&::-webkit-details-marker]:hidden">
          <ChevronRight className="text-muted group-open:rotate-90" /> {t("System Diagnostics")}
        </summary>
        {diagnosticsOpen && <DiagnosticsRows />}
      </details>
    </>
  );
}
