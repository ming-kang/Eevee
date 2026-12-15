import type { ConversationViewPayload } from "@eevee/protocol";
import { memo, useCallback, useId, useMemo } from "react";
import { api, useQuery } from "./api.ts";
import { contextMeterState } from "./context-meter.ts";
import { useI18n } from "./i18n.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { formatTokens } from "./ticket-usage-core.ts";
import { asRecord } from "./transcript.ts";

type ContextUsageProps = {
  provider?: string;
  modelId?: string;
  entries?: ConversationViewPayload["entries"];
  compacting: boolean;
  compactionPolicy?: unknown;
};

export const ContextUsageMeter = memo(function ContextUsageMeter({
  provider,
  modelId,
  entries,
  compacting,
  compactionPolicy,
}: ContextUsageProps) {
  const { t } = useI18n();
  const load = useCallback(
    (signal: AbortSignal) =>
      provider ? api.listModels({ provider, signal }) : Promise.resolve({ models: [] }),
    [provider],
  );
  const { data } = useQuery(load, 0, Boolean(provider), {
    cacheKey: provider ? `models:provider:${provider}` : undefined,
    staleTimeMs: 60_000,
  });
  const contextWindow = useMemo(
    () =>
      data?.models.find((item) => item.provider === provider && item.id === modelId)?.contextWindow,
    [data, provider, modelId],
  );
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
  if (!provider || !modelId || !contextWindow || used === undefined || used <= 0)
    return compacting ? (
      <span className="context-meter" data-warm="true">
        {t("Compacting")}
      </span>
    ) : null;
  const policy = asRecord(compactionPolicy);
  const state = contextMeterState({
    used,
    contextWindow,
    provider,
    modelId,
    compacting,
    compactionPolicy: {
      ...policy,
      modelOverrides: asRecord(policy.modelOverrides),
    },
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
  used: number;
  compacting: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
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
        aria-label={compacting ? t("Compacting") : t("Context used {percent}%", { percent })}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none">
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
        <span>{compacting ? t("Compacting") : `${percent}%`}</span>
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
            {formatTokens(used)} <span className="text-subtle">/ {formatTokens(limit)}</span>
          </span>
          <div className="context-meter-bar" aria-hidden="true">
            <div style={{ width: `${Math.min(100, (used / limit) * 100)}%` }} />
          </div>
        </section>
      )}
    </>
  );
}
