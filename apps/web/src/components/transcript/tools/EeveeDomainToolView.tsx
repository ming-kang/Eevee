import { OpenInNewIcon } from "@earendil-works/elanor-icons-react";
import type { TicketId } from "@eevee/protocol";
import { useMemo } from "react";
import { stripAnsi } from "../../../lib/ansi.ts";
import { useI18n } from "../../../lib/i18n.ts";
import {
  describeToolStep,
  isStepLive,
  memoryViewFromDetails,
  type ToolStep,
  ticketSnapshotFromDetails,
  todoEntriesFromStep,
} from "../../../lib/transcript.ts";
import { AnsiText } from "../../AnsiText.tsx";
import { Markdown } from "../../Markdown.tsx";
import { MemoryRoleBadge } from "../../memory/MemoryRoleBadge.tsx";
import { MemoryRowsList } from "../CompactionItemView.tsx";
import { KeyValueArgs } from "./GenericToolView.tsx";
import { ToolBodyFrame } from "./ToolBodyFrame.tsx";
import { ToolRow } from "./ToolRow.tsx";

export function TicketStepToolView({
  step,
  onInspectTicket,
}: {
  readonly step: ToolStep;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const headline = useMemo(() => describeToolStep(step), [step]);
  const live = isStepLive(step);
  const isError = step.status === "error";
  const output = step.outputText ?? step.streamingOutput ?? "";
  const isTodos = step.arguments.action === "todos";

  const todos = useMemo(() => (isTodos ? todoEntriesFromStep(step) : []), [isTodos, step]);
  const snapshot = useMemo(
    () => (!isTodos && !isError ? ticketSnapshotFromDetails(step.details) : undefined),
    [isTodos, isError, step.details],
  );

  if (isTodos) {
    const hasDetail =
      todos.length > 0 ||
      output.length > 0 ||
      Boolean(step.diagnostics && step.diagnostics.length > 0);
    return (
      <ToolRow
        headline={headline}
        live={live}
        error={isError}
        forceOpen={isError}
        durationMs={step.durationMs}
      >
        {hasDetail ? (
          <ToolBodyFrame diagnostics={step.diagnostics}>
            {isError ? (
              <div className="ev-tool-error-pad">
                <div className="ev-error-banner">{output}</div>
              </div>
            ) : todos.length > 0 ? (
              <div className="ev-tool-todo-list">
                {todos.map((item) => (
                  <div
                    key={item.id ?? `${step.id}:td:${item.status}:${item.content}`}
                    className="ev-tool-todo-row"
                    data-status={item.status}
                  >
                    <span className="ev-tool-todo-mark" aria-hidden="true">
                      {item.status === "completed"
                        ? "✓"
                        : item.status === "in_progress"
                          ? "◐"
                          : item.status === "removed"
                            ? "−"
                            : "○"}
                    </span>
                    <span className="ev-tool-todo-text">{item.content}</span>
                  </div>
                ))}
              </div>
            ) : (
              <pre className="ev-tool-plain-pre ev-mono">{output}</pre>
            )}
          </ToolBodyFrame>
        ) : undefined}
      </ToolRow>
    );
  }

  const hasDetail =
    snapshot !== undefined ||
    output.length > 0 ||
    Boolean(step.diagnostics && step.diagnostics.length > 0);
  const headerLeft = snapshot ? (
    <>
      <span className="ev-tool-lang-tag">{snapshot.status}</span>
      {snapshot.metaLines.map((line) => (
        <span key={line} className="ev-tool-path-full ev-truncate">
          {line}
        </span>
      ))}
    </>
  ) : undefined;

  return (
    <ToolRow
      headline={headline}
      live={live}
      error={isError}
      forceOpen={isError}
      durationMs={step.durationMs}
    >
      {hasDetail ? (
        <ToolBodyFrame headerLeft={headerLeft} copyText={output} diagnostics={step.diagnostics}>
          {isError ? (
            <div className="ev-tool-error-pad">
              <div className="ev-error-banner">{output}</div>
            </div>
          ) : snapshot ? (
            snapshot.bodyMarkdown ? (
              <div className="ev-tool-md-pad">
                <Markdown compact text={snapshot.bodyMarkdown} onInspectTicket={onInspectTicket} />
              </div>
            ) : (
              <div className="ev-tool-dispatch-status">{snapshot.title}</div>
            )
          ) : (
            <div className="ev-tool-md-pad">
              <Markdown compact text={output} onInspectTicket={onInspectTicket} />
            </div>
          )}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}

export function TasksToolView({
  step,
  onOpenTasks,
}: {
  readonly step: ToolStep;
  readonly onOpenTasks?: () => void;
}) {
  const { t } = useI18n();
  const headline = useMemo(() => describeToolStep(step), [step]);
  const live = isStepLive(step);
  const isError = step.status === "error";
  const output = step.outputText ?? step.streamingOutput ?? "";
  const action = typeof step.arguments.action === "string" ? step.arguments.action : "list";
  const taskId = typeof step.arguments.taskId === "string" ? step.arguments.taskId : undefined;
  const hasDetail = output.length > 0 || Boolean(step.diagnostics && step.diagnostics.length > 0);

  return (
    <ToolRow
      headline={headline}
      live={live}
      error={isError}
      forceOpen={isError}
      durationMs={step.durationMs}
    >
      {hasDetail ? (
        <ToolBodyFrame
          headerLeft={
            <>
              <span className="ev-tool-shell-tag ev-mono">tasks · {action}</span>
              {taskId && <span className="ev-tool-path-full ev-mono">{taskId}</span>}
              {onOpenTasks && (
                <button type="button" className="ev-tool-inline-link" onClick={onOpenTasks}>
                  <OpenInNewIcon width={12} height={12} />
                  <span>{t("transcript.tool.openInTasks")}</span>
                </button>
              )}
            </>
          }
          copyText={output ? stripAnsi(output) : undefined}
          diagnostics={step.diagnostics}
        >
          {isError ? (
            <div className="ev-tool-error-pad">
              <div className="ev-error-banner">{output}</div>
            </div>
          ) : (
            <pre className="ev-tool-shell-out ev-mono" data-wrap="true">
              <AnsiText text={output} />
            </pre>
          )}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}

export function MemoryToolView({ step }: { readonly step: ToolStep }) {
  const headline = useMemo(() => describeToolStep(step), [step]);
  const live = isStepLive(step);
  const isError = step.status === "error";
  const output = step.outputText ?? step.streamingOutput ?? "";
  const memView = useMemo(
    () => (!isError ? memoryViewFromDetails(step.details) : undefined),
    [isError, step.details],
  );
  const searchTerms = useMemo(() => {
    if (typeof step.arguments.query !== "string") return undefined;
    const words = step.arguments.query
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 0);
    return words.length > 0 ? words : undefined;
  }, [step.arguments.query]);

  const hasArgs = Object.keys(step.arguments).length > 0;
  const hasDetail =
    memView !== undefined ||
    output.length > 0 ||
    hasArgs ||
    Boolean(step.diagnostics && step.diagnostics.length > 0);

  const memHeaderLeft =
    memView?.mode === "leaf" ? (
      <>
        <span className="ev-forest-span-badge ev-mono">{memView.span}</span>
        <MemoryRoleBadge kind={memView.kind} />
        {memView.timestamp && (
          <span className="ev-tool-path-full ev-mono">{memView.timestamp}</span>
        )}
      </>
    ) : undefined;

  return (
    <ToolRow
      headline={headline}
      live={live}
      error={isError}
      forceOpen={isError}
      durationMs={step.durationMs}
    >
      {hasDetail ? (
        <ToolBodyFrame headerLeft={memHeaderLeft} copyText={output} diagnostics={step.diagnostics}>
          {isError ? (
            <div className="ev-tool-error-pad">
              <div className="ev-error-banner">{output}</div>
            </div>
          ) : memView?.mode === "leaf" ? (
            <pre className="ev-tool-plain-pre ev-mono">{memView.body || output}</pre>
          ) : memView?.mode === "rows" ? (
            <>
              <MemoryRowsList rows={memView.rows} highlightTerms={searchTerms} scrollable />
              {memView.nextBefore !== undefined && (
                <div className="ev-tool-dispatch-foot ev-mono">before={memView.nextBefore}</div>
              )}
            </>
          ) : output.length > 0 ? (
            <pre className="ev-tool-plain-pre ev-mono">{output}</pre>
          ) : (
            <KeyValueArgs args={step.arguments} />
          )}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}
