import { Check, ChevronRight, Copy, OctagonAlert, Reply, RotateCcw, Wrench } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { formatRunError } from "./run-feedback.ts";
import { showToast } from "./toast.tsx";
import {
  asRecord,
  diffStats,
  formatMessageTime,
  type ThoughtStep,
  type ToolStep,
  toolAction,
  toolDiff,
  toolInProgress,
  toolSummary,
  type Worked,
  workedOpen,
} from "./transcript.ts";
import { Thoughts } from "./transcript-awareness.tsx";
import { useShineGate } from "./use-shine-gate.ts";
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

function useCopyFeedback(text: string) {
  const [feedback, setFeedback] = useState<"Copied" | "Copy failed">();
  const timeout = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timeout.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("Copied");
      showToast("Reply copied");
    } catch {
      setFeedback("Copy failed");
      showToast("Copy failed");
    }
    window.clearTimeout(timeout.current);
    timeout.current = window.setTimeout(() => setFeedback(undefined), 1500);
  }
  return { feedback, copy };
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
  retry,
  time,
}: {
  text: string;
  quote?: (text: string) => void;
  retry?: { run: () => void; busy: boolean };
  time?: string;
}) {
  const { t } = useI18n();
  const { feedback, copy } = useCopyFeedback(text);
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
          onClick={() => void copy()}
        >
          {feedback === "Copied" ? <Check /> : <Copy />}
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
    <footer className="message-meta tabular-nums">
      {!!meta.length && (
        <span className="message-detail" title={meta.join(" · ")}>
          {meta.join(" · ")}
        </span>
      )}
    </footer>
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
  const { feedback, copy } = useCopyFeedback(text);
  const meta = formatAssistantMeta(t, locale, model, durationMs, speed, tokens);
  return (
    <footer className="assistant-footer">
      <button
        className="footer-icon-action"
        type="button"
        title={t(feedback ?? "Copy")}
        aria-label={t(feedback ?? "Copy reply Markdown")}
        onClick={() => void copy()}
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

const ToolView = memo(function ToolView({
  step,
  matchKey,
  nested,
}: {
  step: ToolStep;
  matchKey?: string;
  nested?: boolean;
}) {
  const { t } = useI18n();
  const common = step.name === "read" || step.name === "edit" || step.name === "bash";
  const reveal = matchKey === step.key;
  const action = toolAction(step.name, step);
  const summary = toolSummary(step);
  const diff = step.name === "edit" ? toolDiff(step) : "";
  const stat = diff ? diffStats(diff) : undefined;
  const exit = step.name === "bash" ? asRecord(step.details).exitCode : undefined;
  const [expanded, setExpanded] = useState(false);
  const [outcomeOpen, setOutcomeOpen] = useState(false);
  return (
    <article
      className="worked-step"
      data-transcript-key={step.key}
      data-match={reveal || undefined}
      data-running={RUNNING_STATUSES.has(step.status) || undefined}
    >
      <header className="tool-heading">
        <span className="tool-name" title={step.name}>
          {step.runsCode
            ? `${toolInProgress(step.status) ? "Running" : "Ran"} code · ${step.children?.length ?? 0} tool ${step.children?.length === 1 ? "call" : "calls"}`
            : (action ?? step.name)}
        </span>
        {action && summary && <code className="tool-summary">{summary}</code>}
        {stat && stat.added + stat.removed > 0 && (
          <code className="tool-diffstat">
            <span data-added>+{stat.added}</span> <span data-removed>−{stat.removed}</span>
          </code>
        )}
        {step.durationMs !== undefined && step.durationMs >= 1000 && (
          <span className="tool-duration tabular-nums">{duration(step.durationMs)}</span>
        )}
        {!(step.status === "failed" && step.output) &&
          (typeof exit === "number" ? (
            exit !== 0 && (
              <span className="status tool-status" data-failed>
                {t("Exit {code}", { code: exit })}
              </span>
            )
          ) : step.status !== "done" ? (
            <span className="status tool-status" data-failed={step.status === "failed"}>
              {step.status === "unpaired" ? "No result" : step.status}
            </span>
          ) : null)}
      </header>
      {step.runsCode && typeof step.args?.code === "string" && (
        <pre className="tool-preview">{step.args.code}</pre>
      )}
      {!action && summary && <pre className="tool-arguments">{summary}</pre>}
      {diff && <Diff source={diff} />}
      {!!step.children?.length && (
        <div className="tool-children">
          {step.children.map((child) => (
            <ToolView key={child.key} step={child} matchKey={matchKey} nested />
          ))}
        </div>
      )}
      {step.status === "failed" && step.output && (
        <button
          type="button"
          className="tool-outcome"
          data-outcome="failed"
          aria-expanded={reveal || outcomeOpen}
          onClick={() => setOutcomeOpen(!outcomeOpen)}
        >
          <OctagonAlert aria-hidden="true" />
          <strong>
            {typeof exit === "number" ? t("Exit {code}", { code: exit }) : t("Failed")}
          </strong>
          <span>{formatRunError(step.output).message}</span>
        </button>
      )}
      {step.output &&
        step.status !== "failed" &&
        (common && !nested ? (
          <pre className={diff ? "tool-arguments" : "tool-preview"}>{step.output}</pre>
        ) : (
          <div className="tool-output">
            <button
              className="transcript-action"
              type="button"
              aria-expanded={reveal || expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <ChevronRight className={reveal || expanded ? "rotate-90" : ""} /> Output
            </button>
            {(reveal || expanded) && <pre className="tool-preview">{step.output}</pre>}
          </div>
        ))}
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
  onExpand,
}: {
  item: Worked;
  foldKey: string;
  matchKey?: string;
  onExpand: () => void;
}) {
  const { t } = useI18n();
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
  const toolCount = item.steps.filter((step) => step.kind !== "thought").length;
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
  const liveAction = liveStep ? (toolAction(liveStep.name, liveStep) ?? liveStep.name) : undefined;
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
        <span>
          {item.live ? "Working" : "Worked"}
          {(item.live || item.durationMs !== undefined) && " for "}
          {(item.live || item.durationMs !== undefined) && (
            <span className="tabular-nums">
              {item.live ? (
                <LiveDuration startedAt={item.startedAt} />
              ) : (
                duration(item.durationMs ?? 0)
              )}
            </span>
          )}
        </span>
        <span aria-hidden="true">·</span>
        <span>{toolCount === 1 ? "1 step" : `${toolCount} steps`}</span>
        {liveAction && (
          <>
            <span aria-hidden="true">·</span>
            <span className="worked-live-action">{liveAction}</span>
          </>
        )}
        {diff.added + diff.removed > 0 && (
          <span className="worked-diff" aria-hidden="true">
            <span data-added>+{diff.added}</span> <span data-removed>−{diff.removed}</span>
          </span>
        )}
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
            <button className="worked-collapse" type="button" onClick={toggle}>
              <ChevronRight className="-rotate-90" /> {t("Collapse")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
});
