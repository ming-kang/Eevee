import { BackgroundTaskId, QuestionId, TicketId, WorkerId } from "@eevee/protocol";
import { ExternalLink } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { toolName } from "../../lib/tool-name.ts";
import { ImageGallery } from "../../render/ImageGallery.tsx";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { getRoute, navigate } from "../../router-store.ts";
import { codeModeModel, codeModeSummary } from "../../tool-inspector/codemode.ts";
import { Button } from "../../ui/index.ts";
import { ToolLine, type ToolLineState } from "../../ui/ToolLine.tsx";
import { type Context, taskTarget } from "./context.tsx";
import { labels } from "./labels.ts";
import { messageAttachments } from "./messages.ts";
import type { ToolStep } from "./timeline.ts";
import {
  inputPreview,
  outputPreview,
  stepMatchesReveal,
  toolItemState,
  toolLineContent,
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

function OrdinaryToolBody({
  step,
  context,
  onInspect,
}: {
  step: ToolStep;
  context: Context;
  onInspect: InspectHandler;
}) {
  const t = labels[useLocale()];
  const input = inputPreview(step.args);
  const out = outputPreview(step.output);
  const { images } = messageAttachments(context.projectId, undefined, step.output, t.image);
  const cut = out.truncated ? out : input?.truncated ? input : undefined;
  return (
    <div className="cg-inline-detail" data-ct-quote={step.resultId ?? step.entryId}>
      <div className="cg-inline-actions">
        <ToolLinks context={context} step={step} />
      </div>
      {step.exitCode !== undefined && (
        <p className="cg-fact">
          {t.exit} {step.exitCode}
        </p>
      )}
      {input && (
        <>
          <strong className="cg-part-label">{t.args}</strong>
          <pre className="cg-preview-pre">{input.text}</pre>
        </>
      )}
      {out.text && (
        <>
          <strong className="cg-part-label">{t.output}</strong>
          <pre className="cg-preview-pre">{out.text}</pre>
        </>
      )}
      {step.dispatchNote && (
        <>
          <strong className="cg-part-label">{t.dispatch}</strong>
          <div className="cg-md-body">
            <MarkdownView projectId={context.projectId} text={step.dispatchNote.text} />
          </div>
        </>
      )}
      <ImageGallery images={images} />
      <div className="cg-inline-actions">
        {cut && (
          <span className="cg-preview-cut">
            {t.previewTruncated(cut.totalLines, cut.totalChars)}
          </span>
        )}
        <Button size="sm" onClick={() => onInspect(step)}>
          {t.viewDetail}
        </Button>
      </div>
    </div>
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
        {step.dispatchNote?.entryId !== undefined && (
          <span className="cg-locate-point" data-entry-id={step.dispatchNote.entryId} />
        )}
        {open && (
          <Suspense fallback={null}>
            <LazyCodeModePreview step={step} onInspect={(childId) => onInspect(step, childId)} />
          </Suspense>
        )}
      </div>
    );
  }

  return (
    <div
      className="cg-unit"
      data-entry-id={step.entryId}
      data-result-id={step.resultId}
      data-revealed={matches || undefined}
    >
      <ToolLine
        state={toolItemState(step)}
        type={toolName(step.name)}
        content={toolLineContent(step, t.exit)}
        expanded={open}
        onClick={() => setOpen(!open)}
      />
      {step.dispatchNote?.entryId !== undefined && (
        <span className="cg-locate-point" data-entry-id={step.dispatchNote.entryId} />
      )}
      {open && <OrdinaryToolBody step={step} context={context} onInspect={onInspect} />}
    </div>
  );
}
