import type { BackgroundTaskId } from "@eevee/protocol";
import { ArrowUpRight, ChevronRight, OctagonAlert, SquareTerminal } from "lucide-react";
import {
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { addressOf } from "./address.ts";
import { CopyButton } from "./copy-button.tsx";
import { duration } from "./duration.ts";
import type { EeveeRef } from "./eevee-links.ts";
import { toActionProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { MessageImages } from "./message-images.tsx";
import { PlaceLink } from "./place-link.tsx";
import { openEeveeRef, type RichMarkdownEnv, useRichMarkdown } from "./rich-markdown.tsx";
import { ShellHandoffContext, shellHandoffProblem, shellHandoffTaskId } from "./shell-handoff.ts";
import { stepTarget, targetName } from "./step-target.ts";
import { showError } from "./toast.ts";
import { backgroundTask, nestedPreview, previewText } from "./tool-evidence.ts";
import { ToolEditEvidence } from "./tool-evidence-diff.tsx";
import { type ToolStep, toolAnchor } from "./transcript.ts";
import { isShell, toolAction } from "./transcript-tools.ts";
import {
  failureOutcome,
  hasToolMatch,
  stepChanges,
  stepContent,
  stepHeading,
  stepStatus,
  toolNotes,
  toolRecordTarget,
} from "./work-summary.ts";

const RUNNING_STATUSES = new Set<ToolStep["status"]>(["preparing", "pending", "running"]);
const PINNED_SLACK_PX = 24;

function PreviewText({
  text,
  fromEnd = false,
  kind,
}: {
  text: string;
  fromEnd?: boolean;
  kind: "command" | "input" | "output" | "script";
}) {
  const { t } = useI18n();
  const preview = previewText(text, fromEnd);
  const output = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const node = output.current;
    if (node && fromEnd && pinned.current) node.scrollTop = node.scrollHeight;
  });
  return (
    <div className="tool-block">
      <pre
        ref={output}
        className="tool-preview"
        data-kind={kind}
        onScroll={({ currentTarget: node }) => {
          pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < PINNED_SLACK_PX;
        }}
      >
        {fromEnd && preview.shortened && "…\n"}
        {preview.text}
        {!fromEnd && preview.shortened && "\n…"}
      </pre>
      {(kind === "command" || kind === "output") && (
        <CopyButton
          label={kind === "command" ? "Copy command" : "Copy output"}
          text={text}
          className="tool-copy"
        />
      )}
      {preview.shortened && <div className="tool-caption">{t("Preview shortened")}</div>}
    </div>
  );
}

function StepLink({ target, env }: { target: EeveeRef; env: RichMarkdownEnv }) {
  const { t } = useI18n();
  const label = t("Open {name}", { name: targetName(target) });
  return (
    <PlaceLink
      className="tool-open"
      href={addressOf(target, env.projectId)}
      aria-label={label}
      title={label}
      open={() => openEeveeRef(env, target)}
    >
      <ArrowUpRight />
    </PlaceLink>
  );
}

function DeferredBody({ open, children }: { open: boolean; children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (!open) setReady(false);
  }
  useEffect(() => {
    if (!open || ready) return;
    const frame = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(frame);
  }, [open, ready]);
  if (!open) return null;
  if (!ready) return <div className="tool-body-pending" aria-hidden="true" />;
  return children;
}

function ShellHandoffButton({ taskId }: { taskId: BackgroundTaskId }) {
  const { t } = useI18n();
  const handoff = useContext(ShellHandoffContext);
  const [busy, setBusy] = useState(false);
  if (!handoff) return null;
  return (
    <button
      type="button"
      className="tool-handoff"
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={async () => {
        setBusy(true);
        try {
          await handoff(taskId);
        } catch (error) {
          showError("Action failed: {message}", shellHandoffProblem(toActionProblem(error)));
        } finally {
          setBusy(false);
        }
      }}
    >
      <SquareTerminal aria-hidden="true" />
      <span>{t(busy ? "Moving to background…" : "Move to background")}</span>
    </button>
  );
}

