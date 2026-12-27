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
import { type ToolStep, toolAnchor } from "./transcript.ts";
import {
  failureOutcome,
  hasToolMatch,
  stepChanges,
  stepContent,
  stepStatus,
  toolNotes,
} from "./work-summary.ts";

const RUNNING_STATUSES = new Set<ToolStep["status"]>(["preparing", "pending", "running"]);
const PINNED_SLACK_PX = 24;

function CommandText({ text }: { text: string }) {
  return (
    <div className="tool-block">
      <pre className="tool-preview tool-command">{text}</pre>
      <CopyButton label="Copy command" text={text} className="tool-copy" />
    </div>
  );
}

function OutputText({ text, fromEnd }: { text: string; fromEnd: boolean }) {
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
        onScroll={({ currentTarget: node }) => {
          pinned.current = node.scrollHeight - node.scrollTop - node.clientHeight < PINNED_SLACK_PX;
        }}
      >
        {text}
      </pre>
      <CopyButton label="Copy output" text={text} className="tool-copy" />
    </div>
  );
}

function lineChange(line: string) {
  if (line === "\\ No newline at end of file") return "meta";
  if (line.startsWith("@@") || /^(?:---|\+\+\+) /.test(line)) return "header";
  if (line.startsWith("+")) return "added";
  return line.startsWith("-") ? "removed" : undefined;
}

function Diff({ source }: { source: string }) {
  return (
    <pre className="tool-preview">
      {source.split("\n").map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are ordered and can repeat.
        <span key={index} data-change={lineChange(line)}>
          {line}
          {"\n"}
        </span>
      ))}
    </pre>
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
}: {
  step: Pick<ToolStep, "output" | "details" | "diagnostics">;
}) {
  const { t } = useI18n();
  const notes = toolNotes(step);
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

export const ToolView = memo(function ToolView({
  step,
  matchKey,
  live = false,
}: {
  step: ToolStep;
  matchKey?: string;
  live?: boolean;
}) {
  const { locale } = useI18n();
  const env = useRichMarkdown();
  const handoffTaskId = shellHandoffTaskId(step, live);
  const reveal = matchKey === step.key;
  const { label, detail, mono, command, code, given, diff } = stepContent(step, locale);
  const { output } = step;
  const { added, removed } = stepChanges(step);
  const failed = step.status === "failed";
  const notes = toolNotes(step);
  const expandable = Boolean(
    command || code || given || diff || output || step.images?.length || notes.errors.length,
  );
  const [expanded, setExpanded] = useState(false);
  const open = expandable && (reveal || expanded);
  const showChildren = Boolean(step.children?.length) && (open || hasToolMatch(step, matchKey));
  const failure = failed && !open ? failureOutcome(step, locale) : undefined;
  const outcomeLine = failure && (failure.line || notes.errors[0]);
  const status = failure?.status ?? stepStatus(step, locale, open ? output : undefined);
  const target = env && stepTarget(step, env.workspaces);
  const toggle = () => setExpanded(!open);
  const heading = (
    <span className="tool-heading-line">
      <span className="tool-name" title={step.name}>
        {label}
      </span>
      {detail && !(open && command) && (
        <code className="tool-summary" data-mono={mono || undefined} title={detail}>
          {detail}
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
        {command && <CommandText text={command} />}
        {code && <pre className="tool-preview">{code}</pre>}
        {given && <pre className="tool-arguments">{given}</pre>}
        {diff && <Diff source={diff} />}
        {step.images && <MessageImages images={step.images} />}
        {output && <OutputText text={output} fromEnd={!!command} />}
        <ToolNotes step={step} />
      </DeferredBody>
      {showChildren && (
        <div className="tool-children">
          {step.children?.map((child) => (
            <ToolView key={child.key} step={child} matchKey={matchKey} />
          ))}
        </div>
      )}
    </article>
  );
});
