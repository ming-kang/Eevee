import type { CompatFieldInfo } from "@eevee/protocol";
import { Plus, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { problemText, toProblem } from "../error-messages.ts";
import { FieldError } from "../form-fields.tsx";
import { useI18n } from "../i18n.tsx";
import { Select } from "../select.tsx";
import {
  type CompatDraft,
  compatDraftKeys,
  compatFieldText,
  compatKind,
  formatCompatValue,
  parseCompatText,
  removeCompatKey,
  setCompatText,
  setCompatValue,
} from "./compat-draft.ts";

function Row({
  name,
  field,
  draft,
  overridden,
  change,
  autofocus,
}: {
  name: string;
  field: CompatFieldInfo | undefined;
  draft: CompatDraft;
  overridden: boolean;
  change: (draft: CompatDraft) => void;
  autofocus: boolean;
}) {
  const { t } = useI18n();
  const key = name;
  const kind = field?.kind ?? "json";
  const wide = kind === "stringMap" || kind === "json";
  const pending = draft.pending[key];
  const value = draft.values[key];
  let errorText: string | undefined;
  if (pending?.trim()) {
    try {
      parseCompatText(kind, pending, key);
    } catch (error) {
      errorText = problemText(toProblem(error), t);
    }
  }
  const invalid = errorText !== undefined;
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const didFocus = useRef(false);
  useEffect(() => {
    if (autofocus && !didFocus.current) {
      didFocus.current = true;
      (inputRef.current ?? areaRef.current)?.focus();
    }
  }, [autofocus]);

  const control =
    kind === "boolean" ? (
      <Select
        variant="compact"
        ariaLabel={key}
        value={String(value === true)}
        options={[
          { value: "true", label: "true" },
          { value: "false", label: "false" },
        ]}
        onChange={(next) => change(setCompatValue(draft, key, next === "true"))}
      />
    ) : kind === "enum" ? (
      <Select
        variant="compact"
        ariaLabel={key}
        value={typeof value === "string" ? value : ""}
        placeholder={t("Option value")}
        options={(field?.options ?? []).map((option) => ({ value: option, label: option }))}
        onChange={(next) => change(setCompatValue(draft, key, next))}
      />
    ) : kind === "number" ? (
      <input
        type="text"
        inputMode="decimal"
        className="compat-input"
        aria-label={key}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : undefined}
        ref={inputRef}
        value={pending ?? (value === undefined ? "" : String(value))}
        onChange={(event) => change(setCompatText(draft, key, event.target.value))}
      />
    ) : (
      <textarea
        className="compat-textarea font-mono"
        rows={2}
        aria-label={key}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : undefined}
        ref={areaRef}
        value={pending ?? compatFieldText(kind, value)}
        placeholder={kind === "stringMap" ? "key=value" : "{}"}
        onChange={(event) => change(setCompatText(draft, key, event.target.value))}
      />
    );

  return (
    <div className="compat-row" data-wide={wide || undefined}>
      <div className="compat-key">
        <span className="truncate font-mono" title={field?.note ?? key}>
          {key}
        </span>
        {overridden && <span className="status">{t("Override")}</span>}
      </div>
      {wide ? (
        <>
          <button
            type="button"
            className="icon compat-remove"
            aria-label={t("Remove {key}", { key })}
            title={t("Remove {key}", { key })}
            onClick={() => change(removeCompatKey(draft, key))}
          >
            <X />
          </button>
          {control}
        </>
      ) : (
        <>
          {control}
          <button
            type="button"
            className="icon compat-remove"
            aria-label={t("Remove {key}", { key })}
            title={t("Remove {key}", { key })}
            onClick={() => change(removeCompatKey(draft, key))}
          >
            <X />
          </button>
        </>
      )}
      <FieldError id={errorId} message={errorText} />
    </div>
  );
}

export function CompatEditor({
  compatFields,
  draft,
  change,
  inherited,
  disabled,
}: {
  compatFields: readonly CompatFieldInfo[];
  draft: CompatDraft;
  change: (draft: CompatDraft) => void;
  inherited?: Readonly<Record<string, unknown>>;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const uid = useId();
  const [adding, setAdding] = useState(false);
  const [addKey, setAddKey] = useState("");
  const [focusKey, setFocusKey] = useState<string>();
  const addRef = useRef<HTMLInputElement>(null);

  const keys = compatDraftKeys(draft);
  const inheritedRows = Object.entries(inherited ?? {}).filter(([key]) => !keys.includes(key));
  const suggestions = compatFields.filter((field) => !keys.includes(field.key));

  function commitAdd(raw: string) {
    const key = raw.trim();
    if (!key || keys.includes(key)) return;
    const kind = compatKind(compatFields, key);
    change(kind === "boolean" ? setCompatValue(draft, key, false) : setCompatText(draft, key, ""));
    setAdding(false);
    setAddKey("");
    setFocusKey(key);
  }

  return (
    <fieldset className="compat-editor" disabled={disabled}>
      <div className="compat-head">
        <span className="field-label">{t("Compatibility options")}</span>
        <button
          type="button"
          className="button"
          onClick={() => {
            setAdding(true);
            requestAnimationFrame(() => addRef.current?.focus());
          }}
        >
          <Plus /> {t("Add option")}
        </button>
      </div>
      {inheritedRows.map(([key, value]) => (
        <div className="compat-row compat-inherited" key={`inherited-${key}`}>
          <div className="compat-key">
            <span className="truncate font-mono" title={key}>
              {key}
            </span>
          </div>
          <span className="truncate font-mono text-muted">{formatCompatValue(value)}</span>
          <span className="status">{t("Inherited")}</span>
        </div>
      ))}
      {keys.map((key) => (
        <Row
          key={key}
          name={key}
          field={compatFields.find((field) => field.key === key)}
          draft={draft}
          overridden={inherited !== undefined && key in inherited}
          change={change}
          autofocus={focusKey === key}
        />
      ))}
      {adding && (
        <div className="compat-row">
          <input
            ref={addRef}
            className="compat-key-input col-span-2 font-mono"
            list={`${uid}-compat-keys`}
            placeholder={t("Option name")}
            aria-label={t("Option name")}
            value={addKey}
            onChange={(event) => {
              const next = event.target.value;
              setAddKey(next);
              if (suggestions.some((field) => field.key === next.trim())) commitAdd(next);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitAdd(addKey);
              } else if (event.key === "Escape") {
                setAdding(false);
                setAddKey("");
              }
            }}
            onBlur={() => {
              setAdding(false);
              setAddKey("");
            }}
          />
          <datalist id={`${uid}-compat-keys`}>
            {suggestions.map((field) => (
              <option key={field.key} value={field.key} />
            ))}
          </datalist>
          <button
            type="button"
            className="icon compat-remove"
            aria-label={t("Cancel")}
            title={t("Cancel")}
            onClick={() => {
              setAdding(false);
              setAddKey("");
            }}
          >
            <X />
          </button>
        </div>
      )}
    </fieldset>
  );
}
