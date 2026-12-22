import { ArrowUpRight, Check, ChevronRight, Copy, OctagonAlert } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { addressOf } from "./address.ts";
import { duration } from "./duration.ts";
import type { EeveeRef } from "./eevee-links.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { MessageImages } from "./message-images.tsx";
import { PlaceLink } from "./place-link.tsx";
import { type RichMarkdownEnv, useRichMarkdown } from "./rich-markdown.tsx";
import { formatRunError } from "./run-feedback.ts";
import { stepTarget } from "./step-target.ts";
import { type ToolStep, toolAnchor } from "./transcript.ts";
import { useCopyFeedback } from "./ui.tsx";
import { lastLine, stepChanges, stepContent, stepStatus } from "./work-summary.ts";

const RUNNING_STATUSES = new Set<ToolStep["status"]>(["preparing", "pending", "running"]);
const PINNED_SLACK_PX = 24;

function CopyText({ text, label, copied }: { text: string; label: LocaleKey; copied: LocaleKey }) {
  const { t } = useI18n();
  const { feedback, copy } = useCopyFeedback(copied);
  const title = t(feedback ?? label);
  return (
    <button
      type="button"
      className="tool-copy"
      aria-label={title}
      title={title}
      onClick={() => void copy(text)}
    >
      {feedback === "Copied" ? <Check /> : <Copy />}
    </button>
  );
}

function CommandText({ text }: { text: string }) {
  return (
    <div className="tool-block">
      <pre className="tool-preview tool-command">{text}</pre>
      <CopyText text={text} label="Copy command" copied="Command copied" />
    </div>
  );
}

function OutputText({ text, fromEnd }: { text: string; fromEnd: boolean }) {
  const output = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new output keeps the end in view.
  useLayoutEffect(() => {
    const node = output.current;
    if (node && fromEnd && pinned.current) node.scrollTop = node.scrollHeight;
  }, [text, fromEnd]);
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
      <CopyText text={text} label="Copy output" copied="Output copied" />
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
  const name =
    target.kind === "file"
      ? target.path
      : target.kind === "worker"
        ? target.workerId
        : target.kind === "ticket"
          ? target.ticketId
          : "";
  const label = t("Open {name}", { name });
  return (
    <PlaceLink
      className="tool-open"
      href={addressOf(target, env.projectId, env.workspaces)}
      aria-label={label}
      title={label}
      open={() => {
        if (target.kind === "file") env.openFileRef(target);
        else if (target.kind !== "message") env.openBoardRef(target);
      }}
    >
      <ArrowUpRight />
    </PlaceLink>
  );
}

export const ToolView = memo(function ToolView({
  step,
  matchKey,
}: {
  step: ToolStep;
  matchKey?: string;
}) {
  const { locale } = useI18n();
  const env = useRichMarkdown();
  const reveal = matchKey === step.key;
  const { label, detail, mono, command, code, given, diff } = stepContent(step, locale);
  const { output } = step;
  const { added, removed } = stepChanges(step);
  const failed = step.status === "failed" && Boolean(output);
  const expandable = Boolean(command || code || given || diff || output);
  const [expanded, setExpanded] = useState(false);
  const open = expandable && (reveal || expanded);
  const status = stepStatus(step, locale);
  const target = env && stepTarget(step, env.workspaces);
  const toggle = () => setExpanded(!open);
  const heading = (
    <>
      <span className="tool-name" title={step.name}>
        {label}
      </span>
      {detail && !(open && command) && (
        <code className="tool-summary" data-mono={mono || undefined}>
          {detail}
        </code>
      )}
      {expandable && <ChevronRight className="tool-chevron" aria-hidden="true" />}
      <span className="tool-meta">
        {added + removed > 0 && (
          <code className="tool-diffstat">
            <span data-added>+{added}</span> <span data-removed>−{removed}</span>
          </code>
        )}
        {step.durationMs !== undefined && step.durationMs >= 1000 && (
          <span className="tool-duration tabular-nums">{duration(step.durationMs)}</span>
        )}
        {status && (!failed || open) && (
          <span className="status tool-status" data-failed={step.status === "failed" || undefined}>
            {status}
          </span>
        )}
      </span>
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
        {target && <StepLink target={target} env={env} />}
      </div>
      {open && command && <CommandText text={command} />}
      {open && code && <pre className="tool-preview">{code}</pre>}
      {open && given && <pre className="tool-arguments">{given}</pre>}
      {open && diff && <Diff source={diff} />}
      {step.images && <MessageImages images={step.images} />}
      {open && output && <OutputText text={output} fromEnd={!!command} />}
      {!!step.children?.length && (
        <div className="tool-children">
          {step.children.map((child) => (
            <ToolView key={child.key} step={child} matchKey={matchKey} />
          ))}
        </div>
      )}
      {failed && !open && (
        <button type="button" className="tool-outcome" data-outcome="failed" onClick={toggle}>
          <OctagonAlert aria-hidden="true" />
          <strong>{status}</strong>
          <span>{formatRunError(command ? lastLine(output) : output).message}</span>
        </button>
      )}
    </article>
  );
});
