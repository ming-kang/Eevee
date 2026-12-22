import { Plus, Trash2 } from "lucide-react";
import { useId, useRef } from "react";
import { FieldError } from "./form-fields.tsx";
import { useI18n } from "./i18n.tsx";
import { type EnvRow, pasteEnvRows, projectEnvFromRows } from "./project-env.ts";

export function EnvEditor({
  rows,
  change,
}: {
  rows: readonly EnvRow[];
  change: (rows: EnvRow[]) => void;
}) {
  const { t } = useI18n();
  const errorId = useId();
  const next = useRef(0);
  const result = projectEnvFromRows(rows);
  const issue = "issue" in result ? result.issue : undefined;
  const update = (id: number, patch: Partial<EnvRow>) =>
    change(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  return (
    <div className="grid gap-2">
      {rows.map(({ id, name, value }, index) => {
        const invalid = issue?.rowId === id;
        return (
          <div key={id} className="grid gap-1">
            <div className="flex items-center gap-2">
              <input
                name={`env-name-${id}`}
                aria-label={t("Variable name {count}", { count: index + 1 })}
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? errorId : undefined}
                className="font-mono"
                value={name}
                onChange={(event) => update(id, { name: event.target.value })}
                onPaste={(event) => {
                  const pasted = pasteEnvRows(rows, id, event.clipboardData.getData("text/plain"));
                  if (!pasted) return;
                  event.preventDefault();
                  change(pasted);
                }}
                placeholder={t("Name")}
                autoComplete="off"
                spellCheck={false}
              />
              <input
                name={`env-value-${id}`}
                aria-label={t("Variable value {count}", { count: index + 1 })}
                className="font-mono"
                data-masked={value ? true : undefined}
                value={value}
                onChange={(event) => update(id, { value: event.target.value })}
                placeholder={t("Value")}
                autoComplete="off"
                spellCheck={false}
              />
              <button
                type="button"
                className="icon"
                aria-label={
                  name.trim()
                    ? t("Remove environment variable {name}", { name: name.trim() })
                    : t("Remove variable {count}", { count: index + 1 })
                }
                onClick={() => change(rows.filter((row) => row.id !== id))}
              >
                <Trash2 />
              </button>
            </div>
            {invalid && <FieldError id={errorId} message={t(issue.message, issue.params)} />}
          </div>
        );
      })}
      <button
        type="button"
        className="button justify-self-start"
        onClick={() => {
          next.current = Math.max(next.current, ...rows.map(({ id }) => id + 1));
          change([...rows, { id: next.current++, name: "", value: "" }]);
        }}
      >
        <Plus /> {t("Add variable")}
      </button>
      {rows.length > 0 && (
        <p className="text-xs text-muted">
          {t("Paste a whole .env file into a name field to add every variable at once.")}
        </p>
      )}
    </div>
  );
}
