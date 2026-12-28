import type { AgentRef, ProjectId } from "@eevee/protocol";
import type { ListEntriesOptions } from "@eevee/protocol/client";
import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import { api, useQuery } from "./api.ts";
import { CopyButton } from "./copy-button.tsx";
import { formatBytes } from "./document-text.ts";
import { duration } from "./duration.ts";
import {
  formatToolArguments,
  loadHistoryToolLookupBatch,
  type ToolCallRef,
  textPageRanges,
  toolFullOutputPath,
} from "./history-tool-lookup.ts";
import { useI18n } from "./i18n.tsx";
import { MessageImages } from "./message-images.tsx";
import { ToolEditEvidence } from "./tool-evidence-diff.tsx";
import { isEdit } from "./tool-evidence-edit.ts";
import { NestedCalls, ToolNotes } from "./tool-step.tsx";
import type { ToolStep } from "./transcript.ts";
import { ErrorLine, Loading } from "./ui.tsx";
import { stepStatus } from "./work-summary.ts";

function PagedToolText({ text }: { text: string }) {
  const { t } = useI18n();
  const ranges = useMemo(() => textPageRanges(text), [text]);
  const byteLength = useMemo(() => new TextEncoder().encode(text).byteLength, [text]);
  const [position, setPosition] = useState({ text, page: 0 });
  if (position.text !== text) setPosition({ text, page: 0 });
  const page = Math.min(Math.max(0, position.page), ranges.length - 1);
  const range = ranges[page] ?? { start: 0, end: 0 };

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
                onClick={() => setPosition({ text, page: target })}
              >
                <Icon aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      )}
      <pre className="tool-preview history-tool-preview">{text.slice(range.start, range.end)}</pre>
    </div>
  );
}

function CallArguments({ args }: { args: ToolStep["args"] }) {
  const text = useMemo(() => formatToolArguments(args), [args]);
  return (
    <div className="history-tool-section">
      <CopyButton label="Copy arguments" text={text} />
      <PagedToolText text={text} />
    </div>
  );
}

function CallRecord({ step, hasResult }: { step: ToolStep; hasResult: boolean }) {
  const { t } = useI18n();
  const edit = isEdit(step);
  const written =
    step.name === "write" && typeof step.args?.content === "string" ? step.args.content : undefined;
  const [showArgs, setShowArgs] = useState(!edit && written === undefined);
  const [showResult, setShowResult] = useState(
    !hasResult || step.status !== "done" || (!edit && written === undefined),
  );
  return (
    <>
      {edit && <ToolEditEvidence step={step} expanded />}
      {written !== undefined && (
        <section className="history-tool-section">
          <div className="history-tool-bar">
            <span className="history-tool-label">
              {t(step.status === "done" ? "Written content" : "Requested content")}
            </span>
            {written && <CopyButton label="Copy" text={written} />}
          </div>
          {written ? (
            <PagedToolText text={written} />
          ) : (
            <p className="history-tool-note">{t("Empty content")}</p>
          )}
        </section>
      )}
      <details
        className="history-tool-part"
        open={showArgs}
        onToggle={(event) => setShowArgs(event.currentTarget.open)}
      >
        <summary>{t("Arguments")}</summary>
        {showArgs && <CallArguments args={step.args} />}
      </details>
      {hasResult ? (
        <details
          className="history-tool-part"
          open={showResult}
          onToggle={(event) => setShowResult(event.currentTarget.open)}
        >
          <summary>{t("Result")}</summary>
          {showResult && (
            <div className="history-tool-section">
              {step.output && <CopyButton label="Copy output" text={step.output} />}
              {!!step.images?.length && <MessageImages images={step.images} />}
              {step.output ? (
                <PagedToolText text={step.output} />
              ) : (
                !step.images?.length && (
                  <p className="history-tool-note">{t("Tool returned no text output.")}</p>
                )
              )}
            </div>
          )}
        </details>
      ) : (
        <p className="history-tool-note">{t("No result was recorded for this call yet.")}</p>
      )}
    </>
  );
}

