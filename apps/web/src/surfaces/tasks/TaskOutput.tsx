import {
  type AgentRef,
  API_PREFIX,
  type BackgroundTaskRecord,
  cleanOutputText,
  type ProjectId,
  type TaskOutputSlice,
} from "@eevee/protocol";
import { taskLogPath } from "@eevee/protocol/client";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ListFilter,
  Search,
  X,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addAnnotation } from "../../composer/draft-actions.ts";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { useTaskLog } from "../../store/tasks-store.ts";
import {
  Button,
  ErrorBanner,
  errorToast,
  IconButton,
  pushToast,
  Spinner,
  taskStatusLabel,
} from "../../ui/index.ts";
import { QuoteIcon } from "../../ui/QuoteIcon.tsx";
import { labels } from "./labels.ts";
import { logAnnotation, outputParts } from "./task-output.ts";
import { logStartByte } from "./task-view.ts";

export type TaskTarget = { projectId: ProjectId; owner: AgentRef; task: BackgroundTaskRecord };

function CopyButton({ text, label }: { text: string; label: string }) {
  const t = labels[useLocale()];
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch (error) {
      errorToast(t.copyFailed, error);
    }
  }
  return (
    <IconButton size="sm" aria-label={copied ? t.copied : label} disabled={!text} onClick={copy}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
    </IconButton>
  );
}

type Request =
  | { mode: "tail"; endByte: number }
  | { mode: "head"; sinceBytes: number }
  | { mode: "tail"; filter: string };

