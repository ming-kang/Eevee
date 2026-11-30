export const DEFAULT_ROUTER_CONTEXT_TOKENS = 400_000;
export const DEFAULT_ROUTER_KEEP_RECENT_RATIO = 0.25;
export const DEFAULT_ROUTER_MEMORY_VIEW_RATIO = 0.15;
export const DEFAULT_WORKER_CONTEXT_TOKENS = 400_000;
export const DEFAULT_WORKER_KEEP_RECENT_RATIO = 0.25;
export const MAX_CONTEXT_RATIO_SUM = 0.85;
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

export function computeEffectiveContextTokens(
  contextWindow: number | undefined,
  targetTokens: number,
): number {
  if (contextWindow === undefined || contextWindow <= 0) {
    return targetTokens;
  }
  const reserve = Math.max(DEFAULT_COMPACTION_RESERVE_TOKENS, contextWindow - targetTokens);
  return contextWindow > reserve ? contextWindow - reserve : targetTokens;
}

export function estimateTextTokens(text: string): number {
  let cjk = 0;
  let rest = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      cjk += 1;
    } else {
      rest += 1;
    }
  }
  return Math.ceil(cjk * 1.5 + rest / 4);
}
