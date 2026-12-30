import { isHistoryMessage, isTreeSearch, type TreeRow } from "@eevee/protocol";
import { Bookmark, BookmarkCheck, ListFilter, Search, X } from "lucide-react";
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocale } from "../../i18n.ts";
import { useScrollMemory } from "../../lib/scroll-memory.ts";
import { toolName } from "../../lib/tool-name.ts";
import type { ProjectRoute } from "../../route.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { Button, EmptyState, IconButton, MenuButton, SegmentedControl } from "../../ui/index.ts";
import { Calendar } from "./Calendar.tsx";
import { MarkedText, Notice, PageButton, Updates } from "./Content.tsx";
import {
  dayGroups,
  type Filters,
  needsAll,
  resultPairs,
  snippet,
  sources,
  termsOf,
} from "./history.ts";
import { useLabels } from "./labels.ts";
import { useTree } from "./use-tree.ts";

type Props = { active: boolean; filters: Filters; open: (row: TreeRow) => void };

function ResultList({
  active,
  filters,
  open,
  updates,
}: Props & { updates: HTMLDivElement | null }) {
  const locale = useLocale();
  const t = useLabels();
  const { projectId, panel } = useProjectRoute();
  const tree = useTree(projectId, { ...filters, limit: 40 }, active);
  const { page, scroll } = tree;
  const returning = useRef<{ key: string; top: number } | undefined>(undefined);
  const terms = termsOf(filters.query);
  const paired = filters.mode === "dialogue" && !isTreeSearch(filters);
  useScrollMemory(`history:${projectId}:${JSON.stringify(filters)}`, scroll, active && !!page);
  useLayoutEffect(() => {
    const place = returning.current;
    const container = scroll.current;
    if (!active || !container || !place || !page) return;
    returning.current = undefined;
    container.scrollTop = place.top;
    if (panel === "chat") return;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-hs-result]"));
    const target = buttons.find((button) => button.dataset.hsResult === place.key);
    (target ?? buttons[0])?.focus({ preventScroll: true });
  }, [active, panel, scroll, page]);
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const date = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const reset = () => navigate({ projectId, view: "history" });
  return (
    <>
      <div className="hs-scroll" ref={scroll}>
        <div className="hs-sheet hs-results">
          <Notice window={tree} />
          {page && !page.rows.length && !tree.request && !tree.failure && (
            <EmptyState
              title={isTreeSearch(filters) ? t.noMatches : t.empty}
              action={
                isTreeSearch(filters) && (
                  <Button onClick={reset}>
                    <span>{t.reset}</span>
                  </Button>
                )
              }
            />
          )}
          {dayGroups(page?.rows ?? []).map(({ day, rows }) => (
            <section className="hs-day" key={`${day}:${rows[0]?.entryId}`}>
              <h2>
                <time dateTime={day}>
                  {`${date.format(new Date(`${day}T12:00`))} · ${weekday.format(new Date(`${day}T12:00`))}`}
                </time>
              </h2>
              {resultPairs(rows, paired).map(({ row, prompt, key }) => {
                const role = t.sources[row.source];
                const body =
                  snippet(row, terms) || (row.imageCount ? t.images(row.imageCount) : t.attachment);
                const promptText =
                  prompt &&
                  (snippet(prompt, terms, 95) ||
                    (prompt.imageCount ? t.images(prompt.imageCount) : t.attachment));
                const rowTool = row.source === "tool" ? row.tools?.[0] : undefined;
                const title =
                  promptText ??
                  [role, row.workerId, row.ticketId, rowTool ? toolName(rowTool.name) : undefined]
                    .filter(Boolean)
                    .join(" · ");
                const marked = row.marks.length || prompt?.marks.length;
                const noteText = [...(prompt?.marks ?? []), ...row.marks].find(
                  (mark) => mark.text,
                )?.text;
                const dialogue = isHistoryMessage(row);
                return (
                  <button
                    type="button"
                    className={`hs-result${dialogue ? "" : " hs-result-compact"}${prompt ? " hs-result-pair" : ""}`}
                    key={key}
                    data-hs-result={key}
                    data-source={row.source}
                    onClick={() => {
                      returning.current = { key, top: scroll.current?.scrollTop ?? 0 };
                      open(row);
                    }}
                  >
                    {dialogue ? (
                      <span className="hs-lines">
                        {prompt && promptText && (
                          <span className="hs-line hs-line-prompt">
                            <span className="hs-role">{t.sources.user}</span>
                            <span className="hs-text">
                              <MarkedText text={promptText} terms={terms} />
                            </span>
                          </span>
                        )}
                        <span className="hs-line">
                          <span className="hs-role">{role}</span>
                          <span className="hs-text">
                            <MarkedText text={body} terms={terms} />
                          </span>
                        </span>
                        {!!noteText && (
                          <span className="hs-marknote">
                            <Bookmark size={11} aria-hidden="true" />
                            <span>
                              <MarkedText text={noteText} terms={terms} />
                            </span>
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="hs-compact-text">
                        <strong>
                          <MarkedText text={title} terms={terms} />
                        </strong>
                        {!!body && (
                          <span className="hs-compact-preview">
                            <MarkedText text={body} terms={terms} />
                          </span>
                        )}
                      </span>
                    )}
                    <span className="hs-side">
                      <time dateTime={new Date(row.at).toISOString()}>{time.format(row.at)}</time>
                      {!!marked && <Bookmark size={14} aria-label={t.marked} fill="currentColor" />}
                    </span>
                  </button>
                );
              })}
            </section>
          ))}
          <PageButton window={tree} direction="older" label={t.more} />
        </div>
      </div>
      {updates &&
        page &&
        !tree.request &&
        !tree.failure &&
        createPortal(
          <Updates
            projectId={projectId}
            active={active}
            refresh={() => {
              tree.refresh();
              scroll.current?.scrollTo(0, 0);
            }}
          />,
          updates,
        )}
    </>
  );
}

type Scope = "dialogue" | "tool" | "all";
type Change = Pick<ProjectRoute, "date" | "q" | "source" | "marked" | "mode" | "entry">;

export function Results({ active, filters, open }: Props) {
  const route = useProjectRoute();
  const { projectId, q } = route;
  const t = useLabels();
  const input = useRef<HTMLInputElement>(null);
  const [updates, setUpdates] = useState<HTMLDivElement | null>(null);
  const [composing, setComposing] = useState(false);
  const { mode, source, marked } = filters;
  const scope: Scope = source === "tool" ? "tool" : mode;
  const searchLabel = source === "tool" ? t.searchTool : t.search;
  function change(params: Change, replace = false) {
    navigate({ ...route, panel: undefined, entry: undefined, ...params }, { replace });
  }
  function clear() {
    change({ q: undefined }, true);
    input.current?.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent<HTMLElement>) {
    if (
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
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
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
  return (
    <section className="hs-stack" aria-label={t.title} onKeyDown={keyDown}>
      <header className="hs-sheet hs-head">
        <div className="hs-title">
          <h1 title={t.title}>{t.title}</h1>
          <div className="hs-update-slot" ref={setUpdates} />
          <SegmentedControl<Scope>
            label={t.scope}
            value={scope}
            options={[
              { value: "dialogue", label: t.dialogue },
              { value: "tool", label: t.sources.tool },
              { value: "all", label: t.all },
            ]}
            onChange={(next) =>
              change(
                next === "tool"
                  ? { mode: "all", source: "tool", marked: undefined }
                  : next === "dialogue"
                    ? { mode: "dialogue", source: needsAll(source) ? undefined : source }
                    : { mode: "all", source: source === "tool" ? undefined : source },
              )
            }
          />
          <Button
            className="hs-marked"
            aria-label={t.marked}
            aria-pressed={!!marked}
            onClick={() =>
              change({
                marked: marked ? undefined : "1",
                mode: !marked && needsAll(source) ? "dialogue" : mode,
                source: needsAll(source) ? undefined : source,
              })
            }
          >
            {marked ? <BookmarkCheck size={15} /> : <Bookmark size={15} />}
            <span>{t.marked}</span>
          </Button>
        </div>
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
            {q && (
              <IconButton size="sm" aria-label={t.clear} onClick={clear}>
                <X size={14} />
              </IconButton>
            )}
          </div>
          {active && (
            <Calendar
              projectId={projectId}
              filters={filters}
              select={(date, entry) =>
                change({
                  date,
                  mode: entry ? mode : route.mode,
                  entry: entry ? String(entry) : undefined,
                })
              }
            />
          )}
          <MenuButton
            className={`hs-source${source ? " hs-filtered" : ""}`}
            label={source ? `${t.source} · ${t.sources[source]}` : t.source}
            items={[
              {
                label: t.anySource,
                current: !source,
                onSelect: () =>
                  change({ source: undefined, mode: source === "tool" ? "dialogue" : mode }),
              },
              ...sources.map((item) => ({
                label: t.sources[item],
                current: item === source,
                onSelect: () =>
                  change({
                    source: item,
                    mode: needsAll(item) ? "all" : "dialogue",
                    marked: needsAll(item) ? undefined : route.marked,
                  }),
              })),
            ]}
          >
            <ListFilter size={16} />
            {source && <span>{t.sources[source]}</span>}
          </MenuButton>
        </div>
      </header>
      <ResultList
        key={JSON.stringify([projectId, filters])}
        filters={filters}
        updates={updates}
        active={active && !composing}
        open={open}
      />
    </section>
  );
}
