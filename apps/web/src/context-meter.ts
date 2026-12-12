const CONTEXT_METER_VISIBLE_PERCENT = 50;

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
  compactionPolicy: {
    reserveTokens?: unknown;
    enabled?: unknown;
    modelOverrides?: Record<string, unknown>;
  };
  provider: string;
  modelId: string;
  compacting: boolean;
}) {
  const override = compactionPolicy.modelOverrides?.[`${provider}/${modelId}`];
  const overrideReserve =
    typeof override === "object" && override !== null && "reserveTokens" in override
      ? override.reserveTokens
      : undefined;
  const reserve = overrideReserve ?? compactionPolicy.reserveTokens;
  const limit =
    typeof reserve === "number" && reserve > 0 && reserve < contextWindow
      ? contextWindow - reserve
      : contextWindow;
  const percent = Math.min(100, Math.round((used / limit) * 100));
  return {
    limit,
    percent,
    warm: compacting || (compactionPolicy.enabled !== false && used >= limit * 0.9),
    capped: limit < contextWindow,
    visible: compacting || percent >= CONTEXT_METER_VISIBLE_PERCENT,
  };
}
