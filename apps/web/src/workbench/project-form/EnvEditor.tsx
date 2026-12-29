import { Plus, X } from "lucide-react";
import { useId } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { Button, IconButton } from "../../ui/index.ts";
import { type EnvRow, pasteEnvRows, projectEnvFromRows } from "./fields.ts";
import "./fields.css";

export function EnvEditor({
  rows,
  onChange,
  disabled,
}: {
  rows: readonly EnvRow[];
  onChange: (rows: EnvRow[]) => void;
  disabled?: boolean;
}) {
  const locale = useLocale();
  const result = projectEnvFromRows(rows, locale);
  const issue = "issue" in result ? result.issue : undefined;
  const problem = useId();
  const name = pickLabel(locale, "变量名", "Name");
  const value = pickLabel(locale, "变量值", "Value");
  function edit(row: EnvRow) {
    onChange(rows.map((item) => (item.id === row.id ? row : item)));
  }
  return (
    <fieldset className="wb-fields" disabled={disabled}>
      <legend>{pickLabel(locale, "环境变量", "Environment variables")}</legend>
      {rows.map((row, index) => {
        const invalid = issue?.rowId === row.id;
        return (
          <div key={row.id}>
            <div className="wb-fields-row wb-env-row">
              <input
                value={row.name}
                aria-label={`${name} ${index + 1}`}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? problem : undefined}
                placeholder={name}
                onChange={(event) => edit({ ...row, name: event.target.value })}
                onPaste={(event) => {
                  const pasted = pasteEnvRows(
                    rows,
                    row.id,
                    event.clipboardData.getData("text/plain"),
                  );
                  if (!pasted) return;
                  event.preventDefault();
                  onChange(pasted);
                }}
              />
              <input
                type="password"
                value={row.value}
                aria-label={`${value} ${index + 1}`}
                autoComplete="new-password"
                placeholder={value}
                onChange={(event) => edit({ ...row, value: event.target.value })}
              />
              <IconButton
                size="sm"
                aria-label={pickLabel(
                  locale,
                  `移除变量 ${index + 1}`,
                  `Remove variable ${index + 1}`,
                )}
                onClick={() => onChange(rows.filter((item) => item.id !== row.id))}
              >
                <X size={15} />
              </IconButton>
            </div>
            {invalid && (
              <div className="wb-field-error" id={problem}>
                {issue.message}
              </div>
            )}
          </div>
        );
      })}
      <Button
        size="sm"
        onClick={() =>
          onChange([
            ...rows,
            { id: Math.max(-1, ...rows.map((row) => row.id)) + 1, name: "", value: "" },
          ])
        }
      >
        <Plus size={14} />
        {pickLabel(locale, "添加变量", "Add variable")}
      </Button>
    </fieldset>
  );
}