function useLogPage({ projectId, owner, task }: TaskTarget) {
  const [output, setOutput] = useState<TaskOutputSlice>();
  const [failure, setFailure] = useState<{ error: unknown; request: Request }>();
  const [loading, setLoading] = useState(false);
  const controller = useRef<AbortController>(null);
  useEffect(() => () => controller.current?.abort(), []);

  function reset() {
    controller.current?.abort();
    setFailure(undefined);
    setLoading(false);
    setOutput(undefined);
  }
  async function read(request: Request) {
    controller.current?.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    setLoading(true);
    setFailure(undefined);
    try {
      const result = await client.readTask(projectId, owner, task.id, {
        ...request,
        signal,
        bytes: 48 * 1024,
      });
      if (!signal.aborted) setOutput(result.output);
    } catch (error) {
      if (!signal.aborted) setFailure({ error, request });
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }
  return { output, failure, loading, read, reset };
}

function TerminalText({ text }: { text: string }) {
  const parts = useMemo(() => outputParts(text), [text]);
  return parts.map(({ offset, text, href, error }) => {
    if (href)
      return (
        <a key={offset} href={href} target="_blank" rel="noreferrer">
          {text}
        </a>
      );
    if (error)
      return (
        <span className="tk-error" key={offset}>
          {text}
        </span>
      );
    return <Fragment key={offset}>{text}</Fragment>;
  });
}

export function TaskOutput(props: TaskTarget & { active: boolean; reconnect: () => void }) {
  const { projectId, owner, task, active, reconnect } = props;
  const locale = useLocale();
  const t = labels[locale];
  const log = useTaskLog(projectId, owner, task.id, { enabled: active });
  const { output, failure, loading, read, reset } = useLogPage(props);
  const [filter, setFilter] = useState<string>();
  const filterButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const raw = output?.text ?? log.text;
  const text = useMemo(() => cleanOutputText(raw), [raw]);
  const earlier = output ? output.fromByte > 0 : log.truncated;
  const filtered = output?.matchedLines !== undefined;
  const isSearching = filter !== undefined;

  useLayoutEffect(() => {
    if (isSearching) search.current?.focus({ preventScroll: true });
  }, [isSearching]);
  useLayoutEffect(() => {
    if (!text || !pre.current) return;
    if (output) pre.current.scrollTop = 0;
    else if (follow.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [text, output]);

  function latest() {
    reset();
    follow.current = true;
    setFilter(undefined);
    if (isSearching) filterButton.current?.focus({ preventScroll: true });
  }
  function quote() {
    const selection = window.getSelection();
    const node = pre.current;
    const selected =
      selection && node?.contains(selection.anchorNode) && node.contains(selection.focusNode)
        ? selection.toString()
        : "";
    const annotation = logAnnotation(projectId, owner, task.id, selected);
    if (!annotation) return pushToast({ title: t.selection });
    addAnnotation(projectId, annotation);
  }
  return (
    <>
      {log.error !== undefined && <ErrorBanner error={log.error} onRetry={reconnect} />}
      {task.logError && <ErrorBanner error={task.logError} />}
      {task.logTruncated && <div className="tk-muted">{t.truncated}</div>}
      {isSearching && (
        <form
          className="tk-log-filter"
          onSubmit={(event) => {
            event.preventDefault();
            if (filter.trim()) void read({ mode: "tail", filter: filter.trim() });
          }}
        >
          <input
            ref={search}
            value={filter}
            placeholder={t.filterLog}
            aria-label={t.filterLog}
            onChange={(event) => setFilter(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                latest();
              }
            }}
          />
          <IconButton
            size="sm"
            type="submit"
            disabled={!filter.trim()}
            loading={loading}
            aria-label={t.apply}
          >
            <Search size={14} />
          </IconButton>
          <IconButton size="sm" aria-label={t.close} onClick={latest}>
            <X size={14} />
          </IconButton>
        </form>
      )}
      {filtered && (
        <div className="tk-muted" role="status">
          {t.found(output.matchedLines ?? 0, output.totalMatchedLines ?? 0)}
          {output.scanTruncated && ` · ${t.partial}`}
        </div>
      )}
      {!filtered && (earlier || output) && (
        <div className="tk-paging">
          {earlier && (
            <Button
              size="sm"
              disabled={loading}
              onClick={() => read({ mode: "tail", endByte: output?.fromByte ?? logStartByte(log) })}
            >
              <ChevronLeft size={14} />
              {t.earlier}
            </Button>
          )}
          {output && output.endByte < log.totalBytes && (
            <Button
              size="sm"
              disabled={loading}
              onClick={() => read({ mode: "head", sinceBytes: output.endByte })}
            >
              {t.later}
              <ChevronRight size={14} />
            </Button>
          )}
          {output && (
            <Button size="sm" onClick={latest}>
              {t.latest}
            </Button>
          )}
          {loading && <Spinner />}
        </div>
      )}
      {failure && (
        <ErrorBanner
          title={t.readFailed}
          error={failure.error}
          onRetry={() => read(failure.request)}
        />
      )}
      <div className="tk-terminal">
        <div className="tk-prompt">
          <pre className="tk-command-full">{task.command}</pre>
          <CopyButton text={task.command} label={t.copyCommand} />
        </div>
        {!log.task && log.error === undefined && !text ? (
          <Spinner />
        ) : text ? (
          <pre
            className="tk-log"
            ref={pre}
            onScroll={(event) => {
              const node = event.currentTarget;
              if (!output)
                follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
            }}
          >
            <TerminalText text={text} />
          </pre>
        ) : (
          log.error === undefined && !filtered && <div className="tk-muted">{t.noOutput}</div>
        )}
      </div>
      <div className="tk-log-actions">
        <span className="tk-outcome" title={taskStatusLabel(task.status, locale)}>
          {taskStatusLabel(task.status, locale)}
        </span>
        <IconButton
          size="sm"
          ref={filterButton}
          aria-label={t.filterLog}
          aria-expanded={isSearching}
          onClick={() => (isSearching ? latest() : setFilter(""))}
        >
          <ListFilter size={15} />
        </IconButton>
        <CopyButton text={text} label={t.copyLog} />
        {task.logPath && (
          <a
            className="tk-download"
            href={API_PREFIX + taskLogPath(projectId, owner, task.id)}
            download={`${task.id}.log`}
            title={t.download}
            aria-label={t.download}
          >
            <Download size={15} />
          </a>
        )}
        <Button
          size="sm"
          className="tk-quote"
          title={t.quoteHint}
          aria-label={t.quote}
          disabled={!text}
          onMouseDown={(event) => event.preventDefault()}
          onClick={quote}
        >
          <QuoteIcon />
          <span>{t.quote}</span>
        </Button>
      </div>
    </>
  );
}
