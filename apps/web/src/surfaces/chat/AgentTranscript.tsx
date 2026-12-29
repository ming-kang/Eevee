import type { AgentRef, ProjectId } from "@eevee/protocol";
import { ArrowDown, Check, Undo2, X } from "lucide-react";
import { memo, useMemo } from "react";
import { useLocale } from "../../i18n.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useAgent } from "../../store/agent-store.ts";
import { agentKey } from "../../store/shared.ts";
import { TurnRail } from "../../turn-rail/TurnRail.tsx";
import { Button, EmptyState, ErrorBanner, IconButton } from "../../ui/index.ts";
import { type Context, Process, TaskLink } from "./Evidence.tsx";
import { Fold } from "./Fold.tsx";
import { dateOf, labels } from "./labels.ts";
import { linkedEntry } from "./locations.ts";
import { MessageView, SelectionQuote } from "./MessageView.tsx";
import { Failure, Notice, Summary } from "./Notices.tsx";
import { type ChatRow, projectHistory, shouldCompactSender, timeline } from "./timeline.ts";
import { useReading } from "./use-reading.ts";
import "./transcript.css";

type Props = { projectId: ProjectId; owner: AgentRef; active: boolean };

const Row = memo(function Row({
  row,
  context,
  reveal,
  connected,
  compactSender,
}: {
  row: ChatRow;
  context: Context;
  reveal?: number;
  connected: boolean;
  compactSender?: boolean;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const { projectId, owner } = context;
  switch (row.kind) {
    case "date":
      return owner.kind === "router" && <div className="ct-date">{dateOf(locale, row.at)}</div>;
    case "user":
    case "assistant":
      return <MessageView row={row} context={context} compactSender={compactSender} />;
    case "process":
      return <Process row={row} context={context} reveal={reveal} />;
    case "notice":
      return <Notice row={row} projectId={projectId} reveal={reveal} />;
    case "completed":
      return (
        <Fold
          reveal={reveal}
          label={
            <>
              <Check size={14} aria-hidden="true" />
              {t.tasks(row.tasks.length)}
            </>
          }
        >
          {row.tasks.map((item) => (
            <TaskLink key={item.key} context={context} item={item} />
          ))}
        </Fold>
      );
    case "task":
      return <TaskLink context={context} item={row} />;
    case "failure":
      return <Failure context={context} row={row} reveal={reveal} connected={connected} />;
    case "compaction":
      return <Summary summary={row.summary} projectId={projectId} reveal={reveal} />;
    case "gap":
    case "earlier":
      return null;
  }
});

function Conversation({
  context,
  agent,
}: {
  context: Context;
  agent: ReturnType<typeof useAgent>;
}) {
  const route = useProjectRoute();
  const t = labels[useLocale()];
  const { projectId, owner, conversationId } = context;
  const history = useMemo(() => projectHistory(agent.items), [agent.items]);
  const rows = useMemo(() => timeline(history, agent.live), [history, agent.live]);
  const router = owner.kind === "router";
  const link = linkedEntry(route, owner);
  const memoryKey = router
    ? `router-chat:${projectId}`
    : `worker-chat:${projectId}:${conversationId}`;
  const {
    scrollRef,
    load,
    latest,
    unread,
    resume,
    back,
    jumpToEntry,
    locator,
    cancel,
    focus,
    reveal,
  } = useReading(memoryKey, agent, rows, link);
  const tooLarge = agent.error instanceof Error && agent.error.message === "too_large";
  function clearLink() {
    if (link) navigate({ ...route, entry: undefined }, { replace: true });
  }
  return (
    <div className="ct-session" data-agent={owner.kind}>
      {agent.error !== undefined && <ErrorBanner error={tooLarge ? t.tooLarge : agent.error} />}
      {tooLarge && (
        <Button size="sm" onClick={() => location.reload()}>
          {t.reload}
        </Button>
      )}
      {locator && (
        <div className="ct-locator">
          {locator.pending ? (
            <span role="status">{t.locating}</span>
          ) : (
            <ErrorBanner
              error={locator.error ?? t.missing}
              onRetry={() => jumpToEntry(locator.id)}
            />
          )}
          <IconButton
            size="sm"
            aria-label={t.cancel}
            onClick={() => {
              cancel();
              clearLink();
            }}
          >
            <X size={13} />
          </IconButton>
        </div>
      )}
      {agent.historyError !== undefined && <ErrorBanner error={agent.historyError} />}
      <section
        className="ct-viewport"
        data-agent={owner.kind}
        aria-label={router ? t.chat : t.session}
      >
        <div ref={scrollRef} className="ct-scroll">
          <div className="ct-dialogue">
            {!rows.length && <EmptyState title={router ? t.empty : t.noMessages} />}
            <div className="ct-rows">
              {rows.map((row, index) => (
                <div
                  key={row.key}
                  className="ct-row"
                  data-key={row.key}
                  data-kind={row.kind}
                  data-party={
                    !router && row.kind === "notice" && row.source === "router"
                      ? "router"
                      : !router && row.kind === "assistant"
                        ? "worker"
                        : undefined
                  }
                  data-entry-id={row.entryId}
                  data-user-entry={router && row.kind === "user" ? row.entryId : undefined}
                >
                  {row.kind === "gap" || row.kind === "earlier" ? (
                    <Button
                      size="sm"
                      disabled={agent.loadingOlder}
                      onClick={() => load(row.kind === "gap" ? row.gap : undefined)}
                    >
                      {agent.loadingOlder ? t.loading : t[row.kind]}
                    </Button>
                  ) : (
                    <Row
                      row={row}
                      context={context}
                      reveal={row === focus ? reveal : undefined}
                      connected={agent.connection === "open"}
                      compactSender={shouldCompactSender(row, rows[index - 1])}
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
        {router && (
          <TurnRail
            projectId={projectId}
            active
            scrollRef={scrollRef}
            jumpToEntry={jumpToEntry}
            conversationId={conversationId}
            latestEntryId={agent.entries.at(-1)?.id}
          />
        )}
      </section>
      <div className="ct-reading-actions">
        {resume && (
          <Button
            size="sm"
            onClick={() => {
              back();
              clearLink();
            }}
          >
            <Undo2 size={14} />
            {t.back}
          </Button>
        )}
        <SelectionQuote scrollRef={scrollRef} context={context} />
        {unread && (
          <Button
            size="sm"
            onClick={() => {
              latest();
              clearLink();
            }}
          >
            {t.newMessages}
            <ArrowDown size={14} />
          </Button>
        )}
      </div>
    </div>
  );
}

export function AgentTranscript({ projectId, owner, active }: Props) {
  const agent = useAgent(projectId, owner, { active });
  const t = labels[useLocale()];
  const conversationId = agent.view?.conversation.id;
  const context = useMemo(
    () => (conversationId ? { projectId, owner, conversationId } : undefined),
    [projectId, owner, conversationId],
  );
  if (!active) return null;
  if (!context) {
    if (agent.error !== undefined)
      return (
        <div className="ct-session">
          <ErrorBanner
            error={
              agent.error instanceof Error && agent.error.message === "too_large"
                ? t.tooLarge
                : agent.error
            }
          />
          <Button size="sm" onClick={() => location.reload()}>
            {t.reload}
          </Button>
        </div>
      );
    return (
      <div className="ct-session">
        <div className="ct-date">{t.loading}</div>
      </div>
    );
  }
  return (
    <Conversation
      key={`${agentKey(projectId, owner)}:${conversationId}`}
      context={context}
      agent={agent}
    />
  );
}
