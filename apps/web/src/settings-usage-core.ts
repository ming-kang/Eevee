import type { DailyUsageBucket, UsageStatePayload } from "@eevee/protocol";

export function summarizeUsage(usage: UsageStatePayload) {
  return [...Object.values(usage.models), ...Object.values(usage.tools)].reduce(
    (total, metrics) => ({
      tokens: total.tokens + metrics.totalTokens,
      cost: total.cost + metrics.cost.total,
    }),
    { tokens: 0, cost: 0 },
  );
}

export function lastUsageDays(buckets: readonly DailyUsageBucket[], now = new Date()) {
  const byDate = new Map(buckets.map((bucket) => [bucket.date, bucket]));
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: 14 }, (_, index) => {
    const date = new Date(midnight - (13 - index) * 86_400_000).toISOString().slice(0, 10);
    const usage = byDate.get(date);
    return { date, tokens: usage?.totalTokens ?? 0, cost: usage?.cost ?? 0 };
  });
}