export function ToolNotes({
  step,
  visibleOutput,
}: {
  step: Pick<ToolStep, "output" | "details" | "diagnostics">;
  visibleOutput?: string;
}) {
  const { t } = useI18n();
  const notes = toolNotes(step, visibleOutput);
  if (!notes.partial && !notes.warnings.length && !notes.errors.length) return null;
  return (
    <div className="tool-notes">
      {notes.partial && <span>{t("Partial output shown")}</span>}
      {notes.warnings.map((message) => (
        <span key={message}>{message}</span>
      ))}
      {notes.errors.map((message) => (
        <span key={message} data-tone="error">
          {message}
        </span>
      ))}
    </div>
  );
}

type ToolViewProps = {
  step: ToolStep;
  matchKey?: string;
  live?: boolean;
  onOpenRecord?: (step: ToolStep) => void;
  onOpenTask?: (taskId: BackgroundTaskId) => void;
};

export function NestedCalls({
  step,
  matchKey,
  expanded,
}: {
  step: ToolStep;
  matchKey?: string;
  expanded?: boolean;
}) {
  const { t } = useI18n();
  const [count, setCount] = useState(expanded ? 10 : 0);
  const calls = step.children ?? [];
  if (!calls.length) return null;
  const shown = nestedPreview(calls, count, matchKey);
  return (
    <div className="tool-children">
      {shown.map((child) => (
        <ToolView key={child.key} step={child} matchKey={matchKey} />
      ))}
      <div className="tool-record-actions">
        {shown.length < calls.length && (
          <button type="button" onClick={() => setCount(count + 10)}>
            {count ? t("Show more") : t("Tool calls")} · {calls.length - shown.length}
          </button>
        )}
        {count > 0 && (
          <button type="button" onClick={() => setCount(0)}>
            {t("Hide tool details")}
          </button>
        )}
      </div>
    </div>
  );
}

function ToolBody({ step, matchKey, onOpenTask, onOpenRecord }: ToolViewProps) {
  const { t } = useI18n();
  const { command, code, input, edit, output } = stepContent(step);
  const taskId = backgroundTask(step);
  const failed = step.status === "failed";
  const notes = (
    <ToolNotes step={step} visibleOutput={previewText(output, isShell(step.name)).text} />
  );
  const result = (
    <>
      {step.images && <MessageImages images={step.images} />}
      {output && <PreviewText kind="output" text={output} fromEnd={isShell(step.name)} />}
    </>
  );
  return (
    <>
      {failed && notes}
      {command && <PreviewText kind="command" text={command} />}
      {failed && result}
      {edit && <ToolEditEvidence step={step} evidence={edit} />}
      {input && (
        <>
          {input.label && <div className="tool-caption">{t(input.label)}</div>}
          {input.text ? (
            <PreviewText kind="input" text={input.text} />
          ) : (
            <div className="tool-caption">{t("Empty content")}</div>
          )}
        </>
      )}
      {!failed && result}
      {!failed && notes}
      {step.status === "done" &&
        !output &&
        !input &&
        !edit &&
        !taskId &&
        !step.images?.length &&
        !step.children?.length && (
          <div className="tool-caption">{t("Tool returned no text output.")}</div>
        )}
      {step.children?.length ? <NestedCalls step={step} matchKey={matchKey} /> : null}
      {code && (
        <details className="tool-script" open={step.key === matchKey || undefined}>
          <summary>{t("Script")}</summary>
          <PreviewText kind="script" text={code} />
        </details>
      )}
      {(onOpenRecord || taskId) && (
        <div className="tool-record-actions">
          {taskId &&
            (onOpenTask ? (
              <button type="button" onClick={() => onOpenTask(taskId)}>
                <SquareTerminal />
                {taskId}
              </button>
            ) : (
              <span>{taskId}</span>
            ))}
          {onOpenRecord && (
            <button type="button" onClick={() => onOpenRecord(step)}>
              {t("View call record")} <ArrowUpRight />
            </button>
          )}
        </div>
      )}
    </>
  );
}

