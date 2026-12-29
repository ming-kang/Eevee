import { type AgentRef, type ProjectId, WorkerId } from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, useQuery } from "./api.ts";
import { CopyButton } from "./copy-button.tsx";
import { formatBytes } from "./document-text.ts";
import { duration } from "./duration.ts";
import { historyHits, historyTerms, missingHistoryTerms } from "./history-matches-view.ts";
import { HistoryText } from "./history-text-view.tsx";
import {
  formatToolArguments,
  historyToolInput,
  loadHistoryToolLookupBatch,
  type ToolCallRef,
  textPageRanges,
  toolFullOutputPath,
} from "./history-tool-lookup.ts";
import { useI18n } from "./i18n.tsx";
import { MessageImages } from "./message-images.tsx";
import type { Quote } from "./quote.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import { ToolEditEvidence } from "./tool-evidence-diff.tsx";
import { isEdit } from "./tool-evidence-edit.ts";
import { ToolResultRows } from "./tool-result-rows.tsx";
import { toolResults } from "./tool-results.ts";
import { ToolNotes } from "./tool-step.tsx";
import { type ToolStep, toolAnchor } from "./transcript.ts";
import { asRecord } from "./transcript-tools.ts";
import { ErrorLine, Loading } from "./ui.tsx";
import { stepStatus } from "./work-summary.ts";

