import {
  type AgentRef,
  BackgroundTaskId,
  extractContentText,
  type ProjectId,
  plainText,
  QuestionId,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { Check, ChevronRight, CircleAlert, CircleDashed, Clock3, ExternalLink } from "lucide-react";
import { useLocale } from "../../i18n.ts";
import { ImageGallery } from "../../render/ImageGallery.tsx";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { getRoute, navigate } from "../../router-store.ts";
import { Button, TaskStatusIcon, taskStatusLabel } from "../../ui/index.ts";
import { Fold } from "./Fold.tsx";
import { labels } from "./labels.ts";
import { commandTailLabel, messageAttachments } from "./messages.ts";
import { Notice } from "./Notices.tsx";
import type { ProcessRow, Step, TaskItem, ToolStep } from "./timeline.ts";

export type Context = { projectId: ProjectId; owner: AgentRef; conversationId: number };

function taskTarget({ projectId, owner }: Context, taskId: BackgroundTaskId) {
  return {
    projectId,
    view: "tasks" as const,
    taskId,
    ...(owner.kind === "worker" && { ticketId: owner.ticketId, workerId: owner.workerId }),
  };
}

export function TaskLink({ context, item }: { context: Context; item: TaskItem }) {
  const locale = useLocale();
  const t = labels[locale];
  const { task } = item;
  const issue = task.status !== "completed" || task.error || task.exitCode;
  return (
    <Button
      className="ct-task"
      data-entry-id={item.entryId}
      data-issue={Boolean(issue)}
      title={task.command}
      onClick={() => navigate(taskTarget(context, task.taskId))}
    >
      <TaskStatusIcon status={task.status} size={15} />
      <span>
        {commandTailLabel(task.command) || task.taskId}
        {issue ? (
          <span className="ct-result-state">
            {[
              taskStatusLabel(task.status, locale),
              task.exitCode === undefined ? undefined : `${t.exit} ${task.exitCode}`,
              task.error ?? task.cancelReason,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        ) : null}
      </span>
      <span className="ct-log">{t.log}</span>
      <ChevronRight size={13} aria-hidden="true" />
    </Button>
  );
}

function toolTarget(step: ToolStep) {
  const args = step.args;
  if (!args) return "";
  if (typeof args.command === "string") return commandTailLabel(args.command);
  const path = args.path;
  if (typeof path === "string") return path.split(/[\\/]/).at(-1);
  const target =
    args.title ?? args.query ?? args.workerId ?? args.ticketId ?? args.action ?? args.taskId;
  return typeof target === "string" ? target : "";
}

function toolName(step: ToolStep, names: Record<string, string>) {
  return Object.hasOwn(names, step.name) ? names[step.name] : step.name;
}

function ToolLinks({ step, context }: { step: ToolStep; context: Context }) {
  const t = labels[useLocale()];
  const details = step.details && typeof step.details === "object" ? step.details : {};
  const workerId = "workerId" in details ? details.workerId : step.args?.workerId;
  const ticketId = "ticketId" in details ? details.ticketId : step.args?.ticketId;
  const item = "item" in details ? details.item : undefined;
  const task = "task" in details ? details.task : undefined;
  const questionId = item && typeof item === "object" && "id" in item ? item.id : undefined;
  const taskId =
    task && typeof task === "object" && "id" in task
      ? task.id
      : "taskId" in details
        ? details.taskId
        : step.args?.taskId;
  const { projectId } = context;
  if (QuestionId.is(questionId))
    return (
      <Button size="sm" onClick={() => navigate({ ...getRoute(), questionId })}>
        {questionId} <ExternalLink size={13} />
      </Button>
    );
  if (BackgroundTaskId.is(taskId))
    return (
      <Button size="sm" onClick={() => navigate(taskTarget(context, taskId))}>
        {t.log} · {taskId} <ExternalLink size={13} />
      </Button>
    );
  if (!TicketId.is(ticketId)) return null;
  return (
    <Button
      size="sm"
      onClick={() =>
        navigate({
          projectId,
          view: "ticket",
          ticketId,
          workerId: WorkerId.is(workerId) ? workerId : undefined,
        })
      }
    >
      {WorkerId.is(workerId) ? `${workerId} · ` : ""}
      {ticketId} <ExternalLink size={13} />
    </Button>
  );
}

function ToolBody({ step, context }: { step: ToolStep; context: Context }) {
  const t = labels[useLocale()];
  const output = extractContentText(step.output);
  const { images } = messageAttachments(context.projectId, undefined, step.output, t.image);
  const extras = { details: step.details, diagnostics: step.diagnostics, nested: step.nested };
  return (
    <div className="ct-tool-body" data-ct-quote={step.resultId ?? step.entryId}>
      <ToolLinks context={context} step={step} />
      {step.args && (
        <>
          <strong>{t.args}</strong>
          <pre>{JSON.stringify(step.args, null, 2)}</pre>
        </>
      )}
      {output && (
        <>
          <strong>{t.output}</strong>
          <pre data-entry-id={step.resultId}>{output}</pre>
        </>
      )}
      <ImageGallery images={images} />
      {Object.values(extras).some((value) => value !== undefined) && (
        <Fold label={t.details}>
          <pre>{JSON.stringify(extras, null, 2)}</pre>
        </Fold>
      )}
    </div>
  );
}

function active(step: Step) {
  if (step.kind === "thinking") return step.streaming;
  return (
    step.kind === "tool" &&
    step.status !== "failed" &&
    step.status !== "done" &&
    step.status !== "unpaired"
  );
}

function EvidenceStep({
  step,
  context,
  reveal,
}: {
  step: Step;
  context: Context;
  reveal?: number;
}) {
  const t = labels[useLocale()];
  if (step.kind === "completed") return <TaskLink context={context} item={step} />;
  if (step.kind === "notice")
    return <Notice row={step} projectId={context.projectId} reveal={reveal} />;
  if (step.kind === "dispatch")
    return (
      <Fold label={`${t.dispatch} · ${step.workerId}`} reveal={reveal}>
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
          {step.workerId} · {step.ticketId}
          <ExternalLink size={13} />
        </Button>
        <div data-ct-quote={step.entryId}>
          <MarkdownView projectId={context.projectId} text={step.text} />
        </div>
      </Fold>
    );
  if (step.kind === "thinking")
    return (
      <Fold label={t.thought} reveal={reveal}>
        <div data-ct-quote={step.entryId}>
          <MarkdownView projectId={context.projectId} text={step.text} />
        </div>
      </Fold>
    );
  const Icon =
    step.status === "done"
      ? Check
      : step.status === "failed"
        ? CircleAlert
        : active(step)
          ? Clock3
          : CircleDashed;
  const target = toolTarget(step);
  return (
    <Fold
      reveal={reveal}
      className="ct-step"
      label={
        <>
          <Icon size={14} aria-label={t.statuses[step.status]} />
          <span className="ct-tool-label">
            {toolName(step, t.steps)}
            {target && <code>{target}</code>}
          </span>
          <span className="ct-step-meta">
            {step.status !== "done" && <span>{t.statuses[step.status]}</span>}
            {step.exitCode !== undefined && (
              <span>
                {t.exit} {step.exitCode}
              </span>
            )}
            {step.durationMs !== undefined && (
              <span>
                {step.durationMs < 1000
                  ? `${Math.round(step.durationMs)} ms`
                  : `${(step.durationMs / 1000).toFixed(1)} s`}
              </span>
            )}
          </span>
        </>
      }
    >
      <ToolBody step={step} context={context} />
    </Fold>
  );
}

export function Process({
  row,
  context,
  reveal,
}: {
  row: ProcessRow;
  context: Context;
  reveal?: number;
}) {
  const t = labels[useLocale()];
  const tools = row.steps.filter((step) => step.kind === "tool");
  const failed = tools.filter((step) => step.status === "failed").length;
  const pending = row.steps.find(active);
  const reports = row.steps
    .filter((step) => step.kind === "notice")
    .filter((notice) => notice.source === "worker");
  const workers = new Set(
    row.steps.flatMap((step) => (step.kind === "dispatch" ? [step.workerId] : [])),
  );
  const updates = row.steps.filter((step) => step.kind === "notice" && step.source === "ticket");
  const recent = reports.at(-1);
  const preview = recent && (plainText(recent.text.slice(0, 220)) || recent.title);
  function summary() {
    if (reports.length) return t.reports(reports.length);
    if (workers.size) return t.collaboration(workers.size);
    if (updates.length) return t.ticket;
    const single = tools[0];
    if (!single) return t.thought;
    if (tools.length === 1) return toolName(single, t.steps);
    return tools.every((tool) => tool.name === "read")
      ? t.reads(tools.length)
      : t.tools(tools.length);
  }
  return (
    <Fold
      className="ct-process"
      reveal={reveal}
      label={
        <>
          <span className="ct-process-title">
            {summary()}
            {preview && <span className="ct-report-preview"> · {preview}</span>}
          </span>
          {pending?.kind === "tool" && (
            <span className="ct-running">{t.statuses[pending.status]}</span>
          )}
          {failed > 0 && <span className="ct-failed">{t.failures(failed)}</span>}
        </>
      }
    >
      {row.steps.map((step) => {
        const resultId = step.kind === "tool" ? step.resultId : undefined;
        return (
          <div
            key={step.key}
            data-entry-id={step.entryId}
            data-result-id={resultId}
            data-state={active(step) ? "active" : step.kind === "tool" ? step.status : undefined}
          >
            <EvidenceStep
              step={step}
              context={context}
              reveal={
                reveal && (step.entryId === reveal || resultId === reveal) ? reveal : undefined
              }
            />
          </div>
        );
      })}
    </Fold>
  );
}
