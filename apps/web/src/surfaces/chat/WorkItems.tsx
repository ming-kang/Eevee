import { ExternalLink } from "lucide-react";
import { useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { getRoute, navigate } from "../../router-store.ts";
import { Button, taskStatusLabel } from "../../ui/index.ts";
import { ToolLine } from "../../ui/ToolLine.tsx";
import { type Context, taskTarget } from "./context.tsx";
import { InlineDetail } from "./InlineDetail.tsx";
import { labels } from "./labels.ts";
import { type DispatchStep, messageOrigin, type NoticeRow, type TaskStep } from "./timeline.ts";
import { useLineClipped } from "./use-line-clip.ts";
import {
  dispatchWorkLine,
  noticeWorkLine,
  summaryCoversBodyText,
  taskLineState,
} from "./work-model.ts";

export function WorkTaskItem({
  item,
  context,
  reveal,
}: {
  item: TaskStep;
  context: Context;
  reveal?: number;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const { task } = item;
  const exitSuffix = task.exitCode ? ` · ${t.exit} ${task.exitCode}` : "";
  const command = task.command || task.taskId;
  return (
    <div
      className="cg-unit"
      data-entry-id={item.entryId}
      data-revealed={reveal !== undefined || undefined}
      data-task-state={task.status}
    >
      <ToolLine
        state={taskLineState(task)}
        type="Task"
        content={`${command}${exitSuffix}`}
        label={`${taskStatusLabel(task.status, locale)} · ${command}${exitSuffix}`}
        onClick={() => navigate(taskTarget(context, task.taskId))}
      />
    </div>
  );
}

export function WorkDispatchItem({
  step,
  context,
  reveal,
}: {
  step: DispatchStep;
  context: Context;
  reveal?: number;
}) {
  const [open, setOpen] = useState(false);
  const view = dispatchWorkLine(step);
  const unitRef = useRef<HTMLDivElement>(null);
  const headerClipped = useLineClipped(unitRef, ".tl-content", step.text, open);
  return (
    <div
      ref={unitRef}
      className="cg-unit"
      data-entry-id={step.entryId}
      data-revealed={reveal !== undefined || undefined}
    >
      <ToolLine
        state={view.state}
        type={view.type}
        content={view.content}
        mono={view.mono}
        expanded={open}
        onClick={() => setOpen(!open)}
      />
      {open && (
        <InlineDetail
          footer={
            <Button
              size="sm"
              onClick={() =>
                navigate({
                  projectId: context.projectId,
                  view: "ticket",
                  ticketId: step.ticketId,
                  workerId: step.workerId,
                })
              }
            >
              {step.workerId} · {step.ticketId} <ExternalLink size={12} />
            </Button>
          }
        >
          {!summaryCoversBodyText(step.text, view.content, headerClipped) && (
            <div className="cg-md-body">
              <MarkdownView
                projectId={context.projectId}
                source={messageOrigin(step)}
                text={step.text}
              />
            </div>
          )}
        </InlineDetail>
      )}
    </div>
  );
}

export function WorkNoticeItem({
  row,
  projectId,
  reveal,
}: {
  row: NoticeRow;
  projectId: Context["projectId"];
  reveal?: number;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const [open, setOpen] = useState(false);
  const { ticketId, workerId, questionId, answerEntryId } = row;
  const view = noticeWorkLine(row, locale);
  const bodyText = row.text || row.title || "";
  const unitRef = useRef<HTMLDivElement>(null);
  const headerClipped = useLineClipped(unitRef, ".tl-content", view.content, open);

  return (
    <div
      ref={unitRef}
      className="cg-unit"
      data-entry-id={row.entryId}
      data-revealed={reveal !== undefined || undefined}
    >
      <ToolLine
        state={view.state}
        type={view.type}
        content={view.content}
        mono={view.mono}
        expanded={open}
        onClick={() => setOpen(!open)}
      />
      {open && (
        <InlineDetail
          footer={
            <>
              {(ticketId || questionId) && (
                <Button
                  size="sm"
                  onClick={() => {
                    if (questionId && !ticketId) navigate({ ...getRoute(), questionId });
                    else if (ticketId)
                      navigate({
                        projectId,
                        view: "ticket",
                        ticketId,
                        workerId,
                      });
                  }}
                >
                  {workerId
                    ? `${t.openWorkerChat} ${workerId}`
                    : [ticketId, questionId].filter(Boolean).join(" · ") || t.original}{" "}
                  <ExternalLink size={12} />
                </Button>
              )}
              {ticketId && answerEntryId !== undefined && (
                <Button
                  size="sm"
                  onClick={() =>
                    navigate({
                      projectId,
                      view: "ticket",
                      ticketId,
                      workerId,
                      entry: String(answerEntryId),
                    })
                  }
                >
                  {t.originalAnswer} <ExternalLink size={12} />
                </Button>
              )}
            </>
          }
        >
          {bodyText &&
            !row.questionId &&
            !summaryCoversBodyText(bodyText, view.content, headerClipped) && (
              <div className="cg-md-body">
                <MarkdownView projectId={projectId} source={messageOrigin(row)} text={bodyText} />
              </div>
            )}
        </InlineDetail>
      )}
    </div>
  );
}
