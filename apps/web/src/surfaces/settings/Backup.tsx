import { type ConfigBundle, deepEqualJson, parseConfigBackup } from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { preference } from "../../render/genui/preference.ts";
import { Button, ErrorBanner, pushToast } from "../../ui/index.ts";
import { Confirm, settingsChanged, useTask } from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { backupChanges, removedOverrides } from "./maintenance.ts";
import { useMaintenanceLabels } from "./maintenance-labels.ts";

async function review(bundle: ConfigBundle, unreadable: string) {
  const [before, { providers }] = await Promise.all([
    client.exportConfig(),
    client.listProviders(),
  ]);
  const changes = backupChanges(
    bundle,
    before,
    providers.filter((p) => p.configured).map((p) => p.id),
  );
  const overrides: string[] = [];
  if (changes.removedServers.length) {
    const list = await client.listProjects();
    if (list.unreadable.length) throw new Error(unreadable);
    for (const project of list.projects) {
      const { projectServers } = await client.mcp(project.id).getState();
      for (const name of removedOverrides(projectServers, changes.removedServers))
        overrides.push(`${project.title} (${project.id}) → ${name}`);
    }
  }
  return { changes, overrides, before };
}

type Preview = Awaited<ReturnType<typeof review>> & { bundle: ConfigBundle; name: string };

function Summary({ preview }: { preview: Preview }) {
  const t = useLabels();
  const m = useMaintenanceLabels();
  const { changes, name, bundle, overrides } = preview;
  const parts: [string, string[]][] = [
    [t.models, changes.roles],
    [m.servers, changes.servers],
    [m.skills, changes.skills],
  ];
  if (bundle.modelsConfig) parts.push([t.providers, changes.providers], [m.models, changes.models]);
  const impacts: [string, string[]][] = [
    [m.removedProviders, changes.removedProviders],
    [m.removedModels, changes.removedModels],
    [m.removedServers, changes.removedServers],
    [m.removedSkills, changes.removedSkills],
    [m.overrides, overrides],
    [m.missing, changes.missing],
  ];
  return (
    <>
      <strong>{name}</strong>
      <p>{m.replace}</p>
      {parts.map(([title, values]) => (
        <div key={title}>
          <strong>{title}</strong>
          <p>{values.join(" · ") || m.empty}</p>
        </div>
      ))}
      {!bundle.modelsConfig && <p>{m.keep}</p>}
      {impacts
        .filter(([, values]) => !!values.length)
        .map(([title, values]) => (
          <div key={title} className="st-warning">
            <strong>{title}</strong>
            <p>{values.join(" · ")}</p>
          </div>
        ))}
      {changes.masked && <p>{m.redactions}</p>}
    </>
  );
}

export function Backup() {
  const t = useLabels();
  const m = useMaintenanceLabels();
  const [includeSecrets, setSecrets] = useState(false);
  const [confirmExport, setConfirmExport] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [excluded, setExcluded] = useState<string[]>([]);
  const file = useRef<HTMLInputElement>(null);
  const task = useTask();
  const download = () =>
    void task.run(async () => {
      const [data, { providers }] = await Promise.all([
        client.exportConfig({ includeSecrets }),
        client.listProviders(),
      ]);
      const link = document.createElement("a");
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      link.href = url;
      link.download = "eevee-config.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExcluded(providers.filter((p) => p.authSource === "auth.json").map((p) => p.id));
      setConfirmExport(false);
      setSecrets(false);
    });
  function prepare(file: File) {
    void task.run(async () => {
      setExcluded([]);
      const text = await file.text();
      let bundle: ConfigBundle;
      try {
        bundle = parseConfigBackup(JSON.parse(text));
      } catch {
        throw new Error(m.invalidFile);
      }
      setPreview({ name: file.name, bundle, ...(await review(bundle, m.unreadable)) });
    });
  }
  function restore(next: Preview) {
    void task.run(async () => {
      const latest = await review(next.bundle, m.unreadable);
      if (
        !deepEqualJson(latest, {
          changes: next.changes,
          overrides: next.overrides,
          before: next.before,
        })
      ) {
        setPreview({ ...next, ...latest });
        throw new Error(t.conflict);
      }
      try {
        const saved = await client.importConfig(next.bundle);
        preference.update(saved.settings.genui !== false);
      } catch (error) {
        if (!isApiError(error, "config_pending")) throw error;
        void preference.refresh();
        setPreview(undefined);
        settingsChanged();
        throw new Error(m.pending);
      }
      setPreview(undefined);
      settingsChanged();
      pushToast({ title: t.saved, tone: "success" });
    });
  }
  return (
    <>
      <h2 className="st-heading">{m.backup}</h2>
      <details
        className="st-fold"
        onToggle={(event) => {
          if (!event.currentTarget.open && !task.busy) setSecrets(false);
        }}
      >
        <summary>{m.contents}</summary>
        <div className="st-fold-body">
          <p>{m.includes}</p>
          <label className="st-inline">
            <input
              type="checkbox"
              checked={includeSecrets}
              disabled={task.busy}
              onChange={(event) => setSecrets(event.currentTarget.checked)}
            />
            {m.secrets}
          </label>
          <p className="st-note">{m.masked}</p>
        </div>
      </details>
      {includeSecrets && <p className="st-warning">{m.warning}</p>}
      <div className="st-inline">
        <Button
          variant="outline"
          disabled={task.busy}
          onClick={() => {
            task.clear();
            if (includeSecrets) setConfirmExport(true);
            else download();
          }}
        >
          <Download size={15} />
          {m.export}
        </Button>
        <Button variant="outline" disabled={task.busy} onClick={() => file.current?.click()}>
          <Upload size={15} />
          {m.import}
        </Button>
        <input
          hidden
          ref={file}
          type="file"
          aria-label={m.import}
          accept=".json,application/json"
          onChange={(event) => {
            const picked = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (picked) prepare(picked);
          }}
        />
      </div>
      {!!excluded.length && (
        <p className="st-note" role="status">
          {m.excluded} · {excluded.join(" · ")}
        </p>
      )}
      {confirmExport && (
        <Confirm
          title={m.secrets}
          onClose={() => {
            setConfirmExport(false);
            task.clear();
          }}
          busy={task.busy}
          error={task.error}
          confirm={m.export}
          onConfirm={download}
        >
          <p className="st-warning">{m.warning}</p>
        </Confirm>
      )}
      {preview && (
        <Confirm
          title={m.preview}
          confirm={m.import}
          busy={task.busy}
          error={task.error}
          danger
          icon={<Upload size={15} />}
          onClose={() => {
            setPreview(undefined);
            task.clear();
          }}
          onConfirm={() => restore(preview)}
        >
          <Summary preview={preview} />
        </Confirm>
      )}
      {!confirmExport && !preview && task.error != null && <ErrorBanner error={task.error} />}
    </>
  );
}