function PagedToolText({ text, query, prose }: { text: string; query: string; prose?: boolean }) {
  const { t } = useI18n();
  const ranges = useMemo(() => textPageRanges(text), [text]);
  const byteLength = useMemo(
    () => (ranges.length > 1 ? new TextEncoder().encode(text).byteLength : 0),
    [text, ranges],
  );
  const [selected, setSelected] = useState<number>();
  const firstMatch = useMemo(() => {
    if (!query || ranges.length === 1) return 0;
    const index = historyHits(text, query).best?.start ?? 0;
    return Math.max(
      0,
      ranges.findIndex((range) => range.end > index),
    );
  }, [query, text, ranges]);
  const page = Math.min(selected ?? firstMatch, ranges.length - 1);
  const range = ranges[page] ?? { start: 0, end: 0 };

  const part = text.slice(range.start, range.end);
  return (
    <div className="history-tool-text">
      {ranges.length > 1 && (
        <div className="history-tool-pager">
          <span className="tabular-nums">
            {t("{size} · Part {page} of {count}", {
              size: formatBytes(byteLength),
              page: page + 1,
              count: ranges.length,
            })}
          </span>
          <div>
            {(
              [
                ["First part", ChevronFirst, 0, page === 0],
                ["Previous part", ChevronLeft, page - 1, page === 0],
                ["Next part", ChevronRight, page + 1, page >= ranges.length - 1],
                ["Jump to the end", ChevronLast, ranges.length - 1, page >= ranges.length - 1],
              ] as const
            ).map(([label, Icon, target, disabled]) => (
              <button
                key={label}
                type="button"
                className="icon"
                aria-label={t(label)}
                title={t(label)}
                disabled={disabled}
                onClick={(event) => {
                  event.currentTarget
                    .closest(".history-tool-text")
                    ?.scrollIntoView({ block: "start" });
                  setSelected(target);
                }}
              >
                <Icon aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      )}
      <pre className="tool-preview history-tool-preview" data-prose={prose || undefined}>
        {query ? <HistoryText text={part} query={query} /> : part}
      </pre>
    </div>
  );
}

function RecordPart({
  label,
  initiallyOpen = false,
  children,
}: {
  label: ReactNode;
  initiallyOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <details
      className="history-tool-part"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{label}</summary>
      {open && children}
    </details>
  );
}

function CallArguments({ args, query }: { args: ToolStep["args"]; query: string }) {
  const text = useMemo(() => formatToolArguments(args), [args]);
  return (
    <div className="history-tool-section">
      <CopyButton label="Copy arguments" text={text} />
      <PagedToolText text={text} query={query} />
    </div>
  );
}

function CallRecord({
  step,
  hasResult,
  query,
}: {
  step: ToolStep;
  hasResult: boolean;
  query: string;
}) {
  const { t, locale } = useI18n();
  const input = useMemo(() => historyToolInput(step), [step]);
  const recipient =
    step.name === "worker" ? (step.args?.workerId ?? asRecord(step.details).workerId) : undefined;
  const edit = isEdit(step);
  const results = useMemo(() => toolResults(step, locale), [step, locale]);
  const showResult =
    step.status !== "done" || (!edit && step.name !== "write") || !!step.images?.length;
  const path = step.args?.path;
  const terms = historyTerms(query);
  const remaining = missingHistoryTerms(terms, [
    input?.text ?? "",
    typeof path === "string" ? path : "",
  ]);
  const missing = missingHistoryTerms(remaining, [step.output]);
  const outputHit = remaining.length > missing.length;
  const argumentsHit =
    missing.length > 0 &&
    missingHistoryTerms(missing, [formatToolArguments(step.args)]).length < missing.length;
  return (
    <>
      {typeof path === "string" && path && (
        <div className="history-tool-path">
          <HistoryText text={path} query={query} />
        </div>
      )}
      {input && (
        <div className="history-tool-section">
          <div className="history-tool-bar">
            <span className="history-tool-label">
              {t(input.label)}
              {WorkerId.is(recipient) && ` · ${recipient}`}
            </span>
            {input.text && <CopyButton label={input.copy} text={input.text} />}
          </div>
          {input.text ? (
            <PagedToolText text={input.text} query={query} prose={input.prose} />
          ) : (
            <p className="history-tool-note">{t("Empty content")}</p>
          )}
        </div>
      )}
      {edit && <ToolEditEvidence step={step} expanded />}
      {hasResult && (
        <RecordPart
          label={
            <>
              {t("Result")}
              {step.durationMs !== undefined && step.durationMs >= 0 && (
                <span className="history-tool-duration">
                  {t("Took {duration}", { duration: duration(step.durationMs) })}
                </span>
              )}
            </>
          }
          initiallyOpen={showResult || outputHit}
        >
          <div className="history-tool-section">
            {step.output && <CopyButton label="Copy output" text={step.output} />}
            {!!step.images?.length && <MessageImages images={step.images} />}
            {results && <ToolResultRows results={results} reveal />}
            {step.output &&
              (!results ? (
                <PagedToolText text={step.output} query={query} />
              ) : (
                <RecordPart label={t("Output")} initiallyOpen={outputHit}>
                  <PagedToolText text={step.output} query={query} />
                </RecordPart>
              ))}
            {!step.output && !step.images?.length && !results && (
              <p className="history-tool-note">{t("Tool returned no text output.")}</p>
            )}
          </div>
        </RecordPart>
      )}
      {step.args && Object.keys(step.args).length > 0 && (
        <RecordPart label={t("Arguments")} initiallyOpen={argumentsHit}>
          <CallArguments args={step.args} query={query} />
        </RecordPart>
      )}
    </>
  );
}

function NestedRecords({ step, query }: { step: ToolStep; query: string }) {
  const { t, locale } = useI18n();
  const { calls } = asRecord(step.details);
  if (!step.children?.length || !Array.isArray(calls)) return null;
  const byKey = new Map<string, Record<string, unknown>>(
    calls.map((value) => {
      const call = asRecord(value);
      return [`${step.key}/c${call.id}`, call] as const;
    }),
  );
  return (
    <section className="history-tool-nested">
      <div className="history-tool-label">
        {t("{count} tool calls", { count: step.children.length })}
      </div>
      {step.children.map((child) => {
        const call = byKey.get(child.key);
        const args = typeof call?.args === "string" ? call.args : "";
        const status = call?.status === "cancelled" ? t("Cancelled") : stepStatus(child, locale);
        return (
          <RecordPart
            key={child.key}
            label={[child.name, child.args?.path, status].filter(Boolean).join(" · ")}
          >
            <div className="history-tool-section">
              <span className="history-tool-note">{t("Recorded excerpt")}</span>
              {args && <PagedToolText text={args} query={query} />}
              {child.output && (
                <div className="history-tool-error">
                  <HistoryText text={child.output} query={query} />
                </div>
              )}
            </div>
          </RecordPart>
        );
      })}
    </section>
  );
}

type LookupRequest = {
  readonly refresh: number;
  readonly cursor?: string;
  readonly call?: ToolCallRef;
};

const router = { kind: "router" } as const;

type HistoryToolProps = {
  projectId: ProjectId;
  owner?: AgentRef;
  conversationId?: number;
  entryId: number;
  callId: string;
  query?: string;
  autoLocate?: boolean;
  quote?: Quote;
};

export function HistoryToolDetail(props: HistoryToolProps) {
  const { projectId, owner = router, entryId, callId, conversationId } = props;
  const key = `${projectId}:${owner.kind === "worker" ? owner.workerId : "router"}:${conversationId}:${entryId}:${callId}`;
  return <HistoryToolRecord key={key} {...props} />;
}

function HistoryToolRecord({
  projectId,
  owner = router,
  conversationId,
  entryId,
  callId,
  query = "",
  autoLocate = true,
  quote,
}: HistoryToolProps) {
  const { t, locale } = useI18n();
  const scope = useRef<HTMLDivElement>(null);
  const readEntries = useCallback(
    (options: ListEntriesOptions) => api.listAgentEntries(projectId, owner, options),
    [projectId, owner],
  );
  const [request, setRequest] = useState<LookupRequest>({ refresh: 0 });
  const load = useCallback(
    (signal: AbortSignal) =>
      loadHistoryToolLookupBatch(
        readEntries,
        {
          entryId,
          callId,
          conversationId:
            owner.kind === "worker" ? WorkerId.number(owner.workerId) : conversationId,
          cursor: request.cursor,
          call: request.call,
        },
        signal,
      ),
    [readEntries, entryId, callId, conversationId, owner, request.cursor, request.call],
  );
  const { data, error } = useQuery(load, request.refresh);
  const reload = () => setRequest({ refresh: request.refresh + 1 });
  const term = query.trim();
  const located = useRef(false);
  useLayoutEffect(() => {
    if (!autoLocate || !term || located.current) return;
    const root = scope.current;
    const panel = root?.closest<HTMLElement>(".history-results");
    if (!root || !panel) return;
    if (!data) {
      const cancel = () => {
        located.current = true;
      };
      const controller = new AbortController();
      for (const event of ["wheel", "pointerdown", "keydown", "touchstart"])
        panel.addEventListener(event, cancel, { passive: true, signal: controller.signal });
      return () => controller.abort();
    }
    located.current = true;
    if (document.hidden || !panel.clientHeight || root.closest("[hidden],[inert]")) return;
    const [hit] = Array.from(
      root.querySelectorAll<HTMLElement>(".history-tool-preview mark,.history-tool-path mark"),
    )
      .filter((node) => node.getClientRects().length && !node.closest("details:not([open])"))
      .sort((a, b) => b.textContent.length - a.textContent.length);
    if (!hit) return;
    panel.scrollTop +=
      hit.getBoundingClientRect().top - panel.getBoundingClientRect().top - panel.clientHeight / 2;
  }, [data, term, autoLocate]);

  if (!data && !error) {
    return (
      <div ref={scope} className="history-tool-detail" aria-busy="true">
        <Loading />
      </div>
    );
  }

  if (error || !data?.call || !data.step) {
    return (
      <div className="history-tool-detail">
        {error ? (
          <ErrorLine message={error} />
        ) : (
          <p className="history-tool-note">
            {t("Couldn’t find this tool call in the conversation.")}
          </p>
        )}
        <button type="button" className="history-tool-action" onClick={reload}>
          {t("Retry")}
        </button>
      </div>
    );
  }

  const { step, hasResult: result, call } = data;
  const status = step.status === "unpaired" ? undefined : stepStatus(step, locale, step.output);
  const callError = !result ? data.call.error : undefined;
  const fullOutputPath = toolFullOutputPath(step.details);
  const anchor = toolAnchor(step);

  return (
    <div className="history-tool-detail" data-status={step.status} ref={scope}>
      {quote && anchor && (
        <SelectionQuote
          scope={scope}
          quote={quote}
          format={(_range, text) => ({
            text,
            source: {
              kind: "message",
              conversationId: call.conversationId,
              key: anchor,
              ...(owner.kind === "worker" && { ticketId: owner.ticketId }),
            },
          })}
        />
      )}
      {(status || !result) && (
        <div className="history-tool-meta">
          {status && (
            <span
              className="status tool-status"
              data-failed={step.status === "failed" || undefined}
            >
              {status}
            </span>
          )}
          {!result && !data.nextCursor && !status && (
            <span>{t("No result was recorded for this call yet.")}</span>
          )}
          {data.nextCursor ? (
            <button
              type="button"
              className="history-tool-action"
              onClick={() =>
                setRequest({ cursor: data.nextCursor, call, refresh: request.refresh + 1 })
              }
            >
              {t("Search further for the result")}
            </button>
          ) : (
            !result && (
              <button type="button" className="history-tool-refresh" onClick={reload}>
                {t("Refresh")}
              </button>
            )
          )}
        </div>
      )}

      {callError && <div className="history-tool-error">{callError}</div>}

      <CallRecord key={term} step={step} hasResult={result} query={term} />

      {fullOutputPath && (
        <p className="history-tool-note">
          {t("Full output file: {path}", { path: fullOutputPath })}
        </p>
      )}

      <ToolNotes step={step} />

      <NestedRecords step={step} query={term} />
    </div>
  );
}
