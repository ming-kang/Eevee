import type { AgentRef, ProjectId } from "@eevee/protocol";
import { ArrowDown, X } from "lucide-react";
import { memo, useMemo } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useAgent } from "../../store/agent-store.ts";
import { agentKey } from "../../store/shared.ts";
import { TurnRail } from "../../turn-rail/TurnRail.tsx";
import { Button, EmptyState, ErrorBanner, IconButton } from "../../ui/index.ts";
import { WorkerRail } from "../../worker-rail/WorkerRail.tsx";
import { MarkPanel } from "../history/MarkPanel.tsx";
import { type Context, Process } from "./Evidence.tsx";
import { ExecutionAction, ExecutionRecords, RouterWork } from "./Execution.tsx";
import { dateOf, labels } from "./labels.ts";
import { atPageBoundary, linkedEntry, processEnd } from "./locations.ts";
import { MessageView, SelectionQuote } from "./MessageView.tsx";
import { Failure, Notice, Summary } from "./Notices.tsx";
import { routerDialogue } from "./router-dialogue.ts";
import { type ChatRow, shouldCompactSender, timeline, workerMessageEntry } from "./timeline.ts";
import { useHistory } from "./use-history.ts";
import { useReading } from "./use-reading.ts";
import { hasVisibleWorkSteps } from "./work-model.ts";
import "./transcript.css";

type Props = { projectId: ProjectId; owner: AgentRef; active: boolean };

const Row = memo(function Row({
  row,
  context,
  reveal,
  connected,
  partial,
  compactSender,
}: {
  row: ChatRow;
  context: Context;
  reveal?: number;
  connected: boolean;
  partial: boolean;
  compactSender?: boolean;
}) {
  const locale = useLocale();
  const { projectId, owner } = context;
  switch (row.kind) {
    case "date":
      return owner.kind === "router" && <div className="ct-date">{dateOf(locale, row.at)}</div>;
    case "user":
    case "assistant":
      return <MessageView row={row} context={context} compactSender={compactSender} />;
    case "process":
      if (owner.kind === "router")
        return <RouterWork row={row} context={context} reveal={reveal} partial={partial} />;
      return <Process row={row} context={context} reveal={reveal} partial={partial} />;
    case "notice":
      return <Notice row={row} projectId={projectId} reveal={reveal} />;
    case "failure":
      return <Failure context={context} row={row} reveal={reveal} connected={connected} />;
    case "compaction":
      return (
        <Summary
          entryId={row.entryId}
          summary={row.summary}
          projectId={projectId}
          reveal={reveal}
        />
      );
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
  const locale = useLocale();
  const t = labels[locale];
  const { projectId, owner, conversationId } = context;
  const { history, waiting, error, retry } = useHistory(context, agent.items);
  const source = useMemo(
    () => timeline(history, agent.live, conversationId),
    [history, agent.live, conversationId],
  );
  const router = owner.kind === "router";
  const link = linkedEntry(route, owner);
  const memoryKey = `eevee:reading:${agentKey(projectId, owner)}:${conversationId}`;
  const { scrollRef, paging, latest, away, jumpToEntry, locator, cancel, focus, reveal } =
    useReading(memoryKey, agent, source, link, waiting);
  const dialogue = useMemo(
    () => (router ? routerDialogue(source, reveal === undefined ? undefined : focus) : undefined),
    [router, source, reveal, focus],
  );
  const rows = dialogue?.rows ?? source;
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
      {error !== undefined && <ErrorBanner error={error} onRetry={retry} />}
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
      <ExecutionRecords context={context} dialogue={dialogue}>
        <section
          className="ct-viewport"
          data-agent={owner.kind}
          aria-label={router ? t.chat : t.session}
        >
          <MarkPanel
            key={memoryKey}
            follow={(entryId) =>
              navigate({ projectId, view: "history", mode: "dialogue", entry: String(entryId) })
            }
          >
            <div
              ref={scrollRef}
              className="ct-scroll"
              data-tail={router ? agent.entries.at(-1)?.id : undefined}
              role="log"
              aria-live="off"
              aria-label={router ? t.chat : t.session}
              tabIndex={rows.length ? 0 : undefined}
              style={{ outlineOffset: -2 }}
            >
              <div className="ct-dialogue">
                {!rows.length && !dialogue?.detached.rows.length && (
                  <EmptyState title={router ? t.empty : t.noMessages} />
                )}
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
                      data-through={processEnd(row)}
                      data-empty-process={
                        !router &&
                        row.kind === "process" &&
                        row.category !== "decision" &&
                        !hasVisibleWorkSteps(row.steps)
                          ? "true"
                          : undefined
                      }
                      data-user-entry={router && row.kind === "user" ? row.entryId : undefined}
                      data-rail-entry={router ? undefined : workerMessageEntry(row)}
                    >
                      {row.kind === "gap" || row.kind === "earlier" ? (
                        paging.failures.has(row.key) ? (
                          <ErrorBanner
                            error={
                              paging.failures.get(row.key) ??
                              pickLabel(
                                locale,
                                "未能加载这段对话",
                                "Couldn’t load this part of the conversation",
                              )
                            }
                            onRetry={() => paging.retry(row.key)}
                          />
                        ) : paging.loading === row.key ? (
                          <span role="status">{t.loading}</span>
                        ) : null
                      ) : (
                        <Row
                          row={row}
                          context={context}
                          reveal={row === focus ? reveal : undefined}
                          connected={agent.connection === "open"}
                          partial={row.kind === "process" && atPageBoundary(rows, index)}
                          compactSender={shouldCompactSender(row, rows[index - 1])}
                        />
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </MarkPanel>
          {owner.kind === "router" ? (
            <TurnRail
              projectId={projectId}
              active
              scrollRef={scrollRef}
              jumpToEntry={(id) => {
                jumpToEntry(id);
                clearLink();
              }}
              conversationId={conversationId}
              latestEntryId={agent.entries.at(-1)?.id}
            />
          ) : (
            <WorkerRail
              focusedEntryId={focus && workerMessageEntry(focus)}
              projectId={projectId}
              owner={owner}
              conversationId={conversationId}
              scrollRef={scrollRef}
              latestEntryId={agent.entries.at(-1)?.id}
              jumpToEntry={(id) => {
                jumpToEntry(id);
                clearLink();
              }}
            />
          )}
          {away && (
            <button
              type="button"
              className="ct-latest"
              aria-label={pickLabel(locale, "回到最新消息", "Jump to latest")}
              title={pickLabel(locale, "回到最新消息", "Jump to latest")}
              onClick={() => {
                latest();
                clearLink();
              }}
            >
              <ArrowDown size={17} aria-hidden="true" />
            </button>
          )}
        </section>
        <div className="ct-reading-actions">
          <SelectionQuote scrollRef={scrollRef} context={context} />
          {router && <ExecutionAction />}
        </div>
      </ExecutionRecords>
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
