import type { ProjectId, Ticket } from "@eevee/protocol";
import { ChevronRight, MessageSquare } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { useViewState } from "./navigation.ts";
import { useProjectState } from "./project-events.tsx";
import { ErrorLine } from "./ui.tsx";

const NO_PAGES: readonly number[] = [];

export function TicketMentions({
  projectId,
  ticket,
  openMessage,
}: {
  projectId: ProjectId;
  ticket: Ticket;
  openMessage: (conversationId: number, key: string) => void;
}) {
  const { t, locale } = useI18n();
  const [pages, setPages] = useViewState<readonly number[]>(`mentions:${ticket.id}`, NO_PAGES);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  const before = pages.at(-1);
  const router = useProjectState()?.router;
  const previousRouter = useRef(router);
  useEffect(() => {
    if (previousRouter.current === router) return;
    previousRouter.current = router;
    if (before === undefined) reload();
  }, [router, before, reload]);
  const load = useCallback(
    (signal: AbortSignal) =>
      api.listTicketMentions(projectId, ticket.id, { limit: 20, before, signal }),
    [projectId, ticket.id, before],
  );
  const { data, error } = useQuery(load, revision);
  const next = data?.more ? data.nextBefore : undefined;

  if (!error && !data?.mentions.length && before === undefined && next === undefined) {
    return (
      <p className="ticket-result-loading loading">
        {t(data ? "No related conversations yet." : "Loading…")}
      </p>
    );
  }

  return (
    <section className="ticket-mentions" aria-label={t("Related conversations")}>
      <ErrorLine message={error} />
      {error && (
        <button type="button" className="button self-start" onClick={reload}>
          {t("Retry")}
        </button>
      )}
      {data?.mentions.map((mention) => {
        const at = mention.at === undefined ? undefined : new Date(mention.at);
        return (
          <button
            key={mention.key}
            type="button"
            className="ticket-mention-row"
            onClick={() => openMessage(mention.conversationId, mention.key)}
          >
            <span className="ticket-mention-head">
              <span className="ticket-mention-role">
                <MessageSquare aria-hidden="true" />
                {mention.role === "assistant" ? t("Router") : t("You")}
              </span>
              {at && (
                <time dateTime={at.toISOString()}>
                  {at.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}
                </time>
              )}
              <ChevronRight aria-hidden="true" />
            </span>
            {mention.excerpt && <span className="ticket-mention-excerpt">{mention.excerpt}</span>}
          </button>
        );
      })}
      {(pages.length > 0 || next !== undefined) && (
        <div className="ticket-mentions-pager">
          {pages.length > 0 && (
            <button
              type="button"
              className="ticket-link"
              onClick={() => setPages(pages.slice(0, -1))}
            >
              {t("Newer")}
            </button>
          )}
          {next !== undefined && (
            <button
              type="button"
              className="ticket-link"
              onClick={() => setPages([...pages, next])}
            >
              {t("Earlier messages")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
