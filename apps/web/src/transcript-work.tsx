import { Check, ChevronRight, Copy, Reply, RotateCcw, Wrench } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { showToast } from "./toast.tsx";
import {
  asRecord,
  diffStats,
  type ThoughtStep,
  type ToolStep,
  toolAction,
  toolDiff,
  toolSummary,
  type Worked,
  workedOpen,
} from "./transcript.ts";
import { Thoughts } from "./transcript-awareness.tsx";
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
  model?: string,
  durationMs?: number,
  speed?: number,
) {
  return [
    model,
    durationMs !== undefined ? duration(durationMs) : undefined,
    speed !== undefined ? t("{speed} tok/s", { speed }) : undefined,
  ].filter((part): part is string => Boolean(part));
}

export const MessageActions = memo(function MessageActions({
  text,
  quote,
  retry,
}: {
  text: string;
  quote?: (text: string) => void;
  retry?: { run: () => void; busy: boolean };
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
    </div>
  );
});

export const AssistantChatMeta = memo(function AssistantChatMeta({
  time,
  model,
  durationMs,
  speed,
}: {
  time?: string;
  model?: string;
  durationMs?: number;
  speed?: number;
}) {
  const { t } = useI18n();
  const meta = formatAssistantMeta(t, model, durationMs, speed);
  if (!time && !meta.length) return null;
  return (
    <footer className="message-meta tabular-nums">
      {time && <span className="message-time">{time}</span>}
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
  quote,
}: {
  text: string;
  model?: string;
  durationMs?: number;
  speed?: number;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  const { feedback, copy } = useCopyFeedback(text);
  const meta = formatAssistantMeta(t, model, durationMs, speed);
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
  const common = step.name === "read" || step.name === "edit" || step.name === "bash";
  const reveal = matchKey === step.key;
  const action = toolAction(step.name, step);
  const summary = toolSummary(step);
  const diff = step.name === "edit" ? toolDiff(step) : "";
  const stat = diff ? diffStats(diff) : undefined;
  const exit = step.name === "bash" ? asRecord(step.details).exitCode : undefined;
  const [expanded, setExpanded] = useState(false);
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
            ? `Ran code · ${step.children?.length ?? 0} tool ${step.children?.length === 1 ? "call" : "calls"}`
            : (action ?? step.name)}
        </span>
        {action && summary && <code className="tool-summary">{summary}</code>}
        {stat && stat.added + stat.removed > 0 && (
          <code className="tool-diffstat">
            <span data-added>+{stat.added}</span> <span data-removed>−{stat.removed}</span>
          </code>
        )}
        {typeof exit === "number" ? (
          <span className="status tool-status" data-failed={exit !== 0}>
            Exit {exit}
          </span>
        ) : step.status !== "done" ? (
          <span className="status tool-status" data-failed={step.status === "failed"}>
            {step.status === "unpaired" ? "No result" : step.status}
          </span>
        ) : null}
      </header>
      {!action && summary && <pre className="tool-arguments">{summary}</pre>}
      {diff && <Diff source={diff} />}
      {!!step.children?.length && (
        <div className="tool-children">
          {step.children.map((child) => (
            <ToolView key={child.key} step={child} matchKey={matchKey} nested />
          ))}
        </div>
      )}
      {step.output &&
        (common && !nested ? (
          <pre className={diff ? "tool-arguments" : "tool-preview"}>{step.output}</pre>
        ) : (
          <div>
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
  const [choice, setChoice] = useState(() => workedFold(foldKey));
  const open = workedOpen(item, choice, matchKey !== undefined);
  const stepsRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const node = stepsRef.current;
    if (open && item.live && node) node.scrollTop = node.scrollHeight;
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
  return (
    <section
      className="worked"
      data-transcript-key={item.key}
      data-match={matchKey === item.key || undefined}
    >
      <button
        className="worked-toggle"
        type="button"
        aria-expanded={open}
        onClick={() => {
          if (!open) onExpand();
          setChoice(!open);
          storeWorkedFold(foldKey, !open);
        }}
      >
        <ChevronRight className={open ? "rotate-90" : ""} />
        <Wrench />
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
      </button>
      {open && (
        <div
          className="worked-steps"
          ref={stepsRef}
          data-scrolled={scrolled || undefined}
          onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 1)}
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
        </div>
      )}
    </section>
  );
});
