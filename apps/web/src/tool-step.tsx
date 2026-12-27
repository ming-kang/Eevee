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

export const ToolView = memo(function ToolView({
  step,
  matchKey,
  live = false,
}: {
  step: ToolStep;
  matchKey?: string;
  live?: boolean;
}) {
  const { t, locale } = useI18n();
  const env = useRichMarkdown();
  const handoffTaskId = shellHandoffTaskId(step, live);
  const reveal = matchKey === step.key;
  const { label, detail, mono, command, code, given, diff } = stepContent(step, locale);
  const { output } = step;
  const { added, removed } = stepChanges(step);
  const failed = step.status === "failed";
  const failure = failed ? failureOutcome(step, locale) : undefined;
  const expandable = Boolean(command || code || given || diff || output || step.images?.length);
  const [expanded, setExpanded] = useState(false);
  const open = expandable && (reveal || expanded);
  const showChildren = Boolean(step.children?.length) && (open || hasToolMatch(step, matchKey));
  const status = stepStatus(step, locale);
  const target = env && stepTarget(step, env.workspaces);
  const toggle = () => setExpanded(!open);
  const heading = (
    <>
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
        {status && (!failed || open || !failure?.line) && (
          <span className="status tool-status" data-failed={failed || undefined}>
            {status}
          </span>
        )}
      </span>
      {expandable && <ChevronRight className="tool-chevron" aria-hidden="true" />}
    </>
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
      </DeferredBody>
      {!!step.diagnostics?.length && (
        <div className="tool-diagnostics">
          {step.diagnostics.map((diagnostic) => (
            <div
              key={`${diagnostic.severity}:${diagnostic.code ?? ""}:${diagnostic.message}`}
              className="flex flex-wrap items-baseline gap-2"
            >
              <span className="status" data-failed={diagnostic.severity === "error" || undefined}>
                {t(
                  diagnostic.severity === "error"
                    ? "Tool error"
                    : diagnostic.severity === "warn"
                      ? "Tool warning"
                      : "Tool note",
                )}
              </span>
              <span className="whitespace-pre-wrap">{diagnostic.message}</span>
            </div>
          ))}
        </div>
      )}
      {showChildren && (
        <div className="tool-children">
          {step.children?.map((child) => (
            <ToolView key={child.key} step={child} matchKey={matchKey} />
          ))}
        </div>
      )}
      {failed && !open && failure?.line && (
        <button
          type="button"
          className="tool-outcome"
          data-outcome="failed"
          onClick={toggle}
          title={[failure.status, failure.line].filter(Boolean).join("\n") || undefined}
        >
          <OctagonAlert aria-hidden="true" />
          <span>{failure.line}</span>
        </button>
      )}
    </article>
  );
});