type LookupRequest = {
  readonly key: string;
  readonly refresh: number;
  readonly cursor?: string;
  readonly call?: ToolCallRef;
};

const router = { kind: "router" } as const;

export function HistoryToolDetail({
  projectId,
  owner = router,
  entryId,
  callId,
}: {
  projectId: ProjectId;
  owner?: AgentRef;
  entryId: number;
  callId: string;
}) {
  const { t, locale } = useI18n();
  const readEntries = useCallback(
    (options: ListEntriesOptions) => api.listAgentEntries(projectId, owner, options),
    [projectId, owner],
  );
  const key = `${projectId}:${owner.kind === "worker" ? owner.workerId : "router"}:${entryId}:${callId}`;
  const [request, setRequest] = useState<LookupRequest>({ key, refresh: 0 });
  if (request.key !== key) setRequest({ key, refresh: 0 });

  const load = useCallback(
    (signal: AbortSignal) =>
      loadHistoryToolLookupBatch(
        readEntries,
        {
          entryId,
          callId,
          cursor: request.cursor,
          call: request.call,
        },
        signal,
      ),
    [readEntries, entryId, callId, request.cursor, request.call],
  );
  const { data, error } = useQuery(load, request.refresh);

  if (!data) {
    if (error) {
      return (
        <div className="history-tool-detail">
          <ErrorLine message={error} />
          <button
            type="button"
            className="history-tool-action"
            onClick={() => setRequest({ key, refresh: request.refresh + 1 })}
          >
            {t("Retry")}
          </button>
        </div>
      );
    }
    return (
      <div className="history-tool-detail" aria-busy="true">
        <Loading />
      </div>
    );
  }

  if (!data.call || !data.step) {
    return (
      <div className="history-tool-detail">
        <p className="history-tool-note">
          {t("Couldn’t find this tool call in the conversation.")}
        </p>
        <button
          type="button"
          className="history-tool-action"
          onClick={() => setRequest({ key, refresh: request.refresh + 1 })}
        >
          {t("Retry")}
        </button>
      </div>
    );
  }

  const { step, hasResult: result } = data;
  const status = stepStatus(step, locale, step.output);
  const callError = !result ? data.call.error : undefined;
  const fullOutputPath = toolFullOutputPath(step.details);
  const reload = () => setRequest({ key, refresh: request.refresh + 1 });

  return (
    <div className="history-tool-detail" data-status={step.status}>
      {status || step.durationMs !== undefined || !result ? (
        <div className="history-tool-meta">
          {status && (
            <span
              className="status tool-status"
              data-failed={step.status === "failed" || undefined}
            >
              {status}
            </span>
          )}
          {step.durationMs !== undefined && step.durationMs >= 0 && (
            <span className="history-tool-duration tabular-nums">
              {t("Took {duration}", { duration: duration(step.durationMs) })}
            </span>
          )}
          {!result && (
            <button type="button" className="history-tool-refresh" onClick={reload}>
              {t("Refresh")}
            </button>
          )}
        </div>
      ) : null}

      {callError && <div className="history-tool-error">{callError}</div>}

      <CallRecord key={key} step={step} hasResult={result} />
      {data.nextCursor && (
        <button
          type="button"
          className="history-tool-action"
          onClick={() =>
            setRequest((previous) => ({
              key,
              cursor: data.nextCursor,
              call: data.call,
              refresh: previous.refresh + 1,
            }))
          }
        >
          {t("Search further for the result")}
        </button>
      )}

      {fullOutputPath && (
        <p className="history-tool-note">
          {t("Full output file: {path}", { path: fullOutputPath })}
        </p>
      )}

      <ToolNotes step={step} />

      {!!step.children?.length && (
        <section className="history-tool-nested">
          <div className="history-tool-label">
            {t("{count} tool calls", { count: step.children.length })}
          </div>
          <NestedCalls step={step} expanded />
        </section>
      )}
    </div>
  );
}
