import { HubIcon } from "@earendil-works/elanor-icons-react";
import type { TicketId } from "@eevee/protocol";
import { useI18n } from "../../../lib/i18n.ts";
import {
  type DispatchAction,
  type DisplayItem,
  parseTicketSnapshot,
} from "../../../lib/transcript.ts";
import { Markdown } from "../../Markdown.tsx";
import { DisclosureLine } from "../DisclosureLine.tsx";
import { useInsideWorked } from "../WorkedContext.ts";
import { ToolBodyFrame } from "./ToolBodyFrame.tsx";
import { RowDuration, ToolStatusGlyph } from "./ToolRow.tsx";

function TicketMentionBadge({
  ticketId,
  onInspectTicket,
}: {
  readonly ticketId: TicketId;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  if (onInspectTicket) {
    return (
      <button
        type="button"
        className="ev-ticket-mention-pill"
        onClick={() => onInspectTicket(ticketId)}
      >
        @{ticketId}
      </button>
    );
  }
  return <span className="ev-chip-id">@{ticketId}</span>;
}

function DispatchActionBody({
  act,
  showHeader,
  bare,
  onInspectTicket,
}: {
  readonly act: DispatchAction;
  readonly showHeader: boolean;
  readonly bare: boolean;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const isError = act.status === "err";
  const snapshot = !isError && act.detail ? parseTicketSnapshot(act.detail) : undefined;
  const isMultilineDetail = Boolean(act.detail?.includes("\n"));

  const headerLeft = showHeader ? (
    <>
      <span className="ev-tool-dispatch-subverb">{act.verb}</span>
      {act.target && <span className="ev-tool-path-full ev-truncate">{act.target}</span>}
      {act.ticketId && (
        <TicketMentionBadge ticketId={act.ticketId} onInspectTicket={onInspectTicket} />
      )}
      {snapshot?.status && <span className="ev-tool-lang-tag">{snapshot.status}</span>}
    </>
  ) : snapshot && (snapshot.status || snapshot.metaLines.length > 0) ? (
    <>
      {snapshot.status && <span className="ev-tool-lang-tag">{snapshot.status}</span>}
      {snapshot.metaLines.map((line) => (
        <span key={line} className="ev-tool-path-full ev-truncate">
          {line}
        </span>
      ))}
    </>
  ) : undefined;

  const copyText = snapshot
    ? act.detail
    : act.promptText
      ? act.detail
        ? `${act.promptText}\n\n${act.detail}`
        : act.promptText
      : isMultilineDetail
        ? act.detail
        : undefined;

  return (
    <ToolBodyFrame
      bare={bare}
      headerLeft={headerLeft}
      copyText={copyText}
      diagnostics={act.diagnostics}
    >
      {isError ? (
        <div className="ev-tool-error-pad">
          <div className="ev-error-banner">{act.detail || act.verb}</div>
        </div>
      ) : snapshot ? (
        snapshot.bodyMarkdown ? (
          <div className="ev-tool-md-pad">
            <Markdown compact text={snapshot.bodyMarkdown} onInspectTicket={onInspectTicket} />
          </div>
        ) : (
          <div className="ev-tool-dispatch-status">{snapshot.title}</div>
        )
      ) : act.promptText ? (
        <>
          <div className="ev-tool-md-pad">
            <Markdown compact text={act.promptText} onInspectTicket={onInspectTicket} />
          </div>
          {act.detail && <div className="ev-tool-dispatch-foot">{act.detail}</div>}
        </>
      ) : isMultilineDetail && act.detail ? (
        <div className="ev-tool-md-pad">
          <Markdown compact text={act.detail} onInspectTicket={onInspectTicket} />
        </div>
      ) : act.detail ? (
        <div className="ev-tool-dispatch-status">{act.detail}</div>
      ) : undefined}
    </ToolBodyFrame>
  );
}

export function DispatchToolView({
  item,
  wrapClass,
  setRootRef,
  onInspectTicket,
}: {
  readonly item: Extract<DisplayItem, { kind: "dispatch" }>;
  readonly wrapClass?: string;
  readonly setRootRef: (el: HTMLElement | null) => void;
  readonly onInspectTicket?: (ticketId: TicketId) => void;
}) {
  const { t } = useI18n();
  const insideWorked = useInsideWorked();
  const single = item.actions.length === 1 ? item.actions[0] : undefined;
  const hasErr = item.actions.some((a) => a.status === "err");
  const hasDetail = item.actions.some((a) =>
    Boolean(a.detail || a.promptText || (a.diagnostics && a.diagnostics.length > 0)),
  );

  let totalDurationMs: number | undefined;
  for (const act of item.actions) {
    if (act.durationMs !== undefined) {
      totalDurationMs = (totalDurationMs ?? 0) + act.durationMs;
    }
  }

  const summaryNode = single ? (
    <>
      {hasErr && <ToolStatusGlyph status="error" />}
      <span className={`ev-tool-verb${item.live ? " ev-shiny" : ""}`}>{single.verb}</span>
      {single.target && (
        <span className="ev-tool-target ev-tool-target-ui ev-truncate">{single.target}</span>
      )}
    </>
  ) : (
    <>
      {hasErr && <ToolStatusGlyph status="error" />}
      <span className={`ev-tool-verb ev-truncate${item.live ? " ev-shiny" : ""}`}>
        {item.actions
          .map((a) => {
            const label = a.target ?? (a.ticketId ? `@${a.ticketId}` : undefined);
            return label ? `${a.verb} ${label}` : a.verb;
          })
          .join(" · ")}
      </span>
    </>
  );

  const trailingMeta =
    hasErr || (totalDurationMs !== undefined && totalDurationMs >= 1000) ? (
      <>
        {hasErr && (
          <span className="ev-tool-meta-pill" data-tone="danger">
            {t("transcript.failed")}
          </span>
        )}
        <RowDuration ms={totalDurationMs} />
      </>
    ) : undefined;

  const trailingAction = single?.ticketId ? (
    <TicketMentionBadge ticketId={single.ticketId} onInspectTicket={onInspectTicket} />
  ) : undefined;

  if (!hasDetail) {
    return (
      <div
        ref={setRootRef}
        className={`ev-proc${wrapClass ? ` ${wrapClass}` : ""}`}
        data-item-key={item.key}
        data-nested={insideWorked || undefined}
      >
        <div className="ev-proc-row">
          <div className="ev-proc-trigger static">
            {!insideWorked && (
              <span className="ev-proc-icon-slot" aria-hidden="true">
                <span className="ev-proc-glyph">
                  <HubIcon width={13} height={13} />
                </span>
              </span>
            )}
            {summaryNode}
          </div>
          {(trailingMeta || trailingAction) && (
            <span className="ev-proc-trailing">
              {trailingMeta}
              {trailingAction}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <DisclosureLine
      ref={setRootRef}
      itemKey={item.key}
      wrapClass={wrapClass}
      forceOpen={hasErr}
      icon={<HubIcon width={13} height={13} />}
      summary={summaryNode}
      trailing={trailingMeta}
      trailingAction={trailingAction}
    >
      {single ? (
        <DispatchActionBody
          act={single}
          showHeader={false}
          bare={false}
          onInspectTicket={onInspectTicket}
        />
      ) : (
        <div className="ev-proc-body ev-tool-body-wrap">
          {item.actions.map((act) => (
            <DispatchActionBody
              key={act.id}
              act={act}
              showHeader
              bare
              onInspectTicket={onInspectTicket}
            />
          ))}
        </div>
      )}
    </DisclosureLine>
  );
}
