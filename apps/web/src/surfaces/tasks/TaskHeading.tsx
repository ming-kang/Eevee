import type { AgentRef, TicketId } from "@eevee/protocol";
import { ChevronDown, RefreshCw, Search, X } from "lucide-react";
import { useRef } from "react";
import { useLocale } from "../../i18n.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { Button, IconButton, SegmentedControl } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import type { TaskFilter } from "./task-view.ts";

export type Filters = { filter: TaskFilter; query: string };
type HeadingProps = { refresh: () => void; loading: boolean } & (
  | { ticketId: TicketId }
  | {
      owner: AgentRef;
      count: number;
      capped: boolean;
      filters: Filters;
      onChange: (next: Filters) => void;
      onLocate: () => void;
    }
);

export function TaskHeading(props: HeadingProps) {
  const route = useProjectRoute();
  const t = labels[useLocale()];
  const input = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = "owner" in props ? props : undefined;
  const owner = list?.owner;
  const query = list?.filters.query ?? "";
  function changeQuery(query: string) {
    if (list) list.onChange({ ...list.filters, query });
  }
  function clear() {
    if (query) {
      changeQuery("");
      input.current?.focus();
    } else {
      input.current?.blur();
      heading.current?.focus({ preventScroll: true });
    }
  }
  return (
    <header className="tk-sheet tk-toolbar" data-query={!!query}>
      <div className="tk-heading">
        <h1 ref={heading} tabIndex={-1}>
          {t.title}
        </h1>
        {"ticketId" in props && <span className="tk-id">{props.ticketId}</span>}
        {owner?.kind === "worker" && (
          <Button
            size="sm"
            title={`${t.chooseWorker} · ${owner.ticketId} / ${owner.workerId}`}
            onClick={() => navigate({ ...route, workerId: undefined, taskId: undefined })}
          >
            <span>{owner.workerId}</span>
            <ChevronDown size={13} />
          </Button>
        )}
      </div>
      {list && (
        <div className="tk-search" title={list.capped ? t.range : t.search}>
          <Search size={15} aria-hidden="true" />
          <input
            ref={input}
            aria-label={t.search}
            placeholder={t.search}
            value={query}
            onChange={(event) => changeQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.preventDefault();
                clear();
              } else if (event.key === "Enter") {
                event.preventDefault();
                list.onLocate();
              }
            }}
          />
          {query && (
            <IconButton size="sm" aria-label={t.clear} onClick={clear}>
              <X size={14} />
            </IconButton>
          )}
        </div>
      )}
      <IconButton
        className="tk-refresh"
        size="sm"
        aria-label={t.refresh}
        loading={props.loading}
        onClick={props.refresh}
      >
        <RefreshCw size={15} />
      </IconButton>
      {list && (
        <SegmentedControl<TaskFilter>
          semantics="group"
          label={t.filter}
          value={list.filters.filter}
          options={[
            { value: "all", label: list.capped ? t.window : t.all },
            { value: "active", label: t.running, count: list.count || undefined },
            { value: "failed", label: t.failed },
          ]}
          onChange={(filter) => list.onChange({ ...list.filters, filter })}
        />
      )}
    </header>
  );
}
