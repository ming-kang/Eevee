import type { AgentState, ConversationViewPayload, ModelInfo } from "@eevee/protocol";
import { useMemo } from "react";
import { contextMeterState, contextRingTone, contextUsage } from "./context-meter.ts";
import { useI18n } from "./i18n.tsx";
import { formatTokens } from "./ticket-usage-core.ts";

export function useContextUsage(
  model?: ModelInfo,
  entries?: ConversationViewPayload["entries"],
  compactionPolicy?: AgentState["compaction"],
) {
  const { t } = useI18n();
  const used = useMemo(() => contextUsage(entries), [entries]);
  if (!model?.contextWindow || used === undefined) return;
  const { limit, percent, warm } = contextMeterState({
    used,
    contextWindow: model.contextWindow,
    provider: model.provider,
    modelId: model.id,
    compactionPolicy,
  });
  const count = `${formatTokens(used)} / ${formatTokens(limit)}`;
  const label = `${t("Context used {percent}%", { percent })} · ${t("{count} tokens", { count })}`;
  return { label, percent, warm };
}

export function ContextUsageRing({ percent, warm }: { percent: number; warm: boolean }) {
  return (
    <svg
      className="context-ring"
      aria-hidden="true"
      viewBox="0 0 46 46"
      fill="none"
      strokeWidth="2.5"
      data-tone={contextRingTone(percent, warm)}
    >
      <circle cx="23" cy="23" r="21.5" stroke="var(--ev-fg)" strokeOpacity="0.13" />
      {percent > 0 && (
        <circle
          className="context-ring-arc"
          cx="23"
          cy="23"
          r="21.5"
          strokeLinecap="round"
          transform="rotate(-90 23 23)"
          pathLength="100"
          strokeDasharray={`${percent} 100`}
        />
      )}
    </svg>
  );
}
