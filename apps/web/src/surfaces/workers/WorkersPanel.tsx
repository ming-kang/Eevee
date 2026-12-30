import type { TicketWorker } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useLocale } from "../../i18n.ts";
import { formatHash } from "../../route.ts";
import { useProjectRoute } from "../../router-store.ts";
import { EmptyState, WorkerStatusBadge } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { sortTicketWorkers, workerStatusKey } from "./workers.ts";
import "./session.css";

export function WorkersPanel({ workers }: { workers: readonly TicketWorker[] }) {
  const route = useProjectRoute();
  if (route.view !== "ticket") throw new Error("Expected a ticket");
  const { projectId, ticketId } = route;
  const locale = useLocale();
  const t = labels[locale];
  if (!workers.length) return <EmptyState title={t.empty} />;
  return (
    <ul className="ws-list">
      {sortTicketWorkers(workers).map((worker) => {
        const { id, title, profile, lastMessage } = worker;
        const preview = lastMessage?.preview.trim() ?? "";
        const previewText = preview
          ? locale === "zh-CN"
            ? `${lastMessage?.role === "router" ? "Router" : "Worker"}：${preview}`
            : `${lastMessage?.role === "router" ? "Router" : "Worker"}: ${preview}`
          : "";
        return (
          <li key={id}>
            <a
              className="ws-member"
              data-worker={id}
              href={formatHash({ projectId, view: "ticket", ticketId, workerId: id })}
            >
              <div className="ws-line1">
                <span className="ws-wid">{`#${id}`}</span>
                <strong className="ws-title" title={title}>
                  {title}
                </strong>
                {profile && <span className="ws-profile">{profile}</span>}
                <span className="ws-right">
                  <span className="ws-status">
                    <WorkerStatusBadge status={workerStatusKey(worker)} size={14} />
                  </span>
                  <ChevronRight className="ws-chevron" size={15} aria-hidden="true" />
                </span>
              </div>
              <div className="ws-line2">{previewText}</div>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
