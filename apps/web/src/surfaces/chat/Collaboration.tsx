import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { formatHash, type RouteTarget } from "../../route.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { DisclosureArrow } from "../../ui/DisclosureArrow.tsx";
import { taskStatusLabel } from "../../ui/index.ts";
import { collaboration, forSession, returnPoint } from "./collaboration-model.ts";
import { type Context, taskTarget } from "./context.tsx";
import { labels } from "./labels.ts";
import type { Step, TaskStep } from "./timeline.ts";
import "./collaboration.css";

function Destination({
  context,
  target,
  origin,
  className,
  title,
  children,
}: {
  context: Context;
  target: RouteTarget;
  origin: string;
  className: string;
  title: string;
  children: ReactNode;
}) {
  const route = useProjectRoute();
  const ref = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    if (
      forSession(context, history.state?.chatReturn)?.origin !== origin ||
      route.projectId !== context.projectId
    )
      return;
    ref.current?.focus({ preventScroll: true });
    const { chatReturn: _, ...state } = history.state;
    history.replaceState(state, "");
  }, [context, origin, route]);
  const href = formatHash(target);
  return (
    <a
      ref={ref}
      className={className}
      href={href}
      title={title}
      onClick={(event) => {
        if (
          event.button ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.shiftKey ||
          event.defaultPrevented ||
          href === location.hash
        )
          return;
        event.preventDefault();
        const scroller = event.currentTarget.closest(".ct-scroll");
        const expanded = Array.from(
          scroller?.querySelectorAll<HTMLElement>("[data-expanded-fold]") ?? [],
          (node) => node.dataset.expandedFold ?? "",
        );
        const chatReturn = returnPoint(context, origin, expanded);
        history.replaceState({ ...history.state, chatReturn }, "");
        navigate(target);
      }}
    >
      {children}
    </a>
  );
}

export function TaskAlert({ item, context }: { item: TaskStep; context: Context }) {
  const locale = useLocale();
  const t = labels[locale];
  const { taskId, status, exitCode } = item.task;
  return (
    <Destination
      context={context}
      className="ct-task-alert"
      origin={item.key}
      target={taskTarget(context, taskId)}
      title={t.log}
    >
      {taskId} · {taskStatusLabel(status === "completed" ? "failed" : status, locale)}
      {exitCode ? ` · ${t.exit} ${exitCode}` : ""}
    </Destination>
  );
}

export function Collaboration({
  steps,
  context,
  rowKey,
}: {
  steps: readonly Step[];
  context: Context;
  rowKey: string;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const [open, setOpen] = useState(() =>
    Boolean(forSession(context, history.state?.chatReturn)?.expanded.includes(rowKey)),
  );
  const items = collaboration(steps);
  if (!items.length) return null;
  const failed = items.some((item) => item.issue === "failed");
  const stopped = items.some((item) => item.issue === "stopped");
  return (
    <div className="ct-collaboration ct-fold" data-expanded-fold={open ? rowKey : undefined}>
      <button
        type="button"
        className="ct-collaboration-toggle ct-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <DisclosureArrow />
        {t.collaboration(items.length)}
        {failed && <span className="ct-failed">· {t.failed}</span>}
        {stopped && <span>· {t.stopped}</span>}
      </button>
      {open && (
        <div className="ct-fold-body">
          {items.map(({ ticketId, workerId, title, from, issue, text, report, answerEntryId }) => {
            const target = {
              projectId: context.projectId,
              view: "ticket" as const,
              ticketId,
              workerId,
              entry: answerEntryId?.toString(),
            };
            const preview = [
              text &&
                (from === "router" ? pickLabel(locale, `发出：${text}`, `Sent: ${text}`) : text),
              report && pickLabel(locale, `收到：${report}`, `Received: ${report}`),
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <Destination
                context={context}
                className="ct-exchange"
                key={`${ticketId}:${workerId}`}
                target={target}
                origin={`${rowKey}/${workerId}`}
                title={[
                  answerEntryId ? t.originalAnswer : t.openWorkerChat,
                  ticketId,
                  title,
                  preview,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              >
                <span>{workerId}</span>
                {(issue === "failed" || issue === "stopped") && (
                  <span className={issue === "failed" ? "ct-failed" : undefined}>{t[issue]}</span>
                )}
                {title && <span className="ct-exchange-title">{title}</span>}
                {preview && <span className="ct-exchange-body">{preview}</span>}
              </Destination>
            );
          })}
        </div>
      )}
    </div>
  );
}
