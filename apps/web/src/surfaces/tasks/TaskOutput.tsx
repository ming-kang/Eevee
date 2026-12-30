import { API_PREFIX, cleanOutputText, type ProjectId } from "@eevee/protocol";
import { taskLogPath } from "@eevee/protocol/client";
import {
  ArrowDown,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Ellipsis,
  Search,
  X,
} from "lucide-react";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { addAnnotation } from "../../composer/draft-actions.ts";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import type { OwnedTask } from "../../store/task-list.ts";
import { useTaskLog } from "../../store/tasks-store.ts";
import { Button, ErrorBanner, errorToast, IconButton, pushToast, Spinner } from "../../ui/index.ts";
import { QuoteIcon } from "../../ui/QuoteIcon.tsx";
import { labels } from "./labels.ts";
import { type Reading, readingPosition, scopeKey } from "./task-memory.ts";
import { logAnnotation, outputParts } from "./task-output.ts";
import { logStartByte } from "./task-view.ts";

export type TaskTarget = { projectId: ProjectId; task: OwnedTask };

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

function useLogPage({ projectId, task }: TaskTarget, memory: Reading) {
  const [output, setOutput] = useState(memory.page);
  const [failure, setFailure] = useState<{ error: unknown; request: Request }>();
  const [loading, setLoading] = useState(false);
  const controller = useRef<AbortController>(null);
  useEffect(() => () => controller.current?.abort(), []);

  function reset() {
    controller.current?.abort();
    setFailure(undefined);
    setLoading(false);
    memory.page = undefined;
    setOutput(undefined);
  }
  async function read(request: Request) {
    controller.current?.abort();
    controller.current = new AbortController();
    const { signal } = controller.current;
    setLoading(true);
    setFailure(undefined);
    try {
      const result = await client.readTask(projectId, task.owner, task.id, {
        ...request,
        signal,
        bytes: 48 * 1024,
      });
      if (!signal.aborted) {
        memory.top = 0;
        memory.left = 0;
        memory.page = result.output;
        setOutput(result.output);
      }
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

export function TaskOutput(props: TaskTarget) {
  const { projectId, task } = props;
  const { owner } = task;
  const t = labels[useLocale()];
  const log = useTaskLog(projectId, owner, task.id);
  const [memory] = useState(() => readingPosition(`${scopeKey(projectId, owner)}/${task.id}`));
  const { output, failure, loading, read, reset } = useLogPage(props, memory);
  const [paused, pause] = useState(memory.paused);
  const [filter, setFilter] = useState(memory.filter);
  const [more, showMore] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const pre = useRef<HTMLPreElement>(null);
  const followed = useRef<{ top: number; height: number }>(null);
  const page = output ?? paused;
  const raw = page?.text ?? log.text;
  const text = useMemo(() => cleanOutputText(raw), [raw]);
  const earlier = page ? page.fromByte > 0 : log.truncated;
  const filtered = output?.matchedLines !== undefined;
  const isSearching = filter !== undefined;

  useLayoutEffect(() => {
    if (isSearching) search.current?.focus({ preventScroll: true });
  }, [isSearching]);
  useLayoutEffect(() => {
    const node = pre.current;
    const previous = followed.current;
    if (page || !node) followed.current = null;
    if (!node || !text) return;
    if (!page && previous?.height === node.clientHeight && node.scrollTop < previous.top - 8)
      return;
    node.scrollTop = page ? memory.top : node.scrollHeight;
    node.scrollLeft = memory.left;
    if (!page) followed.current = { top: node.scrollTop, height: node.clientHeight };
  }, [text, page, memory]);

  function scroll(node: HTMLPreElement) {
    const bottom = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
    const down = node.scrollTop > memory.top;
    if (!paused && !output && bottom) {
      if (!memory.paused && !memory.page) memory.left = node.scrollLeft;
      return;
    }
    memory.top = node.scrollTop;
    memory.left = node.scrollLeft;
    if (output) return;
    if (!bottom && !paused) {
      memory.paused = {
        text: log.text,
        endByte: log.endByte,
        totalBytes: log.totalBytes,
        truncated: log.truncated,
        fromByte: logStartByte(log),
      };
      pause(memory.paused);
    } else if (bottom && paused && down) {
      memory.paused = undefined;
      pause(undefined);
    }
  }
  function changeFilter(value?: string) {
    memory.filter = value;
    setFilter(value);
  }
  function latest() {
    reset();
    memory.paused = undefined;
    memory.left = 0;
    pause(undefined);
    changeFilter(undefined);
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
      <div className="tk-prompt">
        <pre className="tk-command-full">{task.command}</pre>
        <CopyButton text={task.command} label={t.copyCommand} />
      </div>
      {log.error !== undefined && <ErrorBanner error={log.error} onRetry={log.reconnect} />}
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
            onChange={(event) => changeFilter(event.currentTarget.value)}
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
              onClick={() => read({ mode: "tail", endByte: page?.fromByte ?? logStartByte(log) })}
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
        {!log.task && log.error === undefined && !text ? (
          <Spinner />
        ) : text ? (
          <pre
            className="tk-log"
            ref={pre}
            data-follow={!page}
            onScroll={(event) => scroll(event.currentTarget)}
          >
            <TerminalText text={text} />
          </pre>
        ) : (
          log.error === undefined && !filtered && <div className="tk-muted">{t.noOutput}</div>
        )}
      </div>
      <div className="tk-log-actions">
        {!output && paused && (
          <Button size="sm" aria-label={t.latest} onClick={latest}>
            <ArrowDown size={15} />
            <span>{t.latest}</span>
          </Button>
        )}
        <div className="tk-spacer" />
        {more && (
          <>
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
          </>
        )}
        <IconButton
          size="sm"
          aria-label={t.more}
          aria-expanded={more}
          onClick={() => showMore(!more)}
        >
          <Ellipsis size={16} />
        </IconButton>
        <IconButton
          size="sm"
          ref={filterButton}
          className="tk-find"
          aria-label={t.filterLog}
          aria-expanded={isSearching}
          onClick={() => (isSearching ? latest() : changeFilter(""))}
        >
          <Search size={15} />
        </IconButton>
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
