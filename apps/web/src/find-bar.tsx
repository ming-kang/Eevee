import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import type { Ref } from "react";
import { useI18n } from "./i18n.tsx";

export function FindBar({
  input,
  name,
  label,
  placeholder = label,
  query,
  change,
  current,
  count,
  move,
  close,
}: {
  input: Ref<HTMLInputElement>;
  name: string;
  label: string;
  placeholder?: string;
  query: string;
  change: (query: string) => void;
  current: number;
  count: number;
  move: (direction: 1 | -1) => void;
  close: () => void;
}) {
  const { t } = useI18n();
  return (
    <search
      className="transcript-find"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          move(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <Search aria-hidden="true" />
      <input
        ref={input}
        type="search"
        name={name}
        aria-label={label}
        placeholder={placeholder}
        value={query}
        onChange={(event) => change(event.target.value)}
      />
      <span aria-live="polite">{query.trim() ? `${count ? current + 1 : 0} / ${count}` : ""}</span>
      <button
        className="transcript-action"
        type="button"
        aria-label={t("Previous match")}
        disabled={!count}
        onClick={() => move(-1)}
      >
        <ChevronUp />
      </button>
      <button
        className="transcript-action"
        type="button"
        aria-label={t("Next match")}
        disabled={!count}
        onClick={() => move(1)}
      >
        <ChevronDown />
      </button>
      <button
        className="transcript-action"
        type="button"
        aria-label={t("Close find")}
        onClick={close}
      >
        <X />
      </button>
    </search>
  );
}
