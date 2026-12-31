import {
  BackgroundTaskId,
  extractContentText,
  QuestionId,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { ExternalLink } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { toolName } from "../../lib/tool-name.ts";
import { ImageGallery } from "../../render/ImageGallery.tsx";
import { MarkdownLink } from "../../render/MarkdownLink.tsx";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { getRoute, navigate } from "../../router-store.ts";
import { codeModeModel, codeModeSummary } from "../../tool-inspector/codemode.ts";
import { Button } from "../../ui/index.ts";
import { ToolLine, type ToolLineState } from "../../ui/ToolLine.tsx";
import { type Context, taskTarget } from "./context.tsx";
import { InlineDetail } from "./InlineDetail.tsx";
import { labels } from "./labels.ts";
import { messageAttachments } from "./messages.ts";
import { messageOrigin, type ToolStep } from "./timeline.ts";
import { useLineClipped } from "./use-line-clip.ts";
import {
  closeWorkerTasks,
  outputPreview,
  stepMatchesReveal,
  summaryCoversBodyText,
  toolInputDetail,
  toolItemState,
  toolLineContent,
  workerIds,
  workerMessageText,
  workerToolLine,
} from "./work-model.ts";

const LazyCodeModePreview = lazy(() =>
  import("../../tool-inspector/CodeModePreview.tsx").then((module) => ({
    default: module.CodeModePreview,
  })),
);

export type InspectHandler = (step: ToolStep, childId?: string) => void;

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
        {questionId} <ExternalLink size={12} />
      </Button>
    );
  if (BackgroundTaskId.is(taskId))
    return (
      <Button size="sm" onClick={() => navigate(taskTarget(context, taskId))}>
        {t.log} · {taskId} <ExternalLink size={12} />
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
      {ticketId} <ExternalLink size={12} />
    </Button>
  );
}

function WorkerToolBody({
  step,
  context,
  onInspect,
  headerText,
  headerClipped,
}: {
  step: ToolStep;
  context: Context;
  onInspect: InspectHandler;
  headerText: string;
  headerClipped: boolean;
}) {
  const t = labels[useLocale()];
  const args = step.args ?? {};
  const state = toolItemState(step);
  const details = step.details && typeof step.details === "object" ? step.details : undefined;
  const { workerId, ticketId } = workerIds(step);

  const messageText = workerMessageText(step);
  const dispatchText = step.dispatchNote?.text;
  const showExtraDispatch =
    Boolean(dispatchText?.trim()) && dispatchText?.trim() !== messageText.trim();

  const tasks = closeWorkerTasks(step.details);
  const closeBusy =
    args.action === "close" && details && "closed" in details && details.closed === false;
  const closeOk = args.action === "close" && state === "done" && !closeBusy;
  const errorText =
    state === "failed" || state === "cancelled" ? extractContentText(step.output).trim() : "";
  const { images } = messageAttachments(context.projectId, undefined, step.output, t.image);

  const body = closeBusy ? (
    tasks.length ? (
      <ul className="cg-task-list">
        {tasks.map((task) => (
          <li key={task.id}>
            <code className="cg-task-id">{task.id}</code>
            <span className="cg-task-status">{task.status}</span>
            <code>{task.command}</code>
          </li>
        ))}
      </ul>
    ) : (
      <p className="cg-fact">{t.workerCloseBusy}</p>
    )
  ) : closeOk ? (
    <p className="cg-fact">{t.workerClosedShort}</p>
  ) : (
    <>
      {errorText && <pre className="cg-preview-pre">{errorText}</pre>}
      {messageText && !summaryCoversBodyText(messageText, headerText, headerClipped) && (
        <div className="cg-md-body">
          <MarkdownView
            projectId={context.projectId}
            source={messageOrigin(step.dispatchNote ?? step)}
            text={messageText}
          />
        </div>
      )}
      {showExtraDispatch && dispatchText && (
        <>
          <span className="cg-part-label">{t.dispatch}</span>
          <div className="cg-md-body">
            <MarkdownView
              projectId={context.projectId}
              source={messageOrigin(step.dispatchNote ?? step)}
              text={dispatchText}
            />
          </div>
        </>
      )}
      {images.length > 0 && <ImageGallery images={images} />}
    </>
  );

  return (
    <InlineDetail
      quoteId={step.resultId ?? step.entryId}
      footer={
        <>
          {TicketId.is(ticketId) && (
            <Button
              size="sm"
              onClick={() =>
                navigate({
                  projectId: context.projectId,
                  view: "ticket",
                  ticketId,
                  workerId: WorkerId.is(workerId) ? workerId : undefined,
                })
              }
            >
              {WorkerId.is(workerId) ? `${t.openWorkerChat} ${workerId}` : `${ticketId}`}{" "}
              <ExternalLink size={12} />
            </Button>
          )}
          <Button size="sm" onClick={() => onInspect(step)}>
            {t.viewDetail}
          </Button>
        </>
      }
    >
      {body}
    </InlineDetail>
  );
}

