import { Eye, EyeOff, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import type { HeaderRow } from "../provider-form.ts";

export function SecretInput({
  value,
  change,
  placeholder,
}: {
  value: string;
  change: (value: string) => void;
  placeholder?: string;
}) {
  const [revealed, setRevealed] = useState(false);
  const label = revealed ? "Hide API key" : "Reveal API key";
  return (
    <div className="provider-secret">
      <input
        type={revealed ? "text" : "password"}
        aria-label="API key"
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => change(event.target.value)}
      />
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
  return (
    <label>
      API type
      <select
        required={fallback === undefined}
        value={value}
        onChange={(event) => change(event.target.value)}
      >
        <option value="">{fallback ?? "Select API type"}</option>
        {[...new Set([...apis, ...(value ? [value] : [])])].map((api) => (
          <option key={api}>{api}</option>
        ))}
      </select>
    </label>
  );
}

export function HeadersEditor({
  rows,
  change,
}: {
  rows: HeaderRow[];
  change: (rows: HeaderRow[]) => void;
}) {
  const next = useRef(rows.length);
  return (
    <div className="grid gap-2">
      {rows.map((row, index) => (
        <div className="provider-header-row" key={row.id}>
          <input
            aria-label={`Header ${index + 1} name`}
            placeholder="Header name"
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
            aria-label={`Header ${index + 1} value`}
            placeholder="Value"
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
            aria-label={`Remove header ${index + 1}`}
            onClick={() => change(rows.filter((item) => item.id !== row.id))}
          >
            <Trash2 />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="button justify-self-start"
        onClick={() => {
          next.current = Math.max(next.current, ...rows.map(({ id }) => id + 1));
          change([...rows, { id: next.current++, name: "", value: "" }]);
        }}
      >
        <Plus /> Add header
      </button>
    </div>
  );
}
