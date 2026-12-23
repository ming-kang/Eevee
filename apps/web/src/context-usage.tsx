import type { ConversationViewPayload, ModelInfo, ParsedConversationAgent } from "@eevee/protocol";
import { memo, useId, useMemo } from "react";
import { contextMeterState } from "./context-meter.ts";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { formatTokens } from "./ticket-usage-core.ts";
import { asRecord } from "./transcript-tools.ts";

type ContextUsageProps = {
  model?: ModelInfo;
  entries?: ConversationViewPayload["entries"];
  compacting: boolean;
  compactionPolicy?: ParsedConversationAgent["compaction"];
};

export const ContextUsageMeter = memo(function ContextUsageMeter({
  model,
  entries,
  compacting,
  compactionPolicy,
}: ContextUsageProps) {
  const { t } = useI18n();
  const { provider, id: modelId, contextWindow } = model ?? {};
  const used = useMemo(() => {
    if (!entries || !provider || !modelId) return undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.kind === "pi.compaction") return undefined;
      const models = entries[i]?.model;
      if (!models) continue;
      for (let j = models.length - 1; j >= 0; j--) {
        const message = models[j];
        if (
          message &&
          message.role === "assistant" &&
          message.stopReason !== "error" &&
          message.stopReason !== "aborted" &&
          asRecord(message).provider === provider &&
          asRecord(message).model === modelId
        ) {
          return message.usage?.totalTokens;
        }
      }
    }
    return undefined;
  }, [entries, provider, modelId]);
  if (!provider || !modelId || !contextWindow)
    return compacting ? (
      <span className="context-meter" data-warm="true">
        {t("Compacting")}
      </span>
    ) : null;
  const state = contextMeterState({
    used: used ?? 0,
    contextWindow,
    provider,
    modelId,
    compacting,
    compactionPolicy,
  });
  return <ContextMeterButton {...state} used={used} compacting={compacting} />;
});

function ContextMeterButton({
  used,
  compacting,
  limit,
  percent,
  warm,
}: ReturnType<typeof contextMeterState> & {
  used?: number;
  compacting: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const label = compacting
    ? t("Compacting")
    : used === undefined
      ? t("Context usage")
      : t("Context used {percent}%", { percent });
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
        aria-busy={compacting}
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
        {compacting && <span>{label}</span>}
      </button>
      {open && (
        <section
          id={id}
          className="picker-surface picker-popover context-meter-popover"
          data-warm={warm || undefined}
          aria-busy={compacting}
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
