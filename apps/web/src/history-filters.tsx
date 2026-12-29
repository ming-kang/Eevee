import type { ProjectId, TreeQuery } from "@eevee/protocol";
import { Check, ListFilter, Search, X } from "lucide-react";
import { type RefObject, useId, useLayoutEffect } from "react";
import { HistoryDateFilter } from "./conversation-date.tsx";
import { type HistoryFilters, requiresFullRecord, searchQuery } from "./history-tree-core.ts";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";

const sourceLabels = {
  user: "My messages",
  assistant: "Router",
  worker: "Worker",
  tool: "Tool calls",
  compaction: "Conversation summary",
} as const;
const sources = ["user", "assistant", "worker", "tool", "compaction"] as const;
const scopeLabels = { dialogue: "Conversation", all: "All records" } as const;

type FilterProps = {
  filters: HistoryFilters;
  change: (next: HistoryFilters) => void;
};

export type InputState = "idle" | "focused" | "composing";

export function HistorySearch({
  projectId,
  query,
  filters,
  change,
  search,
  text,
  setText,
  setInputState,
  clearSearch,
}: FilterProps & {
  projectId: ProjectId;
  query: TreeQuery;
  search: RefObject<HTMLInputElement | null>;
  text: string;
  setText: (text: string) => void;
  setInputState: (next: InputState) => void;
  clearSearch: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="history-head">
      <div className="history-search-row">
        <div className="history-search">
          <Search aria-hidden="true" />
          <input
            ref={search}
            type="search"
            maxLength={256}
            placeholder={t("Search history")}
            aria-label={t("Search history")}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onFocus={() => setInputState("focused")}
            onBlur={() => setInputState("idle")}
            onCompositionStart={() => setInputState("composing")}
            onCompositionEnd={() => setInputState("focused")}
          />
          {text && (
            <button
              type="button"
              className="icon history-search-clear"
              aria-label={t("Clear search")}
              title={t("Clear search")}
              onClick={clearSearch}
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        <HistoryDateFilter
          projectId={projectId}
          date={filters.date}
          filter={query}
          onChange={(date) => change({ ...filters, date })}
        />
        <HistoryFilterMenu filters={filters} change={change} />
      </div>
      <HistoryScope filters={filters} change={change} />
      <HistoryConditions filters={filters} change={change} />
    </div>
  );
}

function HistoryScope({ filters, change }: FilterProps) {
  const { t } = useI18n();
  const mode = searchQuery(filters).mode;
  return (
    <fieldset className="history-scope" aria-label={t("Search scope")}>
      <div className="segments">
        {(["dialogue", "all"] as const).map((value) => (
          <button
            type="button"
            key={value}
            className="tab"
            aria-pressed={mode === value}
            onClick={() =>
              change({
                ...filters,
                mode: value,
                source:
                  value === "dialogue" && requiresFullRecord(filters.source)
                    ? undefined
                    : filters.source,
              })
            }
          >
            {t(scopeLabels[value])}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

function HistoryFilterMenu({ filters, change }: FilterProps) {
  const { t } = useI18n();
  const id = useId();
  const { open, setOpen, trigger, popover, position } = usePickerPopover("down", 278, 0, "end");
  useLayoutEffect(() => {
    if (open) popover.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [open, popover]);

  return (
    <>
      <button
        type="button"
        className="icon history-filter-trigger"
        ref={trigger}
        aria-label={t("Filter history")}
        title={t("Filter history")}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
      >
        <ListFilter aria-hidden="true" />
      </button>
      {open && (
        <div
          id={id}
          ref={popover}
          role="dialog"
          popover="manual"
          style={position}
          aria-label={t("Filter history")}
          className="picker-surface picker-popover history-filter-menu"
        >
          <fieldset>
            <legend>{t("History source")}</legend>
            <div className="history-sources">
              {[undefined, ...sources].map((source) => (
                <button
                  key={source ?? "all"}
                  type="button"
                  aria-pressed={filters.source === source}
                  onClick={() => change({ ...filters, source })}
                >
                  {t(source ? sourceLabels[source] : "All")}
                </button>
              ))}
            </div>
          </fieldset>
          <button
            className="history-only-marked"
            type="button"
            aria-pressed={!!filters.marked}
            onClick={() => change({ ...filters, marked: !filters.marked })}
          >
            <span aria-hidden="true">{filters.marked && <Check />}</span>
            {t("Marked")}
          </button>
        </div>
      )}
    </>
  );
}

function HistoryConditions({ filters, change }: FilterProps) {
  const { t } = useI18n();
  const conditions = {
    date: filters.date,
    source: filters.source && t(sourceLabels[filters.source]),
    marked: filters.marked ? t("Marked") : undefined,
  };
  if (!Object.values(conditions).some(Boolean)) return null;
  return (
    <div className="history-conditions">
      {Object.entries(conditions).map(
        ([name, label]) =>
          label && (
            <button
              key={name}
              type="button"
              aria-label={
                name === "date" ? t("Clear date filter") : t("Remove {name}", { name: label })
              }
              onClick={() => change({ ...filters, [name]: undefined })}
            >
              {label}
              <X aria-hidden="true" />
            </button>
          ),
      )}
    </div>
  );
}
