import type { AgentRef, BackgroundTaskId } from "@eevee/protocol";
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ListFilter,
  Maximize2,
  Search,
  X,
} from "lucide-react";
import { type ReactNode, useRef } from "react";
import { useLocale } from "../../i18n.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { Button, IconButton, TaskStatusIcon, taskStatusLabel } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { reasons, type TaskFilter, taskLookupId } from "./task-view.ts";

export type Filters = { finished: boolean; reason: TaskFilter; query: string };
export type Popup = { close: () => void; expand: () => void };

export function WindowActions({ popup }: { popup?: Popup }) {
  const t = labels[useLocale()];
  if (!popup) return null;
  return (
    <>
      <IconButton size="sm" aria-label={t.viewAll} onClick={popup.expand}>
        <Maximize2 size={15} />
      </IconButton>
      <IconButton size="sm" aria-label={t.close} onClick={popup.close}>
        <X size={16} />
      </IconButton>
    </>
  );
}

export function DetailHeading({
  id,
  back,
  popup,
  children,
}: {
  id: BackgroundTaskId;
  back: () => void;
  popup?: Popup;
  children?: ReactNode;
}) {
  const t = labels[useLocale()];
  return (
    <header className="tk-toolbar">
      <IconButton className="tk-back" size="sm" aria-label={t.back} onClick={back}>
        <ArrowLeft size={17} />
      </IconButton>
      <span className="tk-id" title={id}>
        {id}
      </span>
      {children}
      <WindowActions popup={popup} />
    </header>
  );
}

export function WorkerLink({ owner, choose }: { owner: AgentRef; choose?: boolean }) {
  const t = labels[useLocale()];
  const { projectId } = useProjectRoute();
  if (owner.kind !== "worker") return null;
  const Icon = choose ? ChevronDown : ArrowUpRight;
  return (
    <Button
      className="tk-worker"
      size="sm"
      title={choose ? owner.ticketId : t.openWorker(owner.workerId)}
      onClick={() =>
        navigate({
          projectId,
          ticketId: owner.ticketId,
          ...(choose ? { view: "tasks" } : { view: "ticket", workerId: owner.workerId }),
        })
      }
    >
      <span>{owner.workerId}</span>
      <Icon size={13} />
    </Button>
  );
}

type Props = {
  filters: Filters;
  owner?: AgentRef;
  popup?: Popup;
  change: (filters: Filters) => void;
  open: (id: BackgroundTaskId) => void;
};

export function TaskHeading({ filters, owner, popup, change, open }: Props) {
  const locale = useLocale();
  const t = labels[locale];
  const { finished, reason, query } = filters;
  const input = useRef<HTMLInputElement>(null);
  const lookup = taskLookupId(query);
  function clear() {
    change({ ...filters, query: "" });
    input.current?.focus();
  }
  return (
    <>
      <header className="tk-toolbar">
        <div className="tk-tabs">
          <button
            type="button"
            aria-pressed={!finished}
            onClick={() => change({ ...filters, finished: false })}
          >
            {t.active}
          </button>
          <button
            type="button"
            aria-pressed={finished}
            onClick={() => change({ ...filters, finished: true })}
          >
            {t.finished}
          </button>
        </div>
        {finished && (
          <div
            className="tk-reason"
            title={reason === "all" ? t.reason : taskStatusLabel(reason, locale)}
          >
            {reason === "all" ? (
              <ListFilter size={16} />
            ) : (
              <>
                <TaskStatusIcon status={reason} />
                <span>{taskStatusLabel(reason, locale)}</span>
              </>
            )}
            <ChevronDown size={12} />
            <select
              aria-label={t.reason}
              value={reason}
              onChange={(event) =>
                change({ ...filters, reason: event.currentTarget.value as TaskFilter })
              }
            >
              <option value="all">{t.all}</option>
              {reasons.map((item) => (
                <option key={item} value={item}>
                  {taskStatusLabel(item, locale)}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="tk-spacer" />
        {!popup && owner && <WorkerLink owner={owner} choose />}
        <IconButton
          size="sm"
          aria-label={t.search}
          aria-pressed={!!query}
          onClick={() => input.current?.focus()}
        >
          <Search size={16} />
        </IconButton>
        <WindowActions popup={popup} />
      </header>
      <div className="tk-search" data-query={!!query}>
        <Search size={15} aria-hidden="true" />
        <input
          ref={input}
          aria-label={t.search}
          placeholder={t.search}
          value={query}
          onChange={(event) => change({ ...filters, query: event.currentTarget.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              if (query) clear();
              else input.current?.blur();
            }
            if (event.key === "Enter" && lookup) {
              event.preventDefault();
              open(lookup);
            }
          }}
        />
        {lookup && (
          <IconButton size="sm" aria-label={t.lookup(lookup)} onClick={() => open(lookup)}>
            <ArrowUpRight size={15} />
          </IconButton>
        )}
        {query && (
          <IconButton size="sm" aria-label={t.clear} onClick={clear}>
            <X size={15} />
          </IconButton>
        )}
      </div>
    </>
  );
}