export const ToolView = memo(function ToolView({
  step,
  matchKey,
  live = false,
  onOpenRecord,
  onOpenTask,
}: ToolViewProps) {
  const { locale } = useI18n();
  const env = useRichMarkdown();
  const handoffTaskId = shellHandoffTaskId(step, live);
  const reveal = matchKey === step.key;
  const { label, detail, mono } = stepHeading(step, locale);
  const { added, removed } = stepChanges(step);
  const failed = step.status === "failed";
  const record = onOpenRecord && toolRecordTarget(step) ? onOpenRecord : undefined;
  const { args, output } = step;
  const expandable = Boolean(
    record ||
      output ||
      step.images?.length ||
      step.diagnostics?.length ||
      step.children?.length ||
      step.details ||
      args?.command ||
      args?.code ||
      args?.edits ||
      args?.oldText ||
      args?.content !== undefined ||
      args?.message ||
      args?.prompt ||
      (args && (step.name.startsWith("mcp__") || !toolAction(step.name, step))),
  );
  const [expanded, setExpanded] = useState(false);
  const open = expandable && (reveal || expanded || hasToolMatch(step, matchKey));
  const failure = failed && !open ? failureOutcome(step, locale) : undefined;
  const outcomeLine = failure && (toolNotes(step).errors[0] || failure.line).slice(0, 320);
  const status =
    failure?.status ??
    stepStatus(
      step,
      locale,
      open && isShell(step.name) ? previewText(output, true).text : undefined,
    );
  const target = env && stepTarget(step, env.workspaces);
  const toggle = () => setExpanded(!open);
  const heading = (
    <span className="tool-heading-line">
      <span className="tool-name" title={step.name}>
        {label}
      </span>
      {detail && !(open && mono && args?.command) && (
        <code className="tool-summary" data-mono={mono || undefined} title={detail}>
          {detail.slice(0, 512)}
        </code>
      )}
      <span className="tool-meta">
        {added + removed > 0 && (
          <code className="tool-diffstat">
            <span data-added>+{added}</span> <span data-removed>−{removed}</span>
          </code>
        )}
        {step.durationMs !== undefined && step.durationMs >= 1000 && (
          <span className="tool-duration tabular-nums">{duration(step.durationMs)}</span>
        )}
        {status && !outcomeLine && (
          <span className="status tool-status" data-failed={failed || undefined}>
            {status}
          </span>
        )}
      </span>
      {expandable && <ChevronRight className="tool-chevron" aria-hidden="true" />}
    </span>
  );
  return (
    <article
      className="worked-step"
      data-transcript-key={step.key}
      data-reading-key={toolAnchor(step)}
      data-match={reveal || undefined}
      data-running={RUNNING_STATUSES.has(step.status) || undefined}
      data-open={open || undefined}
    >
      <div className="tool-row">
        {expandable ? (
          <button type="button" className="tool-heading" aria-expanded={open} onClick={toggle}>
            {heading}
            {outcomeLine && (
              <span
                className="tool-outcome"
                data-outcome="failed"
                title={[status, outcomeLine].filter(Boolean).join("\n")}
              >
                <OctagonAlert aria-hidden="true" />
                <span>{outcomeLine}</span>
              </span>
            )}
          </button>
        ) : (
          <div className="tool-heading">{heading}</div>
        )}
        {handoffTaskId && <ShellHandoffButton taskId={handoffTaskId} />}
        {target && <StepLink target={target} env={env} />}
      </div>
      <DeferredBody open={open}>
        <ToolBody step={step} matchKey={matchKey} onOpenRecord={record} onOpenTask={onOpenTask} />
      </DeferredBody>
    </article>
  );
});
