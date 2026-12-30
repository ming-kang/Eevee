import { type CompatFieldInfo, isSensitiveHeaderName, REDACTED_SECRET } from "@eevee/protocol";
import { Eye, EyeOff, Plus, X } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { Confirm } from "../surfaces/settings/forms.tsx";
import { Button, Dialog, ErrorBanner, IconButton } from "../ui/index.ts";
import { type CompatDraft, compatText, type HeaderRow } from "./fields.ts";
import { useLabels } from "./labels.ts";

export function EditorDialog({
  title,
  children,
  editor,
  save,
  close,
  actions,
  confirm,
  footer,
  className = "",
  initialFocusRef,
}: {
  title: string;
  footer?: ReactNode;
  className?: string;
  initialFocusRef?: { current: HTMLElement | null };
  children: ReactNode;
  editor: { busy: boolean; dirty: boolean; error?: unknown; discard: () => void };
  save: () => void;
  close: () => void;
  actions?: ReactNode;
  confirm?: string;
}) {
  const t = useLabels();
  const [discard, setDiscard] = useState(false);
  function cancel() {
    if (editor.busy) return;
    if (editor.dirty) setDiscard(true);
    else close();
  }
  return (
    <Dialog
      open
      title={title}
      onClose={cancel}
      className={`pv-dialog ${className}`}
      initialFocusRef={initialFocusRef}
      footer={
        <>
          {editor.error != null && <ErrorBanner error={editor.error} />}
          {footer ?? (
            <>
              {actions}
              <Button disabled={editor.busy} onClick={cancel}>
                {t.cancel}
              </Button>
              <Button variant="solid" disabled={!editor.dirty} loading={editor.busy} onClick={save}>
                {confirm ?? t.save}
              </Button>
            </>
          )}
        </>
      }
    >
      <fieldset className="pv-stack" disabled={editor.busy}>
        {children}
      </fieldset>
      {discard && (
        <Confirm
          title={t.discard}
          confirm={t.discard}
          danger
          onClose={() => setDiscard(false)}
          onConfirm={editor.discard}
        >
          {t.unsaved}
        </Confirm>
      )}
    </Dialog>
  );
}

type TextProps = {
  label: string;
  value: string;
  change: (value: string) => void;
  placeholder?: string;
  readOnly?: boolean;
  numeric?: boolean;
  inputRef?: { current: HTMLInputElement | null };
  describedBy?: string;
  invalid?: boolean;
};
export function Field({
  label,
  value,
  change,
  placeholder,
  readOnly,
  numeric,
  inputRef,
  describedBy,
  invalid,
}: TextProps) {
  return (
    <label className="st-field-label">
      {label}
      <input
        className="st-field"
        spellCheck={false}
        autoComplete="off"
        value={value}
        readOnly={readOnly}
        ref={inputRef}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        inputMode={numeric ? "decimal" : undefined}
        placeholder={placeholder}
        onChange={(event) => change(event.currentTarget.value)}
      />
    </label>
  );
}

export function SecretField({
  value,
  change,
  placeholder,
}: {
  value: string;
  change: (value: string) => void;
  placeholder?: string;
}) {
  const t = useLabels();
  const id = useId();
  const [show, setShow] = useState(false);
  return (
    <div className="st-field-label">
      <label htmlFor={id}>{t.key}</label>
      <div className="pv-secret">
        <input
          id={id}
          className="st-field"
          type={show ? "text" : "password"}
          placeholder={placeholder}
          autoComplete="new-password"
          autoCapitalize="off"
          spellCheck={false}
          value={value}
          onChange={(event) => change(event.currentTarget.value)}
        />
        <IconButton aria-label={show ? t.hideSecret : t.showSecret} onClick={() => setShow(!show)}>
          {show ? <EyeOff size={15} /> : <Eye size={15} />}
        </IconButton>
      </div>
    </div>
  );
}

