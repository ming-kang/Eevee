import { deepEqualJson, REDACTED_SECRET } from "@eevee/protocol";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import { Confirm } from "../surfaces/settings/forms.tsx";
import { Button, IconButton } from "../ui/index.ts";
import { type EnvRow, pasteEnvRows } from "../workbench/project-form/fields.ts";
import { type Connection, connection, presets } from "./connection.ts";
import { useLabels } from "./labels.ts";

function ValueRows({
  rows,
  change,
  headers,
}: {
  rows: EnvRow[];
  change: (rows: EnvRow[]) => void;
  headers: boolean;
}) {
  const t = useLabels();
  function update(next: EnvRow) {
    change(rows.map((row) => (row.id === next.id ? next : row)));
  }
  return (
    <fieldset className="ext-values">
      <legend>{headers ? t.headers : t.env}</legend>
      {rows.map((row, index) => (
        <div className="ext-pair" key={row.id}>
          <input
            className="st-field"
            spellCheck={false}
            autoComplete="off"
            aria-label={`${t.headerName} ${index + 1}`}
            placeholder={t.headerName}
            value={row.name}
            onChange={(e) => update({ ...row, name: e.currentTarget.value })}
            onPaste={(e) => {
              if (headers) return;
              const next = pasteEnvRows(rows, row.id, e.clipboardData.getData("text/plain"));
              if (!next) return;
              e.preventDefault();
              change(next);
            }}
          />
          <input
            className="st-field"
            type="password"
            autoComplete="new-password"
            aria-label={`${t.value} ${index + 1}`}
            placeholder={row.value === REDACTED_SECRET ? t.masked : t.value}
            value={row.value === REDACTED_SECRET ? "" : row.value}
            onChange={(e) => update({ ...row, value: e.currentTarget.value })}
          />
          <IconButton
            size="sm"
            aria-label={`${t.remove} ${row.name || index + 1}`}
            onClick={() => change(rows.filter((item) => item.id !== row.id))}
          >
            <X size={15} />
          </IconButton>
        </div>
      ))}
      <Button
        size="sm"
        onClick={() => change([...rows, { id: (rows.at(-1)?.id ?? -1) + 1, name: "", value: "" }])}
      >
        <Plus size={14} /> {headers ? t.addHeader : t.addVariable}
      </Button>
    </fieldset>
  );
}

function PresetChoices({
  value,
  change,
  taken,
}: {
  value: Connection;
  change: (next: Connection) => void;
  taken: string[];
}) {
  const t = useLabels();
  const [pending, setPending] = useState<Connection>();
  const available = presets.filter(({ name }) => !taken.includes(name));
  if (!available.length) return null;
  const choices = available.map((preset) => ({
    label: preset.label,
    form: {
      ...connection(preset.name),
      transport: preset.url ? ("http" as const) : ("stdio" as const),
      url: preset.url ?? "",
      command: preset.command ?? "",
      start: value.start,
    },
  }));
  const current = choices.find(({ form }) => deepEqualJson(value, form));
  return (
    <fieldset className="ext-presets" aria-label={t.presets}>
      {choices.map(({ label, form }) => (
        <Button
          key={form.name}
          variant="outline"
          size="sm"
          aria-pressed={current?.form === form}
          onClick={() => {
            if (
              current ||
              deepEqualJson(value, {
                ...connection(),
                transport: value.transport,
                start: value.start,
              })
            )
              change(form);
            else setPending(form);
          }}
        >
          {label}
        </Button>
      ))}
      {pending && (
        <Confirm
          title={`${t.replace} · ${pending.name}`}
          confirm={t.replace}
          onClose={() => setPending(undefined)}
          onConfirm={() => {
            change(pending);
            setPending(undefined);
          }}
        >
          {t.replaceNote}
        </Confirm>
      )}
    </fieldset>
  );
}

export function ConnectionFields({
  value,
  change,
  taken,
}: {
  value: Connection;
  change: (next: Connection) => void;
  taken?: string[];
}) {
  const t = useLabels();
  const patch = (fields: Partial<Connection>) => change({ ...value, ...fields });
  return (
    <>
      {taken && (
        <label className="st-field-label">
          {t.name}
          <input
            className="st-field"
            autoComplete="off"
            spellCheck={false}
            value={value.name}
            placeholder={t.nameHint}
            onChange={(e) => patch({ name: e.currentTarget.value })}
          />
        </label>
      )}
      <label className="st-field-label">
        {t.transport}
        <select
          className="st-field"
          value={value.transport}
          onChange={(e) =>
            patch({ transport: e.currentTarget.value === "http" ? "http" : "stdio" })
          }
        >
          <option value="http">{t.remote}</option>
          <option value="stdio">{t.local}</option>
        </select>
      </label>
      {value.transport === "stdio" ? (
        <label className="st-field-label">
          {t.command}
          <textarea
            className="st-field ext-command"
            rows={2}
            autoComplete="off"
            spellCheck={false}
            value={value.command}
            placeholder={t.commandHint}
            onChange={(e) => patch({ command: e.currentTarget.value })}
          />
        </label>
      ) : (
        <label className="st-field-label">
          {t.url}
          <input
            className="st-field"
            type="url"
            autoComplete="off"
            spellCheck={false}
            value={value.url}
            placeholder="https://example.com/mcp"
            onChange={(e) => patch({ url: e.currentTarget.value })}
          />
        </label>
      )}
      <details className="ext-fold">
        <summary>{t.advanced}</summary>
        {value.transport === "stdio" ? (
          <>
            {" "}
            <label className="st-field-label">
              {t.cwd}
              <input
                className="st-field"
                autoComplete="off"
                spellCheck={false}
                value={value.cwd}
                onChange={(e) => patch({ cwd: e.currentTarget.value })}
              />
            </label>
            <ValueRows
              key="env"
              headers={false}
              rows={value.env}
              change={(env) => patch({ env })}
            />
          </>
        ) : (
          <ValueRows
            key="headers"
            headers
            rows={value.headers}
            change={(headers) => patch({ headers })}
          />
        )}
        <label className="st-field-label">
          {t.description}
          <input
            className="st-field"
            autoComplete="off"
            value={value.description}
            onChange={(e) => patch({ description: e.currentTarget.value })}
          />
        </label>
      </details>
      {taken && (
        <details className="ext-fold">
          <summary>{t.presets}</summary>
          <PresetChoices value={value} change={change} taken={taken} />
        </details>
      )}
    </>
  );
}
