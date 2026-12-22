import type { DailyUsageBucket, ProjectUsageResponse, UsageStatePayload } from "@eevee/protocol";

const DAY_MS = 86_400_000;

type RoleUsage = ProjectUsageResponse["byRole"];

export type UsageRow = {
  readonly name: string;
  readonly tokens: number;
  readonly cost: number;
  readonly unpriced: boolean;
};

export type UsageReport = {
  readonly tokens: number;
  readonly cost: number;
  readonly unpriced: boolean;
  readonly models: readonly UsageRow[];
  readonly byRole: RoleUsage;
  readonly daily: readonly Pick<DailyUsageBucket, "date" | "totalTokens" | "cost">[];
};

export type UsageDay = { readonly date: string; readonly tokens: number; readonly cost: number };

function usageRows(reports: readonly UsageStatePayload["models"][]): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  for (const report of reports) {
    for (const [name, { totalTokens, cost }] of Object.entries(report)) {
      const held = rows.get(name) ?? { name, tokens: 0, cost: 0, unpriced: false };
      const tokens = held.tokens + totalTokens;
      const total = held.cost + cost.total;
      rows.set(name, { name, tokens, cost: total, unpriced: tokens > 0 && total === 0 });
    }
  }
  return [...rows.values()]
    .filter(({ tokens, cost }) => tokens > 0 || cost > 0)
    .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
}

const sum = <T>(items: readonly T[], value: (item: T) => number) =>
  items.reduce((total, item) => total + value(item), 0);

export function usageReport(responses: readonly ProjectUsageResponse[]): UsageReport {
  const models = usageRows(responses.map(({ usage }) => usage.models));
  const counted = [...models, ...usageRows(responses.map(({ usage }) => usage.tools))];
  const role = (name: keyof RoleUsage) => ({
    totalTokens: sum(responses, ({ byRole }) => byRole[name].totalTokens),
    cost: sum(responses, ({ byRole }) => byRole[name].cost),
  });
  const days = Map.groupBy(
    responses.flatMap(({ daily }) => daily),
    ({ date }) => date,
  );
  return {
    tokens: sum(counted, ({ tokens }) => tokens),
    cost: sum(counted, ({ cost }) => cost),
    unpriced: models.some(({ unpriced }) => unpriced),
    models,
    byRole: { router: role("router"), worker: role("worker"), compaction: role("compaction") },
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