export function ApiSelect({
  apis,
  value,
  change,
  fallback,
  label,
}: {
  label?: string;
  apis: string[];
  value: string;
  change: (value: string) => void;
  fallback?: string;
}) {
  const t = useLabels();
  return (
    <label className="st-field-label">
      {label ?? t.api}
      <select
        className="st-field"
        value={value}
        onChange={(event) => change(event.currentTarget.value)}
      >
        <option value="">{fallback ?? t.selectApi}</option>
        {[...new Set([...apis, value])].filter(Boolean).map((api) => (
          <option key={api} value={api}>
            {api}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Filter({
  value,
  change,
  label,
}: {
  value: string;
  change: (value: string) => void;
  label: string;
}) {
  return (
    <input
      className="st-field"
      type="search"
      autoComplete="off"
      aria-label={label}
      placeholder={label}
      value={value}
      onChange={(event) => change(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && value) {
          event.preventDefault();
          change("");
        }
      }}
    />
  );
}

export function Headers({
  rows,
  change,
}: {
  rows: HeaderRow[];
  change: (next: HeaderRow[]) => void;
}) {
  const t = useLabels();
  const next = useRef(Math.max(0, ...rows.map((row) => row.id + 1)));
  return (
    <details className="pv-details">
      <summary>
        {t.headers}
        {rows.length > 0 && ` · ${rows.length}`}
      </summary>
      {rows.map((row, i) => {
        const update = (patch: Partial<HeaderRow>) =>
          change(rows.map((item) => (item === row ? { ...item, ...patch } : item)));
        const masked = row.value === REDACTED_SECRET;
        return (
          <div className="pv-header" key={row.id}>
            <input
              className="st-field"
              aria-label={`${t.headers} ${i + 1} · ${t.headerName}`}
              placeholder={t.headerName}
              value={row.name}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => update({ name: event.currentTarget.value })}
            />
            <input
              className="st-field"
              aria-label={`${t.headers} ${i + 1} · ${t.headerValue}`}
              placeholder={masked ? t.masked : t.headerValue}
              value={masked ? "" : row.value}
              type={masked || isSensitiveHeaderName(row.name) ? "password" : "text"}
              autoComplete="new-password"
              spellCheck={false}
              onChange={(event) => update({ value: event.currentTarget.value })}
            />
            <IconButton
              aria-label={`${t.remove} · ${row.name || t.headers} ${i + 1}`}
              onClick={() => change(rows.filter((item) => item !== row))}
            >
              <X size={15} />
            </IconButton>
          </div>
        );
      })}
      <Button
        variant="outline"
        size="sm"
        onClick={() => change([...rows, { id: next.current++, name: "", value: "" }])}
      >
        <Plus size={14} />
        {t.addHeader}
      </Button>
    </details>
  );
}

function OptionPicker({
  options,
  add,
}: {
  options: CompatFieldInfo[];
  add: (key: string) => void;
}) {
  const t = useLabels();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  function cancel() {
    setAdding(false);
    setName("");
    requestAnimationFrame(() => trigger.current?.focus());
  }
  function finish() {
    if (!name.trim()) return;
    add(name.trim());
    cancel();
  }
  if (!adding)
    return (
      <Button
        ref={trigger}
        variant="outline"
        size="sm"
        onClick={() => {
          setAdding(true);
          requestAnimationFrame(() => input.current?.focus());
        }}
      >
        <Plus size={14} />
        {t.addOption}
      </Button>
    );
  return (
    <div className="pv-toolbar">
      <input
        ref={input}
        list={id}
        className="st-field"
        value={name}
        aria-label={t.optionName}
        placeholder={t.optionName}
        autoComplete="off"
        onChange={(event) => setName(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            cancel();
          }
          if (event.key === "Enter") {
            event.preventDefault();
            finish();
          }
        }}
      />
      <datalist id={id}>
        {options.map(({ key }) => (
          <option key={key} value={key} />
        ))}
      </datalist>
      <Button variant="outline" size="sm" disabled={!name.trim()} onClick={finish}>
        {t.addItem}
      </Button>
      <IconButton aria-label={t.cancel} onClick={cancel}>
        <X size={15} />
      </IconButton>
    </div>
  );
}

export function Compatibility({
  schema,
  draft,
  change,
  inherited = {},
}: {
  schema: CompatFieldInfo[];
  draft: CompatDraft;
  change: (draft: CompatDraft) => void;
  inherited?: Record<string, unknown>;
}) {
  const t = useLabels();
  const keys = Object.keys(draft);
  const suggestions = schema.filter((field) => !Object.hasOwn(draft, field.key));
  return (
    <details className="pv-details">
      <summary>
        {t.compat}
        {keys.length > 0 && ` · ${keys.length}`}
      </summary>
      {Object.entries(inherited)
        .filter(([key]) => !Object.hasOwn(draft, key))
        .map(([key, value]) => (
          <div className="pv-inherited st-note" key={key}>
            <code>
              {key} · {JSON.stringify(value)}
            </code>
            <span>{t.inherited}</span>
          </div>
        ))}
      {Object.entries(draft).map(([key, item]) => {
        const field = schema.find((field) => field.key === key);
        const kind = field?.kind ?? "json";
        const value = item.text ?? compatText(kind, item.value);
        const props = { value, "aria-label": key, className: "st-field" };
        const update = (text: string) => change({ ...draft, [key]: { text } });
        return (
          <div className="pv-option" key={key}>
            <code title={field?.note}>{key}</code>
            {kind === "boolean" || kind === "enum" ? (
              <select {...props} onChange={(event) => update(event.currentTarget.value)}>
                {!value && <option value="">—</option>}
                {[
                  ...new Set([
                    ...(kind === "boolean" ? ["true", "false"] : (field?.options ?? [])),
                    value,
                  ]),
                ]
                  .filter(Boolean)
                  .map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
              </select>
            ) : kind === "number" ? (
              <input
                {...props}
                inputMode="decimal"
                onChange={(event) => update(event.currentTarget.value)}
              />
            ) : (
              <textarea
                {...props}
                rows={2}
                placeholder={kind === "stringMap" ? "key=value" : "{}"}
                spellCheck={false}
                onChange={(event) => update(event.currentTarget.value)}
              />
            )}
            <IconButton
              aria-label={`${t.remove} · ${key}`}
              onClick={() => {
                const next = { ...draft };
                delete next[key];
                change(next);
              }}
            >
              <X size={15} />
            </IconButton>
          </div>
        );
      })}
      <OptionPicker
        options={suggestions}
        add={(key) => {
          if (Object.hasOwn(draft, key)) return;
          const kind = suggestions.find((field) => field.key === key)?.kind ?? "json";
          const text = Object.hasOwn(inherited, key)
            ? compatText(kind, inherited[key])
            : kind === "boolean"
              ? "false"
              : "";
          change({ ...draft, [key]: { text } });
        }}
      />
    </details>
  );
}
