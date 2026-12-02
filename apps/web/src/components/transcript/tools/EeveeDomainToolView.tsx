import { OpenInNewIcon } from "@earendil-works/elanor-icons-react";
import type { TicketId } from "@eevee/protocol";
import { useMemo } from "react";
import { stripAnsi } from "../../../lib/ansi.ts";
import { useI18n } from "../../../lib/i18n.ts";
import {
  describeToolStep,
  parseTicketSnapshot,
  parseTodoChecklist,
  type ToolStep,
} from "../../../lib/transcript.ts";
import { AnsiText } from "../../AnsiText.tsx";
import { Markdown } from "../../Markdown.tsx";
import { KeyValueArgs } from "./GenericToolView.tsx";
import { ToolBodyFrame } from "./ToolBodyFrame.tsx";
import { ToolRow } from "./ToolRow.tsx";

const MEMORY_SPAN_LINE_RE = /^(\d+\+\d+)\s+(.*)$/;

export function EeveeDomainToolView({
  step,
  onInspectTicket,
  onOpenTasks,
}: {
  readonly step: ToolStep;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
  readonly onOpenTasks?: () => void;
}) {
  const { t } = useI18n();
  const headline = useMemo(() => describeToolStep(step), [step]);
  const live =
    step.status === "running" ||
    step.status === "pending" ||
    step.status === "sleeping" ||
    step.status === "waiting";
  const isError = step.status === "error";
  const output = step.outputText ?? step.streamingOutput ?? "";
  const lower = step.name.toLowerCase();
  const isTicketTodos = lower === "ticket" && step.arguments.action === "todos";

  const todos = useMemo(
    () => (isTicketTodos ? parseTodoChecklist(output, step.arguments) : []),
    [isTicketTodos, output, step.arguments],
  );

  const memLines = useMemo(() => {
    if (lower === "ticket" || lower === "tasks" || !output) return [];
    return output
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, n) => {
        const m = line.match(MEMORY_SPAN_LINE_RE);
        return m?.[1] ? { id: n + 1, span: m[1], text: m[2] ?? "" } : { id: n + 1, text: line };
      });
  }, [lower, output]);

  if (isTicketTodos) {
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

  if (lower === "ticket") {
    const snapshot = !isError && output ? parseTicketSnapshot(output) : undefined;
    const hasDetail = output.length > 0 || Boolean(step.diagnostics && step.diagnostics.length > 0);
    const headerLeft =
      snapshot && (snapshot.status || snapshot.metaLines.length > 0) ? (
        <>
          {snapshot.status && <span className="ev-tool-lang-tag">{snapshot.status}</span>}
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
                  <Markdown
                    compact
                    text={snapshot.bodyMarkdown}
                    onInspectTicket={onInspectTicket}
                  />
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

  if (lower === "tasks") {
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

  const hasSpans = memLines.some((l) => l.span !== undefined);
  const hasArgs = Object.keys(step.arguments).length > 0;
  const hasDetail =
    output.length > 0 || hasArgs || Boolean(step.diagnostics && step.diagnostics.length > 0);

  return (
    <ToolRow
      headline={headline}
      live={live}
      error={isError}
      forceOpen={isError}
      durationMs={step.durationMs}
    >
      {hasDetail ? (
        <ToolBodyFrame copyText={output} diagnostics={step.diagnostics}>
          {isError ? (
            <div className="ev-tool-error-pad">
              <div className="ev-error-banner">{output}</div>
            </div>
          ) : hasSpans ? (
            <div className="ev-compaction-forest ev-tool-memory-list">
              {memLines.map((row) => (
                <div
                  key={row.span ?? `${step.id}:m:${row.id}`}
                  className="ev-compaction-forest-row"
                >
                  {row.span && <span className="ev-forest-span-badge ev-mono">{row.span}</span>}
                  <span className="ev-compaction-forest-text">{row.text}</span>
                </div>
              ))}
            </div>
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
