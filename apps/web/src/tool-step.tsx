import type { BackgroundTaskId } from "@eevee/protocol";
import { ArrowUpRight, ChevronRight, FileText, OctagonAlert, SquareTerminal } from "lucide-react";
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
import { ToolResultRows } from "./tool-result-rows.tsx";
import { type OpenRecord, toolStepAction } from "./tool-step-action.ts";
import { type ToolStep, toolAnchor } from "./transcript.ts";
import { isShell } from "./transcript-tools.ts";
import {
  failureOutcome,
  hasToolMatch,
  stepChanges,
  stepContent,
  stepHeading,
  stepStatus,
  toolNotes,
} from "./work-summary.ts";

const RUNNING_STATUSES = new Set<ToolStep["status"]>(["preparing", "pending", "running"]);
const PINNED_SLACK_PX = 24;

function PreviewText({
  text,
  fromEnd = false,
  prose,
  kind,
}: {
  text: string;
  fromEnd?: boolean;
  prose?: boolean;
  kind: "command" | "input" | "output" | "script";
}) {
  const { t } = useI18n();
  const preview = previewText(text, fromEnd);
  const output = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const node = output.current;
    if (node && fromEnd && pinned.current && !node.closest('.transcript-frame[data-mode="chat"]'))
      node.scrollTop = node.scrollHeight;
  });
  return (
    <div className="tool-block">
      <pre
        ref={output}
        className="tool-preview"
        data-kind={kind}
        data-prose={prose || undefined}
        onScroll={({ currentTarget: node }) => {
          if (fromEnd && !node.closest('.transcript-frame[data-mode="chat"]'))
            pinned.current =
              node.scrollHeight - node.scrollTop - node.clientHeight < PINNED_SLACK_PX;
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
      href={addressOf(target, env.projectId, undefined, env.workspaces)}
      aria-label={label}
      title={label}
      open={() => openEeveeRef(env, target)}
    >
      <ArrowUpRight />
    </PlaceLink>
  );
}

function DeferredBody({
  open,
  reveal,
  children,
}: {
  open: boolean;
  reveal: boolean;
  children: ReactNode;
}) {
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
  if (!ready && !reveal) return <div className="tool-body-pending" aria-hidden="true" />;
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
  flashing?: boolean;
  matchKey?: string;
  live?: boolean;
  chat?: boolean;
  onOpenRecord?: OpenRecord;
  jumpResult?: (key: string) => void;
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

function ToolBody({ step, matchKey, onOpenTask, jumpResult }: ToolViewProps) {
  const { t, locale } = useI18n();
  const { command, code, input, edit, output, results } = stepContent(step, locale);
  const prose =
    step.name === "read"
      ? typeof step.args?.path === "string" && /^(?:eevee:)|\.(?:txt|md|mdx)$/i.test(step.args.path)
      : !isShell(step.name) && !step.runsCode && step.name !== "tasks";
  const taskId = backgroundTask(step);
  const failed = step.status === "failed";
  const notes = (
    <ToolNotes step={step} visibleOutput={previewText(output, isShell(step.name)).text} />
  );
  const result = (
    <>
      {step.images && <MessageImages images={step.images} />}
      {results && (
        <ToolResultRows results={results} reveal={matchKey === step.key} jump={jumpResult} />
      )}
      {output && (
        <PreviewText kind="output" text={output} fromEnd={isShell(step.name)} prose={prose} />
      )}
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
            <PreviewText
              kind="input"
              text={input.text}
              prose={
                step.name === "worker" || step.name === "message_router" || step.name === "ticket"
              }
            />
          ) : (
            <div className="tool-caption">{t("Empty content")}</div>
          )}
        </>
      )}
      {!failed && result}
      {!failed && notes}
      {step.status === "done" &&
        !output &&
        !results &&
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
      {taskId && (
        <div className="tool-record-actions">
          {onOpenTask ? (
            <button type="button" onClick={() => onOpenTask(taskId)}>
              <SquareTerminal />
              {taskId}
            </button>
          ) : (
            <span>{taskId}</span>
          )}
        </div>
      )}
    </>
  );
}

export const ToolView = memo(function ToolView({
  step,
  flashing,
  matchKey,
  live = false,
  chat = false,
  onOpenRecord,
  jumpResult,
  onOpenTask,
}: ToolViewProps) {
  const { t, locale } = useI18n();
  const env = useRichMarkdown();
  const handoffTaskId = shellHandoffTaskId(step, live);
  const reveal = matchKey === step.key;
  const { label, detail, mono } = stepHeading(step, locale);
  const { added, removed } = stepChanges(step);
  const failed = step.status === "failed";
  const { args, output } = step;
  const action = toolStepAction(step, chat, onOpenRecord);
  const inline = action.kind === "inline";
  const task = action.kind === "record" && backgroundTask(step);
  const [expanded, setExpanded] = useState(false);
  const open = inline && (reveal || expanded || hasToolMatch(step, matchKey));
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
      {inline && <ChevronRight className="tool-chevron" aria-hidden="true" />}
      <span className="tool-name" title={label}>
        {label}
      </span>
      {detail && !(open && mono && args?.command) && (
        <code className="tool-summary" data-mono={mono || undefined} title={detail}>
          {target?.kind === "file" ? (
            <span className="tool-path-tail">
              <bdi dir="ltr">{detail}</bdi>
            </span>
          ) : (
            detail.slice(0, 512)
          )}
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
        {status && (!outcomeLine || !inline) && (
          <span className="status tool-status" data-failed={failed || undefined}>
            {status}
          </span>
        )}
      </span>
    </span>
  );
  return (
    <article
      className="worked-step"
      tabIndex={-1}
      data-flash={flashing || undefined}
      data-transcript-key={step.key}
      data-reading-key={toolAnchor(step)}
      data-match={reveal || undefined}
      data-running={RUNNING_STATUSES.has(step.status) || undefined}
      data-open={open || undefined}
      data-history={(action.kind !== "record" && step.name === "history") || undefined}
      data-file={(action.kind !== "record" && target?.kind === "file") || undefined}
    >
      <div className="tool-row">
        {action.kind === "record" ? (
          <button
            type="button"
            className="tool-heading"
            data-record
            title={[t("View call record"), outcomeLine].filter(Boolean).join(" · ")}
            onClick={action.record}
          >
            {heading}
            <span className="sr-only">{t("View call record")}</span>
          </button>
        ) : inline ? (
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
        {task && onOpenTask && (
          <button
            type="button"
            className="tool-open cursor-pointer"
            title={task}
            aria-label={t("Open {name}", { name: task })}
            onClick={() => onOpenTask(task)}
          >
            <SquareTerminal aria-hidden="true" />
          </button>
        )}
        {open && action.record && (
          <button
            type="button"
            className="tool-open tool-record"
            title={t("View call record")}
            aria-label={t("View call record")}
            onClick={action.record}
          >
            <FileText aria-hidden="true" />
          </button>
        )}
        {target && <StepLink target={target} env={env} />}
      </div>
      <DeferredBody open={open} reveal={matchKey !== undefined}>
        <ToolBody step={step} matchKey={matchKey} jumpResult={jumpResult} onOpenTask={onOpenTask} />
      </DeferredBody>
    </article>
  );
});
