import { Eye, EyeOff, Plus, Trash2 } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import type { Problem } from "../error-messages.ts";
import { FieldError } from "../form-fields.tsx";
import { useI18n } from "../i18n.tsx";
import { type HeaderRow, parseHeaders } from "../provider-form.ts";
import { Select } from "../select.tsx";

export function SecretInput({
  value,
  change,
  placeholder,
  label: fieldLabel,
  error,
  children,
}: {
  value: string;
  change: (value: string) => void;
  placeholder?: string;
  label?: string;
  error?: string | Problem;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const id = useId();
  const errorId = useId();
  const [revealed, setRevealed] = useState(false);
  const label = t(revealed ? "Hide API key" : "Reveal API key");
  return (
    <div className="grid min-w-0 gap-1.5">
      <label htmlFor={id}>{fieldLabel ?? t("API key")}</label>
      <div className="provider-secret-row">
        <div className="provider-secret">
          <input
            id={id}
            type="text"
            name="apiKey"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
            data-field="key"
            value={value}
            placeholder={placeholder}
            data-masked={!revealed}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            data-form-type="other"
            onChange={(event) => change(event.target.value)}
          />
          {!revealed && value && (
            <span className="provider-secret-mask" aria-hidden="true">
              {"•".repeat(value.length)}
            </span>
          )}
          <button
            type="button"
            className="icon"
            aria-label={label}
            title={label}
            onClick={() => setRevealed(!revealed)}
          >
            {revealed ? <EyeOff /> : <Eye />}
          </button>
        </div>
        {children}
      </div>
      <FieldError id={errorId} message={error} />
    </div>
  );
}

export function ApiSelect({
  apis,
  value,
  change,
  fallback,
  error,
}: {
  apis: string[];
  value: string;
  change: (value: string) => void;
  fallback?: string;
  error?: string;
}) {
  const { t } = useI18n();
  const placeholder = fallback ?? t("Select API type");
  const options = [
    ...(fallback !== undefined ? [{ value: "", label: fallback }] : []),
    ...[...new Set([...apis, ...(value ? [value] : [])])].map((api) => ({
      value: api,
      label: api,
    })),
  ];
  return (
    <div className="field" data-invalid={error ? true : undefined}>
      <span>{t("API type")}</span>
      <Select
        variant="field"
        ariaLabel={[t("API type"), error].filter(Boolean).join(" · ")}
        value={value}
        placeholder={fallback === undefined ? placeholder : undefined}
        options={options}
        onChange={change}
      />
      <FieldError message={error} />
    </div>
  );
}

export function HeadersEditor({
  rows,
  change,
  previous,
}: {
  rows: HeaderRow[];
  change: (rows: HeaderRow[]) => void;
  previous?: Readonly<Record<string, string>>;
}) {
  const { t } = useI18n();
  const errorId = useId();
  const { issues } = parseHeaders(rows, t, previous);
  const next = useRef(rows.length);
  return (
    <div className="grid gap-2">
      {rows.map((row, index) => (
        <div className="provider-header-row" key={row.id}>
          <input
            name={`headerName-${row.id}`}
            aria-label={t("Header {count} name", { count: index + 1 })}
            aria-invalid={issues[`header-${row.id}`] ? true : undefined}
            aria-describedby={issues[`header-${row.id}`] ? errorId : undefined}
            placeholder={t("Header name")}
            value={row.name}
            onChange={(event) =>
              change(
                rows.map((item) =>
                  item.id === row.id ? { ...item, name: event.target.value } : item,
                ),
              )
            }
          />
          <input
            name={`headerValue-${row.id}`}
            aria-label={t("Header {count} value", { count: index + 1 })}
            placeholder={t("Value")}
            value={row.value}
            onChange={(event) =>
              change(
                rows.map((item) =>
                  item.id === row.id ? { ...item, value: event.target.value } : item,
                ),
              )
            }
          />
          <button
            type="button"
            className="icon"
            aria-label={t("Remove header {count}", { count: index + 1 })}
            onClick={() => change(rows.filter((item) => item.id !== row.id))}
          >
            <Trash2 />
          </button>
          <FieldError id={errorId} message={issues[`header-${row.id}`]} />
        </div>
      ))}
      <button
        type="button"
        className="button provider-inline-add justify-self-start"
        onClick={() => {
          next.current = Math.max(next.current, ...rows.map(({ id }) => id + 1));
          change([...rows, { id: next.current++, name: "", value: "" }]);
        }}
      >
        <Plus /> {t("Add header")}
      </button>
    </div>
  );
}
