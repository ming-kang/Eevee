import { Bookmark, Search, SlidersHorizontal, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { entryNumber } from "../../lib/annotation-route.ts";
import type { ProjectRoute } from "../../route.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { Button, IconButton, SegmentedControl } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { Calendar } from "./Calendar.tsx";
import { type Filters, filtersFor } from "./history.ts";
import { useLabels } from "./labels.ts";
import { Results } from "./Results.tsx";
import "./history.css";

type Change = Pick<ProjectRoute, "mode" | "source" | "date" | "marked" | "q" | "jump">;

function FilterMenu({ filters, change }: { filters: Filters; change: (next: Change) => void }) {
  const t = useLabels();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLFieldSetElement>(null);
  const { mode, source } = filters;
  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    root.current
      ?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
      ?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function choose(next: Change) {
    close();
    change(next);
  }
  return (
    <fieldset
      ref={root}
      className="hs-filter-menu"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}
    >
      <IconButton
        ref={trigger}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={t.filters}
        className={mode !== "messages" || source ? "hs-filtered" : ""}
        onClick={() => setOpen(!open)}
      >
        <SlidersHorizontal size={16} />
      </IconButton>
      {open && (
        <div className="hs-options ui-popover" role="dialog" aria-label={t.filters}>
          <span>{t.scope}</span>
          <SegmentedControl
            label={t.scope}
            value={mode}
            options={[
              { value: "messages", label: t.dialogue },
              { value: "images", label: t.gallery },
              { value: "all", label: t.sources.tool },
            ]}
            onChange={(mode) =>
              choose(
                mode === "all"
                  ? { mode, source: "tool", marked: undefined }
                  : { mode, source: source === "tool" ? undefined : source },
              )
            }
          />
          <span>{t.source}</span>
          <SegmentedControl
            label={t.source}
            value={source === "tool" ? "" : (source ?? "")}
            options={[
              { value: "", label: t.anySource },
              { value: "user", label: t.sources.user },
              { value: "assistant", label: t.sources.assistant },
            ]}
            onChange={(value) =>
              choose(
                source === "tool" && !value
                  ? {}
                  : { source: value || undefined, mode: mode === "images" ? mode : "messages" },
              )
            }
          />
        </div>
      )}
    </fieldset>
  );
}

export function HistorySurface({ active }: SurfaceProps) {
  const route = useProjectRoute();
  const { projectId, q } = route;
  const entry = route.panel === "chat" ? undefined : entryNumber(route.entry);
  const filters = filtersFor(route);
  const { mode, source, date, marked } = filters;
  const t = useLabels();
  const input = useRef<HTMLInputElement>(null);
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [composing, setComposing] = useState(false);
  const [jumpVersion, setJumpVersion] = useState(0);
  const searchLabel =
    source === "tool" ? t.searchTool : mode === "images" ? t.searchImages : t.search;
  function change(params: Change, replace = false) {
    navigate(
      { ...route, panel: undefined, entry: undefined, jump: undefined, ...params },
      { replace },
    );
  }
  function clear() {
    change({ q: undefined }, true);
    input.current?.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (
      entry ||
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      composing ||
      event.keyCode === 229 ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    )
      return;
    const target = event.target;
    if (
      !(target instanceof HTMLElement) ||
      (target !== input.current && !target.matches("[data-hs-result]"))
    )
      return;
    if (event.key === "Escape" && target === input.current && q && !event.repeat) {
      event.preventDefault();
      clear();
      return;
    }
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-hs-result]"),
    );
    if (event.key === "Enter" && target === input.current && rows[0]) {
      event.preventDefault();
      rows[0].click();
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const index = target instanceof HTMLButtonElement ? rows.indexOf(target) : -1;
    const next =
      event.key === "ArrowDown"
        ? Math.min(index + 1, rows.length - 1)
        : index < 0
          ? rows.length - 1
          : index - 1;
    const button = next < 0 ? input.current : rows[next];
    if (!button) return;
    event.preventDefault();
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest" });
  }
  const chips: { label: string; clear: Change }[] = [];
  if (mode === "images") chips.push({ label: t.gallery, clear: { mode: "messages" } });
  if (source)
    chips.push({
      label: t.sources[source],
      clear: { source: undefined, mode: source === "tool" ? "messages" : mode },
    });
  if (marked) chips.push({ label: t.marked, clear: { marked: undefined } });
  if (date) chips.push({ label: date, clear: { date: undefined } });
  return (
    <section className="hs-surface" aria-label={t.title} onKeyDown={keyDown}>
      <header hidden={!!entry} className="hs-sheet hs-head">
        <div className="hs-filters">
          <div className="hs-find">
            <Search size={15} aria-hidden="true" />
            <input
              ref={input}
              type="search"
              data-history-search=""
              autoComplete="off"
              spellCheck={false}
              aria-label={searchLabel}
              placeholder={searchLabel}
              maxLength={256}
              value={q ?? ""}
              onChange={(event) => change({ q: event.target.value || undefined }, true)}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
            />
            <div ref={setSlot} className="hs-update-slot" />
            {q && (
              <IconButton size="sm" className="hs-clear" aria-label={t.clear} onClick={clear}>
                <X size={14} />
              </IconButton>
            )}
          </div>
          {active && !entry && (
            <Calendar
              projectId={projectId}
              filters={filters}
              select={(date, id) => {
                if (id) setJumpVersion((n) => n + 1);
                change({ date, jump: id ? String(id) : undefined });
              }}
            />
          )}
          <Button
            className="hs-marked"
            aria-label={t.marked}
            title={t.marked}
            aria-pressed={!!marked}
            onClick={() =>
              change({
                marked: marked ? undefined : "1",
                mode: source === "tool" ? "messages" : mode,
                source: source === "tool" ? undefined : source,
              })
            }
          >
            <Bookmark size={15} />
            <span>{t.marked}</span>
          </Button>
          {active && !entry && <FilterMenu filters={filters} change={change} />}
        </div>
        {!!chips.length && (
          <div className="hs-chips">
            {chips.map((chip) => (
              <Button size="sm" key={chip.label} onClick={() => change(chip.clear)}>
                <span>{chip.label}</span>
                <X size={12} />
              </Button>
            ))}
          </div>
        )}
      </header>
      <Results
        key={JSON.stringify([projectId, filters, route.jump, jumpVersion])}
        active={active && !composing}
        filters={filters}
        entry={entry}
        slot={slot}
        input={input}
      />
    </section>
  );
}
