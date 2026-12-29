import type { AgentState, ConversationViewPayload, ModelInfo } from "@eevee/protocol";
import { memo, useId, useMemo } from "react";
import { contextMeterState, contextUsage } from "./context-meter.ts";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { formatTokens } from "./ticket-usage-core.ts";

type ContextUsageProps = {
  model?: ModelInfo;
  entries?: ConversationViewPayload["entries"];
  compactionPolicy?: AgentState["compaction"];
};

export const ContextUsageMeter = memo(function ContextUsageMeter({
  model,
  entries,
  compactionPolicy,
}: ContextUsageProps) {
  const { provider, id: modelId, contextWindow } = model ?? {};
  const used = useMemo(() => contextUsage(entries), [entries]);
  if (!provider || !modelId || !contextWindow) return null;
  const state = contextMeterState({
    used: used ?? 0,
    contextWindow,
    provider,
    modelId,
    compactionPolicy,
  });
  return <ContextMeterButton {...state} used={used} />;
});

function ContextMeterButton({
  used,
  limit,
  percent,
  warm,
}: ReturnType<typeof contextMeterState> & {
  used?: number;
}) {
  const { t } = useI18n();
  const id = useId();
  const label = used === undefined ? t("Context usage") : t("Context used {percent}%", { percent });
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover<HTMLElement>(
    "up",
    160,
    120,
    "center",
  );

  return (
    <>
      <button
        type="button"
        className="context-meter"
        ref={trigger}
        data-warm={warm || undefined}
        aria-label={label}
        title={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 14 14" fill="none">
          <circle className="context-meter-track" cx="7" cy="7" r="5.5" strokeWidth="2" />
          {percent > 0 && (
            <circle
              cx="7"
              cy="7"
              r="5.5"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              transform="rotate(-90 7 7)"
              pathLength="100"
              strokeDasharray={`${percent} 100`}
            />
          )}
        </svg>
      </button>
      {open && (
        <section
          id={id}
          className="picker-surface picker-popover context-meter-popover"
          data-warm={warm || undefined}
          popover="manual"
          ref={popover}
          style={position}
          aria-label={t("Context usage")}
        >
          <span>
            {used === undefined ? "—" : formatTokens(used)}{" "}
            <span className="text-subtle">/ {formatTokens(limit)}</span>
          </span>
          <div className="context-meter-bar" aria-hidden="true">
            <div style={{ width: `${Math.min(100, ((used ?? 0) / limit) * 100)}%` }} />
          </div>
        </section>
      )}
    </>
  );
}
