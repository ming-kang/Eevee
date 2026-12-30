import type { AgentRef, ProjectId, WorkerMessageRow, WorkerMessagesQuery } from "@eevee/protocol";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { pickLabel, useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import { errorDetail } from "../lib/errors.ts";
import { previewTurns } from "../reading-rail/browse.ts";
import { ReadingRail } from "../reading-rail/ReadingRail.tsx";
import { type Choice, useRail } from "../reading-rail/use-rail.ts";
import { getRoute } from "../router-store.ts";
import { useViewport } from "../turn-rail/use-turns.ts";
import { pushToast } from "../ui/index.ts";
import { type MessageWindow, messageIndex, workerReading } from "./messages.ts";

type Props = {
  projectId: ProjectId;
  owner: Extract<AgentRef, { kind: "worker" }>;
  conversationId: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  latestEntryId?: number;
  focusedEntryId?: number;
  jumpToEntry: (id: number) => void;
};

function useWindow(
  { projectId, owner: { ticketId, workerId }, conversationId }: Props,
  requestFor: (current?: MessageWindow) => WorkerMessagesQuery | undefined,
  delay: number,
) {
  const locale = useLocale();
  const [window, save] = useState<MessageWindow>();
  const [failure, fail] = useState<{ index: number; detail: string }>();
  const [retry, again] = useState(0);
  const { entryId, index } = requestFor(window) ?? {};
  useEffect(() => {
    void retry;
    fail(undefined);
    if (entryId === undefined && index === undefined) return;
    const request = new AbortController();
    const { signal } = request;
    const timer = setTimeout(() => {
      void client.getWorkerMessages(projectId, ticketId, workerId, { entryId, index }, signal).then(
        (page) => {
          if (
            signal.aborted ||
            page.conversationId !== conversationId ||
            (index !== undefined && page.focus !== index)
          )
            return;
          save({ page, anchor: entryId });
        },
        (error) => {
          if (signal.aborted) return;
          const detail = errorDetail(error);
          if (index !== undefined) fail({ index, detail });
          else
            pushToast({
              title: pickLabel(locale, "未能读取 Worker 消息", "Couldn’t load Worker messages"),
              detail,
              tone: "error",
              action: { label: pickLabel(locale, "重试", "Retry"), run: () => again((n) => n + 1) },
            });
        },
      );
    }, delay);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [projectId, ticketId, workerId, conversationId, entryId, index, delay, retry, locale]);
  return { window, error: failure?.index === index ? failure?.detail : undefined };
}

function sender(row: WorkerMessageRow) {
  return row.kind === "instruction" ? "Router" : "Worker";
}

export function WorkerRail(props: Props) {
  const locale = useLocale();
  const { view, top } = useViewport(props.scrollRef);
  const [pin, setPin] = useState<number>();
  const landed = useRef(false);
  useLayoutEffect(() => {
    landed.current = false;
    setPin(props.focusedEntryId);
  }, [props.focusedEntryId]);
  const reading = view && workerReading(view, top, pin);
  const id = reading?.entryId;
  const visible =
    view &&
    view.height >= 160 &&
    view.width >= 280 &&
    (view.partial || view.scrollHeight > view.height + 1);
  const latest = props.latestEntryId;
  const { window } = useWindow(
    props,
    (current) => {
      if (!visible || !id) return;
      if (
        !current ||
        (latest && latest > current.page.through) ||
        (current.anchor !== id && messageIndex(current, id) === undefined)
      )
        return { entryId: id };
    },
    55,
  );
  const page = window?.page;
  const ordinal = id && messageIndex(window, id);
  const total = page?.total ?? 0;
  const height = (view?.height ?? 0) - 42;
  const compact = height < 300 || (view?.width ?? 0) < 390;
  const position =
    visible && total > 1 && reading && ordinal !== undefined
      ? { turn: ordinal, ratio: reading.ratio }
      : undefined;
  const [choice, choose] = useState<
    Choice & { route?: ReturnType<typeof getRoute>; top?: number }
  >();
  const rail = useRail(
    { total, height, compact, position },
    {
      choice,
      choose,
      pending: !!choice?.route,
      commit: (turn) => choose({ turn, route: getRoute(), top }),
    },
  );
  const { reset } = rail;
  const indices = choice ? previewTurns(rail.turn, total, compact ? 3 : 5) : [];
  const local = (i: number) => page?.rows.find((row) => row.index === i);
  const lookup = (current?: MessageWindow) => (index: number) =>
    local(index) ??
    (current?.page.firstEntryId === page?.firstEntryId
      ? current?.page.rows.find((row) => row.index === index)
      : undefined);
  const { window: preview, error } = useWindow(
    props,
    (current) => {
      if (!choice || choice.turn >= total) return;
      const row = lookup(current);
      if (choice.route ? !row(choice.turn) : indices.some((index) => !row(index)))
        return { index: choice.turn };
    },
    choice?.route ? 0 : 90,
  );
  const find = lookup(preview);
  const selected = choice && find(choice.turn);
  useLayoutEffect(() => {
    if (reading?.pinned) landed.current = true;
    else if (landed.current) {
      landed.current = false;
      setPin(undefined);
    }
  }, [reading?.pinned]);
  useLayoutEffect(() => {
    void top;
    reset();
  }, [top, reset]);
  useLayoutEffect(() => {
    if (!choice?.route) return;
    if (choice.route !== getRoute() || choice.top !== top || !position || choice.turn >= total)
      return reset();
    if (error) return choose({ turn: choice.turn });
    if (!selected || !latest || selected.entryId > latest) return;
    landed.current = false;
    setPin(selected.entryId);
    reset();
    props.jumpToEntry(selected.entryId);
  }, [choice, error, latest, position, props, reset, selected, total, top]);
  if (!position) return null;
  const waiting = error ?? pickLabel(locale, "加载中…", "Loading…");
  return (
    <ReadingRail
      className="worker-rail"
      rail={rail}
      label={pickLabel(locale, "Worker 消息", "Worker messages")}
      description={
        selected ? `${sender(selected)} · ${selected.preview}` : choice ? waiting : undefined
      }
      preview={{
        meta: selected?.at !== undefined && (
          <time>
            {new Date(selected.at).toLocaleString(locale, {
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
        ),
        rows: indices.map((index) => {
          const row = find(index);
          return { index, label: row ? sender(row) : "", text: row?.preview ?? waiting };
        }),
      }}
    />
  );
}
