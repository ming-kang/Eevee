import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState } from "react";
import { pickLabel, useLocale } from "../../i18n.ts";
import type { ToolInspectorRequest } from "../../tool-inspector/ToolInspectorDialog.tsx";
import { DisclosureArrow } from "../../ui/DisclosureArrow.tsx";
import { ToolLine, ToolLineStatus } from "../../ui/ToolLine.tsx";
import type { Context } from "./context.tsx";
import { DecisionCard } from "./DecisionCard.tsx";
import { labels } from "./labels.ts";
import { type InspectHandler, ToolItem } from "./ToolItem.tsx";
import type { ProcessRow, Step } from "./timeline.ts";
import { useDetailWheel } from "./use-detail-wheel.ts";
import { WorkDispatchItem, WorkNoticeItem, WorkTaskItem } from "./WorkItems.tsx";
import {
  hiddenAnchorSteps,
  stepMatchesReveal,
  toolInspectorRequest,
  visibleWorkSteps,
  workSummary,
} from "./work-model.ts";
import "./group.css";

const LazyToolInspector = lazy(() =>
  import("../../tool-inspector/ToolInspectorDialog.tsx").then((module) => ({
    default: module.ToolInspectorDialog,
  })),
);

function LiveThinkingItem({ step }: { step: Extract<Step, { kind: "thinking" }> }) {
  const t = labels[useLocale()];
  return (
    <div className="cg-unit" data-entry-id={step.entryId}>
      <ToolLine state="running" type="Thinking" content={t.thinkingActive} mono={false} />
    </div>
  );
}

export function ProcessGroup({
  row,
  context,
  reveal,
  partial,
  initiallyOpen = false,
}: {
  row: ProcessRow;
  initiallyOpen?: boolean;
  partial?: boolean;
  context: Context;
  reveal?: number;
}) {
  const locale = useLocale();
  const category = row.category ?? "work";
  const visible = useMemo(() => visibleWorkSteps(row.steps), [row.steps]);
  const anchors = useMemo(() => hiddenAnchorSteps(row.steps), [row.steps]);
  const matches =
    (reveal !== undefined && row.entryId === reveal) ||
    row.steps.some((step) => stepMatchesReveal(step, reveal));
  const showGroup = visible.length > 1;
  const [open, setOpen] = useState(initiallyOpen);
  const [handledReveal, setHandledReveal] = useState<number>();
  const [wasMulti, setWasMulti] = useState(showGroup);
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodyActiveRef = useRef(false);
  const [inspector, setInspector] = useState<{
    open: boolean;
    request?: ToolInspectorRequest;
  }>({ open: false });

  if (showGroup !== wasMulti) {
    setWasMulti(showGroup);
    if (showGroup && bodyActiveRef.current) setOpen(true);
  }
  if (reveal !== handledReveal) {
    setHandledReveal(reveal);
    if (reveal !== undefined && matches) setOpen(true);
  }

  useLayoutEffect(() => {
    if (!showGroup || !open || reveal === undefined || !bodyRef.current || visible.length === 0)
      return;
    const scrollInner = () => {
      const body = bodyRef.current;
      if (!body) return;
      const target = body.querySelector<HTMLElement>(
        `[data-entry-id="${reveal}"], [data-result-id="${reveal}"]`,
      );
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const bodyRect = body.getBoundingClientRect();
      if (rect.top < bodyRect.top + 4 || rect.bottom > bodyRect.bottom - 4) {
        body.scrollTop += rect.top - bodyRect.top - 8;
      }
    };
    scrollInner();
    const frame = requestAnimationFrame(scrollInner);
    return () => cancelAnimationFrame(frame);
  }, [showGroup, open, reveal, visible.length]);

  useDetailWheel(bodyRef, !showGroup || open);

  const onInspect: InspectHandler = (step, childId) => {
    const request =
      childId !== undefined
        ? toolInspectorRequest(step, context, childId)
        : toolInspectorRequest(step, context);
    setInspector({ open: true, request });
  };

  let content: React.ReactNode;
  if (category === "decision") {
    const step = row.steps.find(
      (item) =>
        item.kind === "tool" && (item.name === "ask_user" || item.name === "withdraw_question"),
    );
    const primary = step && step.kind === "tool" ? step : undefined;
    content = primary ? (
      <div className="cg-decision-wrap">
        <DecisionCard
          step={primary}
          context={context}
          fallbackAnswers={row.answers}
          reveal={reveal}
        />
        {row.steps
          .filter((extra) => extra.key !== primary.key)
          .map((extra) => (
            <span
              key={extra.key}
              className="cg-locate-point"
              data-entry-id={extra.entryId}
              data-result-id={extra.kind === "tool" ? extra.resultId : undefined}
            />
          ))}
      </div>
    ) : null;
  } else {
    const head = workSummary(row.steps, locale);
    content = (
      <div className="cg" data-group-category={category} data-item-count={visible.length}>
        {showGroup && (
          <button
            type="button"
            className="cg-group-head"
            data-state={head.state}
            aria-expanded={open}
            aria-busy={head.state === "running" || undefined}
            onClick={() => setOpen((prev) => !prev)}
          >
            <DisclosureArrow />
            <ToolLineStatus state={head.state} />
            <span className="cg-group-summary">
              {partial && pickLabel(locale, "已加载：", "Loaded: ")}
              {head.summary}
            </span>
          </button>
        )}
        {(showGroup ? open : true) && (
          <div
            ref={bodyRef}
            className={showGroup ? "cg-body" : "cg-body cg-body-flat"}
            data-group-body={showGroup ? category : undefined}
            onFocusCapture={() => {
              bodyActiveRef.current = true;
            }}
            onClickCapture={() => {
              bodyActiveRef.current = true;
            }}
          >
            {visible.map((step) => {
              const itemReveal = stepMatchesReveal(step, reveal) ? reveal : undefined;
              if (step.kind === "thinking") return <LiveThinkingItem key={step.key} step={step} />;
              if (step.kind === "tool")
                return (
                  <ToolItem
                    key={step.key}
                    step={step}
                    context={context}
                    reveal={itemReveal}
                    onInspect={onInspect}
                  />
                );
              if (step.kind === "task")
                return (
                  <WorkTaskItem key={step.key} item={step} context={context} reveal={itemReveal} />
                );
              if (step.kind === "dispatch")
                return (
                  <WorkDispatchItem
                    key={step.key}
                    step={step}
                    context={context}
                    reveal={itemReveal}
                  />
                );
              if (step.kind === "notice")
                return (
                  <WorkNoticeItem
                    key={step.key}
                    row={step}
                    projectId={context.projectId}
                    reveal={itemReveal}
                  />
                );
              return null;
            })}
            {anchors.map((anchor) => (
              <span
                key={anchor.key}
                className="cg-locate-point"
                data-entry-id={anchor.entryId}
                data-result-id={anchor.resultId}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      {content}
      {inspector.request && (
        <Suspense fallback={null}>
          <LazyToolInspector
            open={inspector.open}
            onClose={() => setInspector((prev) => ({ ...prev, open: false }))}
            projectId={context.projectId}
            request={inspector.request}
          />
        </Suspense>
      )}
    </>
  );
}
