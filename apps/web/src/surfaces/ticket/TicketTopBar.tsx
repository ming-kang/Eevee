import { TicketId } from "@eevee/protocol";
import { useMemo } from "react";
import { useLocale } from "../../i18n.ts";
import { formatHash, type ProjectRoute } from "../../route.ts";
import { navigate } from "../../router-store.ts";
import { useProject } from "../../store/projects-store.ts";
import { Button, SegmentedControl } from "../../ui/index.ts";
import { labels } from "./labels.ts";
import { TicketActions } from "./TicketActions.tsx";
import { formatTicketTime, pendingQuestions } from "./ticket-view.ts";

export type TicketTabIds = {
  overviewTab: string;
  workersTab: string;
  overviewPanel: string;
  workersListPanel: string;
  sessionPanel: string;
};

export function TicketTopBar({
  route,
  active,
  updatedAt,
  closed,
  refresh,
  ids,
}: {
  route: Extract<ProjectRoute, { view: "ticket" }>;
  active: boolean;
  updatedAt: number;
  closed: boolean;
  refresh: () => void;
  ids: TicketTabIds;
}) {
  const t = labels[useLocale()];
  const { projectId, ticketId } = route;
  const { questions } = useProject(projectId, { active });
  const question = useMemo(() => pendingQuestions(questions, ticketId)[0], [questions, ticketId]);
  const tab = route.workerId ? "workers" : (route.tab ?? "overview");
  return (
    <header className="td-nav">
      <div className="td-top-left">
        <SegmentedControl
          className="td-tabs"
          semantics="tabs"
          label={t.view}
          value={tab}
          options={[
            {
              value: "overview",
              label: t.overview,
              id: ids.overviewTab,
              controls: ids.overviewPanel,
            },
            {
              value: "workers",
              label: t.workers,
              id: ids.workersTab,
              controls: route.workerId ? ids.sessionPanel : ids.workersListPanel,
            },
          ]}
          onChange={(next) => navigate({ projectId, view: "ticket", ticketId, tab: next })}
        />
        <span className="td-num">{`#${TicketId.number(ticketId)}`}</span>
      </div>
      <div className="td-actions">
        {updatedAt > 0 && Number.isFinite(updatedAt) && (
          <time className="td-time" dateTime={new Date(updatedAt).toISOString()}>
            {formatTicketTime(updatedAt)}
          </time>
        )}
        {!closed && question && (
          <Button
            className="td-pending"
            size="sm"
            variant="ghost"
            title={question.items[0]?.question}
            onClick={() => navigate({ ...route, questionId: question.id })}
          >
            {t.pending}
          </Button>
        )}
        {closed && <span className="td-closed">{t.closed}</span>}
        <TicketActions
          key={formatHash(route)}
          route={route}
          closed={closed}
          active={active}
          refresh={refresh}
        />
      </div>
    </header>
  );
}
