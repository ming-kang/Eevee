import { useLocale } from "../../i18n.ts";
import { formatHash } from "../../route.ts";
import { collaboration } from "./collaboration-model.ts";
import type { Context } from "./context.tsx";
import { labels } from "./labels.ts";
import type { Step } from "./timeline.ts";
import "./collaboration.css";

export function Collaboration({ steps, context }: { steps: readonly Step[]; context: Context }) {
  const t = labels[useLocale()];
  const items = collaboration(steps);
  if (!items.length) return null;
  return (
    <div className="ct-collaboration">
      {items.map(({ ticketId, workerId, title, from, status, text, answerEntryId }) => {
        const issue = status === "failed" || status === "stopped";
        const target = formatHash({
          projectId: context.projectId,
          view: "ticket",
          ticketId,
          workerId,
          entry: answerEntryId?.toString(),
        });
        return (
          <a
            className="ct-exchange"
            key={`${ticketId}:${workerId}:${from}:${answerEntryId ? "answer" : "message"}`}
            href={target}
            title={`${answerEntryId ? t.originalAnswer : t.openWorkerChat} · ${ticketId} · ${title || workerId}`}
          >
            <span className="ct-exchange-heading">
              <span>{from === "router" ? "Router → Worker" : "Worker → Router"}</span>
              <span>{workerId}</span>
              {issue && <strong>{t[status]}</strong>}
              {title && <span className="ct-exchange-title">{title}</span>}
            </span>
            {text && <span className="ct-exchange-body">{text}</span>}
          </a>
        );
      })}
    </div>
  );
}
