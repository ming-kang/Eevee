import type { ParsedConversationAgent } from "@eevee/protocol";
import { asRecord } from "./transcript-tools.ts";

export function contextMeterState({
  used,
  contextWindow,
  compactionPolicy,
  provider,
  modelId,
  compacting,
}: {
  used: number;
  contextWindow: number;
  compactionPolicy?: ParsedConversationAgent["compaction"];
  provider: string;
  modelId: string;
  compacting: boolean;
}) {
  const overrides = asRecord(compactionPolicy?.modelOverrides);
  const override = asRecord(overrides[`${provider}/${modelId}`]);
  const reserve = override.reserveTokens ?? compactionPolicy?.reserveTokens;
  const enabled = override.enabled ?? compactionPolicy?.enabled;
  const limit =
    typeof reserve === "number" && reserve > 0 && reserve < contextWindow
      ? contextWindow - reserve
      : contextWindow;
  return {
    limit,
    percent: Math.min(100, Math.round((used / limit) * 100)),
    warm: compacting || (enabled !== false && used >= limit * 0.9),
  };
}
