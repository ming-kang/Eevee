import { Check, ListFilter, X } from "lucide-react";
import { useId, useLayoutEffect } from "react";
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
const scopeLabels = { dialogue: "Dialogue only", all: "Full record" } as const;

type FilterProps = {
  filters: HistoryFilters;
  change: (next: HistoryFilters) => void;
};

export function HistoryFilterMenu({ filters, change }: FilterProps) {
  const { t } = useI18n();
  const id = useId();
  const { open, setOpen, trigger, popover, position } = usePickerPopover("down", 278, 0, "end");
  const mode = searchQuery(filters).mode;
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
          <fieldset aria-label={t("Search scope")}>
            <legend>{t("Search scope")}</legend>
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
          <fieldset>
            <legend>{t("History source")}</legend>
            <div className="history-sources">
              {[undefined, ...sources].map((source) => (
                <button
                  key={source ?? "all"}
                  type="button"
                  aria-pressed={filters.source === source}
                  onClick={() =>
                    change({
                      ...filters,
                      source,
                      mode: requiresFullRecord(source) ? undefined : filters.mode,
                    })
                  }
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

export function HistoryConditions({ filters, change }: FilterProps) {
  const { t } = useI18n();
  const conditions = {
    mode:
      filters.mode && !requiresFullRecord(filters.source)
        ? t(scopeLabels[filters.mode])
        : undefined,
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
              aria-label={t("Remove {name}", { name: label })}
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
