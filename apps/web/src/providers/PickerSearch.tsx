import type { KeyboardEvent, RefObject } from "react";

export function movePickerFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.nativeEvent.isComposing || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
  const origin = event.currentTarget;
  const list = origin
    .closest("dialog")
    ?.querySelectorAll<HTMLElement>(".pv-find input,.pv-option-row");
  if (!list?.length) return;
  event.preventDefault();
  const index = Array.from(list).indexOf(origin);
  list[(index + (event.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
}

export function PickerSearch({
  input,
  label,
  query,
  change,
  submit,
}: {
  input: RefObject<HTMLInputElement | null>;
  label: string;
  query: string;
  change: (s: string) => void;
  submit: () => void;
}) {
  return (
    <div className="pv-find">
      <input
        className="st-field"
        ref={input}
        type="search"
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => change(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape" && query) {
            event.preventDefault();
            change("");
          }
          if (event.key === "Enter") {
            event.preventDefault();
            submit();
          }
          movePickerFocus(event);
        }}
      />
    </div>
  );
}
