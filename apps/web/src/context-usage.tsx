import type { AgentState, ConversationViewPayload, ModelInfo } from "@eevee/protocol";
import { memo, useMemo } from "react";
import { contextMeterState, contextUsage } from "./context-meter.ts";
import { useI18n } from "./i18n.tsx";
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
  const { t } = useI18n();
  const { provider, id: modelId, contextWindow } = model ?? {};
  const used = useMemo(() => contextUsage(entries), [entries]);
  if (!provider || !modelId || !contextWindow) return null;
  const { limit, percent, warm } = contextMeterState({
    used: used ?? 0,
    contextWindow,
    provider,
    modelId,
    compactionPolicy,
  });
  const usage = used === undefined ? t("Context usage") : t("Context used {percent}%", { percent });
  const count = `${used === undefined ? "—" : formatTokens(used)} / ${formatTokens(limit)}`;
  const label = `${usage} · ${t("{count} tokens", { count })}`;
  return (
    <span
      role="img"
      className="context-meter"
      data-warm={warm || undefined}
      aria-label={label}
      title={label}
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
    </span>
  );
});
