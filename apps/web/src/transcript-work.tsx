import {
  Bookmark,
  Check,
  ChevronRight,
  Copy,
  OctagonAlert,
  Reply,
  RotateCcw,
  Wrench,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { formatRunError } from "./run-feedback.ts";
import {
  formatMessageTime,
  type ThoughtStep,
  type ToolStep,
  toolAnchor,
  type Worked,
  workedOpen,
} from "./transcript.ts";
import { Thoughts } from "./transcript-awareness.tsx";
import {
  asRecord,
  diffStats,
  toolAction,
  toolDiff,
  toolInProgress,
  toolSummary,
} from "./transcript-tools.ts";
import { useCopyFeedback } from "./ui.tsx";
import { useShineGate } from "./use-shine-gate.ts";
import { failedSteps, stepHeading, summarizeWork } from "./work-summary.ts";
import { storeWorkedFold, workedFold } from "./worked-folds.ts";

function duration(ms: number) {
  if (ms > 0 && ms < 100) return "<0.1s";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return rest ? `${m}m ${rest}s` : `${m}m`;
}

function formatAssistantMeta(
  t: ReturnType<typeof useI18n>["t"],
  locale: string,
  model?: string,
  durationMs?: number,
  speed?: number,
  tokens?: number,
) {
  return [
    model,
    durationMs !== undefined ? duration(durationMs) : undefined,
    tokens !== undefined
      ? t("{count} tokens", { count: new Intl.NumberFormat(locale).format(tokens) })
      : undefined,
    speed !== undefined ? t("{speed} tok/s", { speed }) : undefined,
  ].filter((part): part is string => Boolean(part));
}

export const MessageActions = memo(function MessageActions({
  text,
  quote,
  mark,
  retry,
  time,
}: {
  text: string;
  quote?: (text: string) => void;
  mark?: () => void;
  retry?: { run: () => void; busy: boolean };
  time?: string;
}) {
  const { t } = useI18n();
  const { feedback, copy } = useCopyFeedback("Reply copied");
  return (
    <div className="message-actions" data-retry={Boolean(retry) || undefined}>
      {quote && text.trim() && (
        <button
          type="button"
          className="footer-icon-action"
          title={t("Reply")}
          aria-label={t("Reply")}
          onClick={() => quote(text)}
        >
          <Reply />
        </button>
      )}
      {text.trim() && (
        <button
          className="footer-icon-action"
          type="button"
          title={t(feedback ?? "Copy")}
          aria-label={t(feedback ?? "Copy")}
          onClick={() => void copy(text)}
        >
          {feedback === "Copied" ? <Check /> : <Copy />}
        </button>
      )}
      {mark && (
        <button
          className="footer-icon-action"
          type="button"
          title={t("Mark message")}
          aria-label={t("Mark message")}
          aria-haspopup="dialog"
          onClick={mark}
        >
          <Bookmark />
        </button>
      )}
      {retry && (
        <button
          className="footer-icon-action message-retry"
          type="button"
          aria-busy={retry.busy}
          disabled={retry.busy}
          onClick={retry.run}
        >
          <RotateCcw aria-hidden="true" />
          {t(retry.busy ? "Regenerating…" : "Regenerate reply")}
        </button>
      )}
      {time && (
        <span className="row-time tabular-nums" aria-hidden="true">
          {time}
        </span>
      )}
    </div>
  );
});

export const AssistantChatMeta = memo(function AssistantChatMeta({
  model,
  durationMs,
  speed,
  tokens,
}: {
  model?: string;
  durationMs?: number;
  speed?: number;
  tokens?: number;
}) {
  const { t, locale } = useI18n();
  const meta = formatAssistantMeta(t, locale, model, durationMs, speed, tokens);
  if (!meta.length) return null;
  return (
    <span className="message-detail tabular-nums" title={meta.join(" · ")}>
      {meta.join(" · ")}
    </span>
  );
});

export const AssistantFooter = memo(function AssistantFooter({
  text,
  model,
  durationMs,
  speed,
  tokens,
  quote,
}: {
  text: string;
  model?: string;
  durationMs?: number;
  speed?: number;
  tokens?: number;
  quote?: (text: string) => void;
}) {
  const { t, locale } = useI18n();
  const { feedback, copy } = useCopyFeedback("Reply copied");
  const meta = formatAssistantMeta(t, locale, model, durationMs, speed, tokens);
  return (
    <footer className="assistant-footer">
      <button
        className="footer-icon-action"
        type="button"
        title={t(feedback ?? "Copy")}
        aria-label={t(feedback ?? "Copy reply Markdown")}
        onClick={() => void copy(text)}
      >
        {feedback === "Copied" ? <Check /> : <Copy />}
      </button>
      {quote && (
        <button
          type="button"
          className="footer-icon-action"
          title={t("Reply")}
          aria-label={t("Reply")}
          onClick={() => quote(text)}
        >
          <Reply />
        </button>
      )}
      {!!meta.length && (
        <span className="assistant-meta tabular-nums" title={meta.join(" · ")}>
          {meta.join(" · ")}
        </span>
      )}
    </footer>
  );
});

function LiveDuration({ startedAt }: { startedAt?: number }) {
  const [mountedAt] = useState(Date.now);
  const [now, setNow] = useState(mountedAt);
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  return `${Math.max(0, Math.floor((now - (startedAt ?? mountedAt)) / 1000))}s`;
}

function Diff({ source }: { source: string }) {
  return (
    <pre className="tool-preview">
      {source.split("\n").map((line, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: diff lines are ordered and can repeat.
          key={index}
          data-change={
            line === "\\ No newline at end of file"
              ? "meta"
              : line.startsWith("@@") || /^(?:---|\+\+\+) /.test(line)
                ? "header"
                : line.startsWith("+")
                  ? "added"
                  : line.startsWith("-")
                    ? "removed"
                    : undefined
          }
        >
          {line}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

const RUNNING_STATUSES = new Set<ToolStep["status"]>(["preparing", "pending", "running"]);

function stepStatusLabel(step: ToolStep, exit: unknown): string | undefined {
  if (typeof exit === "number") return exit === 0 ? undefined : `Exit ${exit}`;
  if (step.status === "done" || RUNNING_STATUSES.has(step.status)) return undefined;
  if (step.status === "unpaired") return "No result";
  return step.status.charAt(0).toUpperCase() + step.status.slice(1);
}

const ToolView = memo(function ToolView({ step, matchKey }: { step: ToolStep; matchKey?: string }) {
  const { locale } = useI18n();
  const reveal = matchKey === step.key;
  const action = toolAction(step.name, step, locale);
  const summary = toolSummary(step);
  const { label, detail, mono } = stepHeading(step, locale);
  const diff = step.name === "edit" ? toolDiff(step) : "";
  const stat = diff ? diffStats(diff) : undefined;
  const exit = step.name === "bash" ? asRecord(step.details).exitCode : undefined;
  const failedWithOutput = step.status === "failed" && Boolean(step.output);
  const code = step.runsCode && typeof step.args?.code === "string" ? step.args.code : "";
  const argumentsText = !action && summary ? summary : "";
  const output = failedWithOutput ? "" : step.output;
  const expandable = Boolean(code || argumentsText || diff || output);
  const [expanded, setExpanded] = useState(false);
  const [outcomeOpen, setOutcomeOpen] = useState(false);
  const open = expandable && (reveal || expanded);
  const status = failedWithOutput ? undefined : stepStatusLabel(step, exit);
  const heading = (
    <>
      <span className="tool-name" title={step.name}>
        {step.runsCode
          ? `${toolInProgress(step.status) ? "Running" : "Ran"} code · ${step.children?.length ?? 0} tool ${step.children?.length === 1 ? "call" : "calls"}`
          : label}
      </span>
      {action && detail && (
        <code className="tool-summary" data-mono={mono || undefined}>
          {detail}
        </code>
      )}
      {expandable && <ChevronRight className="tool-chevron" aria-hidden="true" />}
      <span className="tool-meta">
        {stat && stat.added + stat.removed > 0 && (
          <code className="tool-diffstat">
            <span data-added>+{stat.added}</span> <span data-removed>−{stat.removed}</span>
          </code>
        )}
        {step.durationMs !== undefined && step.durationMs >= 1000 && (
          <span className="tool-duration tabular-nums">{duration(step.durationMs)}</span>
        )}
        {status && (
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
      {expandable ? (
        <button
          type="button"
          className="tool-heading"
          aria-expanded={open}
          onClick={() => setExpanded(!open)}
        >
          {heading}
        </button>
      ) : (
        <div className="tool-heading">{heading}</div>
      )}
      {open && code && <pre className="tool-preview">{code}</pre>}
      {open && argumentsText && <pre className="tool-arguments">{argumentsText}</pre>}
      {open && diff && <Diff source={diff} />}
      {open && output && <pre className="tool-preview">{output}</pre>}
      {!!step.children?.length && (
        <div className="tool-children">
          {step.children.map((child) => (
            <ToolView key={child.key} step={child} matchKey={matchKey} />
          ))}
        </div>
      )}
      {failedWithOutput && (
        <button
          type="button"
          className="tool-outcome"
          data-outcome="failed"
          aria-expanded={reveal || outcomeOpen}
          onClick={() => setOutcomeOpen(!outcomeOpen)}
        >
          <OctagonAlert aria-hidden="true" />
          <strong>{typeof exit === "number" ? `Exit ${exit}` : "Failed"}</strong>
          <span>{formatRunError(step.output).message}</span>
        </button>
      )}
    </article>
  );
});

const ThoughtNote = memo(function ThoughtNote({ step }: { step: ThoughtStep }) {
  return (
    <div className="worked-thought" data-transcript-key={step.key}>
      {step.thinking && <Thoughts text={step.thinking} />}
      {step.text && <Markdown source={step.text} />}
    </div>
  );
});

export const WorkedGroup = memo(function WorkedGroup({
  item,
  foldKey,
  matchKey,
  flashing,
  onExpand,
}: {
  item: Worked;
  foldKey: string;
  matchKey?: string;
  flashing: boolean;
  onExpand: () => void;
}) {
  const { t, locale } = useI18n();
  const [choice, setChoice] = useState(() => workedFold(foldKey));
  const open = workedOpen(item, choice, matchKey !== undefined);
  const stepsRef = useRef<HTMLDivElement>(null);
  const shineRef = useShineGate<HTMLElement>();
  const pinnedRef = useRef(true);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const node = stepsRef.current;
    if (open && item.live && node && pinnedRef.current) node.scrollTop = node.scrollHeight;
  });
  const summary = summarizeWork(item.steps, 3, locale);
  const failed = failedSteps(item.steps);
  const diff = { added: 0, removed: 0 };
  for (const step of item.steps) {
    if (step.kind === "thought" || step.name !== "edit") continue;
    const stats = diffStats(toolDiff(step));
    diff.added += stats.added;
    diff.removed += stats.removed;
  }
  const liveStep = item.live
    ? item.steps.findLast(
        (step): step is ToolStep =>
          step.kind !== "thought" && step.status !== "done" && step.status !== "failed",
      )
    : undefined;
  const liveAction = liveStep
    ? (toolAction(liveStep.name, liveStep, locale) ?? liveStep.name)
    : undefined;
  const longGroup = item.steps.length > 6;
  const toggle = () => {
    if (!open) onExpand();
    if (!open) pinnedRef.current = true;
    setChoice(!open);
    storeWorkedFold(foldKey, !open);
  };
  return (
    <section
      ref={shineRef}
      className="worked"
      tabIndex={-1}
      data-reading-key={toolAnchor(item.steps.find((step) => step.kind !== "thought"))}
      data-flash={flashing || undefined}
      data-transcript-key={item.key}
      data-match={matchKey === item.key || undefined}
    >
      {/* biome-ignore lint/a11y/useSemanticElements: role=button lets nested controls opt out via the click guard; a native button cannot contain them. */}
      <div
        className="worked-toggle"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={(event) => {
          const interactive = (event.target as HTMLElement).closest(
            "a[href],button,input,select,textarea,summary",
          );
          if (interactive) return;
          toggle();
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          toggle();
        }}
      >
        <span className="worked-icon-swap" aria-hidden="true">
          {open ? (
            <ChevronRight className="rotate-90" />
          ) : (
            <>
              <Wrench className="worked-icon-default" />
              <ChevronRight className="worked-icon-chevron" />
            </>
          )}
        </span>
        <span className="worked-title" data-live={item.live || undefined}>
          {item.live
            ? (liveAction ?? t(item.liveThinking ? "Thinking" : "Working"))
            : summary || t("Worked")}
        </span>
        {(item.live || item.durationMs !== undefined) && (
          <>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              {item.live ? (
                <LiveDuration startedAt={item.startedAt} />
              ) : (
                duration(item.durationMs ?? 0)
              )}
            </span>
          </>
        )}
        {diff.added + diff.removed > 0 && (
          <span className="worked-diff" aria-hidden="true">
            <span data-added>+{diff.added}</span> <span data-removed>−{diff.removed}</span>
          </span>
        )}
        {failed > 0 && <span className="worked-failed">{failed} failed</span>}
        <span className="row-time" aria-hidden="true">
          {formatMessageTime(item.startedAt)}
        </span>
      </div>
      {open && (
        <div className="worked-body">
          <div className="worked-rail" role="presentation" aria-hidden="true" onClick={toggle}>
            <div className="worked-rail-line" />
          </div>
          <div
            className="worked-steps"
            ref={stepsRef}
            data-live={item.live || undefined}
            data-scrolled={scrolled || undefined}
            onScroll={(event) => {
              const node = event.currentTarget;
              pinnedRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
              setScrolled(node.scrollTop > 1);
            }}
          >
            {item.steps.map((step) =>
              step.kind === "thought" ? (
                <ThoughtNote key={step.key} step={step} />
              ) : (
                <ToolView key={step.key} step={step} matchKey={matchKey} />
              ),
            )}
            {item.liveThinking && (
              <div className="worked-thought">
                <Thoughts text={item.liveThinking} active />
              </div>
            )}
            {longGroup && !item.live && (
              <button className="worked-collapse" type="button" onClick={toggle}>
                <ChevronRight className="-rotate-90" /> {t("Collapse")}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
});
