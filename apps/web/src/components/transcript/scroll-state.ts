export const STICK_THRESHOLD_PX = 90;
export const SCROLL_FAB_THRESHOLD_PX = 180;
export const FADE_EDGE_PX = 12;

export type ScrollMetricsInput = {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
};

export type ScrollIndicators = {
  readonly distBottom: number;
  readonly stick: boolean;
  readonly fadeTop: boolean;
  readonly fadeBottom: boolean;
  readonly showScrollBottom: boolean;
};

export function computeScrollIndicators(metrics: ScrollMetricsInput): ScrollIndicators {
  const distBottom = Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight);
  return {
    distBottom,
    stick: distBottom < STICK_THRESHOLD_PX,
    fadeTop: metrics.scrollTop > FADE_EDGE_PX,
    fadeBottom: distBottom > FADE_EDGE_PX,
    showScrollBottom: distBottom > SCROLL_FAB_THRESHOLD_PX,
  };
}

export function nextScrollTopForContentUpdate(
  stick: boolean,
  metrics: Pick<ScrollMetricsInput, "scrollTop" | "scrollHeight">,
): number {
  return stick ? metrics.scrollHeight : metrics.scrollTop;
}

export function didConversationTargetChange(
  previousRef: string | undefined,
  activeRef: string,
): boolean {
  return previousRef !== activeRef;
}