function OrdinaryToolBody({
  step,
  context,
  onInspect,
  headerText,
  headerClipped,
}: {
  step: ToolStep;
  context: Context;
  onInspect: InspectHandler;
  headerText: string;
  headerClipped: boolean;
}) {
  const t = labels[useLocale()];
  const inputText = toolInputDetail(step, { headerText, headerClipped });
  const out = outputPreview(step.output);
  const { images } = messageAttachments(context.projectId, undefined, step.output, t.image);
  return (
    <InlineDetail
      quoteId={step.resultId ?? step.entryId}
      footer={
        <>
          {out.truncated && (
            <span className="cg-preview-cut">
              {t.previewTruncated(out.totalLines, out.totalChars)}
            </span>
          )}
          <ToolLinks context={context} step={step} />
          <Button size="sm" onClick={() => onInspect(step)}>
            {t.viewDetail}
          </Button>
        </>
      }
    >
      {step.exitCode !== undefined && step.exitCode !== 0 && headerClipped && (
        <p className="cg-fact">
          {t.exit} {step.exitCode}
        </p>
      )}
      {step.name === "open" && typeof step.args?.ref === "string" && (
        <p className="cg-fact">
          <MarkdownLink projectId={context.projectId} href={step.args.ref}>
            {step.args.ref}
          </MarkdownLink>
        </p>
      )}
      {out.text && <pre className="cg-preview-pre">{out.text}</pre>}
      {inputText && (
        <>
          <span className="cg-part-label">{t.args}</span>
          <pre className="cg-preview-pre">{inputText}</pre>
        </>
      )}
      <ImageGallery images={images} />
    </InlineDetail>
  );
}

function codeModeToolState(step: ToolStep): ToolLineState {
  const script = codeModeModel(step).scriptState;
  if (script === "running") return "running";
  if (script === "waiting") return "waiting";
  if (script === "failed") return "failed";
  if (script === "cancelled") return "cancelled";
  return "done";
}

export function ToolItem({
  step,
  context,
  reveal,
  onInspect,
}: {
  step: ToolStep;
  context: Context;
  reveal?: number;
  onInspect: InspectHandler;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const [open, setOpen] = useState(false);
  const [handledReveal, setHandledReveal] = useState<number>();
  const matches = stepMatchesReveal(step, reveal);
  if (reveal !== handledReveal) {
    setHandledReveal(reveal);
    if (reveal !== undefined && matches) setOpen(true);
  }

  const workerLine = step.name === "worker" ? workerToolLine(step, locale) : undefined;
  const lineContent = workerLine ? workerLine.content : toolLineContent(step, t.exit);
  const unitRef = useRef<HTMLDivElement>(null);
  const headerClipped = useLineClipped(unitRef, ".tl-content", lineContent, open);

  if (step.name === "codemode") {
    return (
      <div
        className="cg-unit"
        data-entry-id={step.entryId}
        data-result-id={step.resultId}
        data-revealed={matches || undefined}
        data-codemode="true"
      >
        <ToolLine
          state={codeModeToolState(step)}
          type="CodeMode"
          content={codeModeSummary(step, locale)}
          expanded={open}
          onClick={() => setOpen(!open)}
        />
        {open && (
          <InlineDetail quoteId={step.resultId ?? step.entryId}>
            <Suspense fallback={null}>
              <LazyCodeModePreview step={step} onInspect={(childId) => onInspect(step, childId)} />
            </Suspense>
          </InlineDetail>
        )}
      </div>
    );
  }

  const dispatchAnchor =
    step.dispatchNote?.entryId !== undefined && step.dispatchNote.entryId !== step.entryId
      ? step.dispatchNote.entryId
      : undefined;

  return (
    <div
      ref={unitRef}
      className="cg-unit"
      data-entry-id={step.entryId}
      data-result-id={step.resultId}
      data-revealed={matches || undefined}
      {...(step.name === "worker" && typeof step.args?.action === "string"
        ? { "data-worker-action": step.args.action }
        : {})}
    >
      <ToolLine
        state={workerLine ? workerLine.state : toolItemState(step)}
        type={workerLine ? workerLine.type : toolName(step.name, locale)}
        content={lineContent}
        mono={workerLine ? workerLine.mono : true}
        expanded={open}
        onClick={() => setOpen(!open)}
      />
      {dispatchAnchor !== undefined && (
        <span className="cg-locate-point" data-entry-id={dispatchAnchor} />
      )}
      {open &&
        (step.name === "worker" ? (
          <WorkerToolBody
            step={step}
            context={context}
            onInspect={onInspect}
            headerText={lineContent}
            headerClipped={headerClipped}
          />
        ) : (
          <OrdinaryToolBody
            step={step}
            context={context}
            onInspect={onInspect}
            headerText={lineContent}
            headerClipped={headerClipped}
          />
        ))}
    </div>
  );
}
