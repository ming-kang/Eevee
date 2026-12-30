import { plainText } from "@eevee/protocol";
import { ExternalLink } from "lucide-react";
import { useState } from "react";
import { useLocale } from "../../i18n.ts";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { getRoute, navigate } from "../../router-store.ts";
import { Button, taskStatusLabel } from "../../ui/index.ts";
import { ToolLine, type ToolLineState } from "../../ui/ToolLine.tsx";
import { type Context, taskTarget } from "./context.tsx";
import { labels } from "./labels.ts";
import type { DispatchStep, NoticeRow, TaskStep } from "./timeline.ts";
import { taskLineState } from "./work-model.ts";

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
  const preview = plainText(step.text).replace(/\s+/g, " ").slice(0, 72);
  return (
    <div
      className="cg-unit"
      data-entry-id={step.entryId}
      data-revealed={reveal !== undefined || undefined}
    >
      <ToolLine
        state="done"
        type="Worker"
        content={`${step.workerId} · ${preview || step.ticketId}`}
        mono={false}
        expanded={open}
        onClick={() => setOpen(!open)}
      />
      {open && (
        <div className="cg-inline-detail">
          <div className="cg-md-body" data-ct-quote={step.entryId}>
            <MarkdownView projectId={context.projectId} text={step.text} />
          </div>
          <div className="cg-inline-actions">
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
          </div>
        </div>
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
  const t = labels[useLocale()];
  const [open, setOpen] = useState(false);
  const { ticketId, workerId, questionId, answerEntryId } = row;
  const subject = row.source === "worker" ? (workerId ?? "") : (ticketId ?? "");
  const snippet = plainText(row.title ?? row.text)
    .replace(/\s+/g, " ")
    .slice(0, 64);
  const state: ToolLineState =
    row.status === "failed" ? "failed" : row.status === "stopped" ? "warning" : "done";
  return (
    <div
      className="cg-unit"
      data-entry-id={row.entryId}
      data-revealed={reveal !== undefined || undefined}
    >
      <ToolLine
        state={state}
        type={row.source === "worker" ? "Worker" : "Ticket"}
        content={[subject, snippet].filter(Boolean).join(" · ")}
        mono={false}
        expanded={open}
        onClick={() => setOpen(!open)}
      />
      {open && (
        <div className="cg-inline-detail">
          {row.text && (
            <div className="cg-md-body" data-ct-quote={row.entryId}>
              <MarkdownView projectId={projectId} text={row.text} />
            </div>
          )}
          <div className="cg-inline-actions">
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
                      entry: answerEntryId ? String(answerEntryId) : undefined,
                    });
                }}
              >
                {[workerId, ticketId].filter(Boolean).join(" · ") || row.title || t.original}{" "}
                <ExternalLink size={12} />
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
