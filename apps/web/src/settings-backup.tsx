import { type ConfigBundle, parseConfigBackup } from "@eevee/protocol";
import { Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { api, invalidateModelCatalog, useAction } from "./api.ts";
import { ProblemError } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { refreshReadiness } from "./readiness.tsx";
import { configImportSummary } from "./settings-general-core.ts";
import { ErrorLine } from "./ui.tsx";

async function downloadConfig(includeSecrets: boolean) {
  const data = await api.exportConfig({ includeSecrets });
  const file = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.download = "eevee-config.json";
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ConfigBackup() {
  const { t } = useI18n();
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [pending, setPending] = useState<{ fileName: string; bundle: ConfigBundle }>();
  const [feedback, setFeedback] = useState<"Config exported" | "Config imported">();
  const fileInput = useRef<HTMLInputElement>(null);
  const action = useAction();
  const exportConfig = () =>
    void action.run(async () => {
      setFeedback(undefined);
      await downloadConfig(includeSecrets);
      setFeedback("Config exported");
    });
  return (
    <>
      <div className="settings-inline-row">
        <h3>{t("Export config")}</h3>
        <span className="settings-row-actions">
          <label className="settings-switch">
            {t("Include secrets")}
            <input
              type="checkbox"
              role="switch"
              aria-checked={includeSecrets}
              className="switch"
              name="includeSecrets"
              checked={includeSecrets}
              onChange={(event) => setIncludeSecrets(event.target.checked)}
            />
          </label>
          <button className="button" type="button" disabled={action.busy} onClick={exportConfig}>
            <Download /> {t("Export")}
          </button>
        </span>
      </div>
      <div className="settings-inline-row">
        <h3>{t("Import config")}</h3>
        <button
          className="button ml-auto"
          type="button"
          disabled={action.busy || Boolean(pending)}
          onClick={() => fileInput.current?.click()}
        >
          <Upload /> {t("Import")}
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
                const bundle = parseConfigBackup(data);
                setPending({ fileName: file.name, bundle });
              } catch (cause) {
                throw new ProblemError({
                  text: "This file isn’t an Eevee config backup, or it has errors.",
                  detail: cause instanceof Error ? cause.message : String(cause),
                });
              }
            });
          }}
        />
      </div>
      {pending && (
        <ImportPreview
          {...pending}
          busy={action.busy}
          backUp={exportConfig}
          cancel={() => {
            setPending(undefined);
            action.clear();
          }}
          confirm={() =>
            void action.run(async () => {
              await api.importConfig(pending.bundle).finally(() => {
                invalidateModelCatalog();
                refreshReadiness();
              });
              setPending(undefined);
              setFeedback("Config imported");
            })
          }
        />
      )}
      <ErrorLine message={action.error} />
      {feedback && (
        <p className="text-sm text-muted" role="status">
          {t(feedback)}
        </p>
      )}
    </>
  );
}

function ImportPreview({
  fileName,
  bundle,
  busy,
  backUp,
  cancel,
  confirm,
}: {
  fileName: string;
  bundle: ConfigBundle;
  busy: boolean;
  backUp: () => void;
  cancel: () => void;
  confirm: () => void;
}) {
  const { t } = useI18n();
  const { parts, keysLeftOut } = configImportSummary(bundle);
  return (
    <section className="config-import" aria-label={t("Import config")}>
      <p className="wrap-anywhere">
        {t("Import {file}? It replaces your global settings and everything listed here.", {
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
      {keysLeftOut && (
        <p className="text-xs text-muted">
          {t("Keys were left out of this file. Those already saved here are kept.")}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="primary" disabled={busy} onClick={confirm}>
          {t("Confirm import")}
        </button>
        <button type="button" className="button" disabled={busy} onClick={backUp}>
          <Download /> {t("Export current config first")}
        </button>
        <button type="button" className="button" disabled={busy} onClick={cancel}>
          {t("Cancel")}
        </button>
      </div>
    </section>
  );
}
