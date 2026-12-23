import type { DailyUsageBucket, ProjectUsageResponse, UsageStatePayload } from "@eevee/protocol";
import type { Translate } from "./i18n-core.ts";
import { formatUsageCost } from "./ticket-usage-core.ts";

const DAY_MS = 86_400_000;

const ROLES = [
  ["router", "Router"],
  ["worker", "Worker"],
  ["compaction", "Compaction"],
] as const;

type Usage = { readonly tokens: number; readonly cost: number };

export type UsageRow<Name extends string = string> = Usage & { readonly name: Name };

export type UsageReport = {
  readonly tokens: number;
  readonly cost: number;
  readonly unpriced: boolean;
  readonly models: readonly UsageRow[];
  readonly roles: readonly UsageRow<(typeof ROLES)[number][1]>[];
  readonly daily: readonly Pick<DailyUsageBucket, "date" | "totalTokens" | "cost">[];
};

export type UsageDay = Usage & { readonly date: string };

const isUsed = ({ tokens, cost }: Usage) => tokens > 0 || cost > 0;
const isUnpriced = ({ tokens, cost }: Usage) => tokens > 0 && cost === 0;

export function usageCostLabel(usage: Usage, t: Translate): string {
  return isUnpriced(usage) ? t("No price") : formatUsageCost(usage.cost);
}

function usageRows(reports: readonly UsageStatePayload["models"][]): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  for (const report of reports) {
    for (const [name, { totalTokens, cost }] of Object.entries(report)) {
      const held = rows.get(name) ?? { name, tokens: 0, cost: 0 };
      rows.set(name, { name, tokens: held.tokens + totalTokens, cost: held.cost + cost.total });
    }
  }
  return [...rows.values()].filter(isUsed).sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
}

const sum = <T>(items: readonly T[], value: (item: T) => number) =>
  items.reduce((total, item) => total + value(item), 0);

export function usageReport(responses: readonly ProjectUsageResponse[]): UsageReport {
  const models = usageRows(responses.map(({ usage }) => usage.models));
  const counted = [...models, ...usageRows(responses.map(({ usage }) => usage.tools))];
  const days = Map.groupBy(
    responses.flatMap(({ daily }) => daily),
    ({ date }) => date,
  );
  return {
    tokens: sum(counted, ({ tokens }) => tokens),
    cost: sum(counted, ({ cost }) => cost),
    unpriced: models.some(isUnpriced),
    models,
    roles: ROLES.map(([role, name]) => ({
      name,
      tokens: sum(responses, ({ byRole }) => byRole[role].totalTokens),
      cost: sum(responses, ({ byRole }) => byRole[role].cost),
    })).filter(isUsed),
    daily: [...days].map(([date, buckets]) => ({
      date,
      totalTokens: sum(buckets, ({ totalTokens }) => totalTokens),
      cost: sum(buckets, ({ cost }) => cost),
    })),
  };
}

export function lastUsageDays(
  buckets: UsageReport["daily"],
  count: number,
  now = new Date(),
): UsageDay[] {
  const byDate = new Map(buckets.map((bucket) => [bucket.date, bucket]));
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(midnight - (count - 1 - index) * DAY_MS).toISOString().slice(0, 10);
    const usage = byDate.get(date);
    return { date, tokens: usage?.totalTokens ?? 0, cost: usage?.cost ?? 0 };
  });
}
