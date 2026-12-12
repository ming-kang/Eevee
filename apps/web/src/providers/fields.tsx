import { Eye, EyeOff, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useI18n } from "../i18n.tsx";
import type { HeaderRow } from "../provider-form.ts";
import { Select } from "../select.tsx";

export function SecretInput({
  value,
  change,
  placeholder,
  name = "apiKey",
}: {
  value: string;
  change: (value: string) => void;
  placeholder?: string;
  name?: string;
}) {
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  const label = t(revealed ? "Hide API key" : "Reveal API key");
  return (
    <div className="provider-secret">
      <input
        type="text"
        name={name}
        aria-label={t("API key")}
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
  );
}

export function ApiSelect({
  apis,
  value,
  change,
  fallback,
}: {
  apis: string[];
  value: string;
  change: (value: string) => void;
  fallback?: string;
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
    <div className="field">
      <span>{t("API type")}</span>
      <Select
        variant="field"
        ariaLabel={t("API type")}
        value={value}
        placeholder={fallback === undefined ? placeholder : undefined}
        options={options}
        onChange={change}
      />
    </div>
  );
}

export function HeadersEditor({
  rows,
  change,
}: {
  rows: HeaderRow[];
  change: (rows: HeaderRow[]) => void;
}) {
  const { t } = useI18n();
  const next = useRef(rows.length);
  return (
    <div className="grid gap-2">
      {rows.map((row, index) => (
        <div className="provider-header-row" key={row.id}>
          <input
            name={`headerName-${row.id}`}
            aria-label={t("Header {count} name", { count: index + 1 })}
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
