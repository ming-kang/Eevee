import { EditIcon } from "@earendil-works/elanor-icons-react";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";

export function InlineRename({
  value,
  disabled = false,
  className = "",
  inputClassName = "",
  ariaLabel,
  editHint,
  onSave,
}: {
  readonly value: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly inputClassName?: string;
  readonly ariaLabel: string;
  readonly editHint?: string;
  readonly onSave: (next: string) => Promise<boolean> | boolean | Promise<void> | void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const ignoreBlurRef = useRef(false);

  useEffect(() => {
    if (!editing) {
      setDraft(value);
    }
  }, [value, editing]);

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);

  const startEdit = useCallback(() => {
    if (disabled || saving) return;
    setDraft(value);
    setEditing(true);
  }, [disabled, saving, value]);

  const cancel = useCallback(() => {
    ignoreBlurRef.current = true;
    setDraft(value);
    setEditing(false);
  }, [value]);

  const commit = useCallback(async () => {
    if (!editing || saving) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === value.trim()) {
      setDraft(value);
      setEditing(false);
      return;
    }
    setSaving(true);
    try {
      const result = await onSave(trimmed);
      if (result === false) {
        setDraft(value);
      }
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }, [draft, editing, onSave, saving, value]);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      ignoreBlurRef.current = true;
      void commit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        type="text"
        className={`ev-inline-rename-input${inputClassName ? ` ${inputClassName}` : ""}`}
        value={draft}
        disabled={saving}
        aria-label={ariaLabel}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          if (ignoreBlurRef.current) {
            ignoreBlurRef.current = false;
            return;
          }
          void commit();
        }}
      />
    );
  }

  if (disabled) {
    return <h1 className={`ev-page-title${className ? ` ${className}` : ""}`}>{value}</h1>;
  }

  return (
    <button
      type="button"
      className={`ev-inline-rename-btn${className ? ` ${className}` : ""}`}
      title={editHint}
      aria-label={ariaLabel}
      onClick={startEdit}
    >
      <span className="ev-inline-rename-text">{value}</span>
      <EditIcon width={13} height={13} className="ev-inline-rename-icon" aria-hidden="true" />
    </button>
  );
}
