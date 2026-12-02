import { effectiveContextTokens } from "@eevee/protocol";

export type ContextBudgetBreakdown = {
  readonly targetTokens: number;
  readonly effectiveTokens: number;
  readonly capped: boolean;
  readonly reservedRatio: number;
  readonly headroomRatio: number;
  readonly reservedTokens: number;
  readonly headroomTokens: number;
};

export function computeContextBudgetBreakdown(input: {
  readonly contextWindow: number | undefined;
  readonly targetTokens: number;
  readonly reservedRatio: number;
}): ContextBudgetBreakdown {
  const effectiveTokens = effectiveContextTokens(input.contextWindow, input.targetTokens);
  const capped = input.contextWindow !== undefined && effectiveTokens < input.targetTokens;
  const reservedRatio = Math.max(0, Math.min(1, input.reservedRatio));
  const headroomRatio = Math.max(0, 1 - reservedRatio);
  const reservedTokens = Math.round(effectiveTokens * reservedRatio);
  const headroomTokens = Math.max(0, effectiveTokens - reservedTokens);
  return {
    targetTokens: input.targetTokens,
    effectiveTokens,
    capped,
    reservedRatio,
    headroomRatio,
    reservedTokens,
    headroomTokens,
  };
}
