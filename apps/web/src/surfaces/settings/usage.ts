import type { ProjectId, ProjectUsageResponse, UsageStatePayload } from "@eevee/protocol";

export function usageIds(projects: readonly { id: ProjectId }[], wanted: string | undefined) {
  return projects.filter(({ id }) => wanted === "all" || id === wanted).map(({ id }) => id);
}

export type Usage = { tokens: number; cost: number; unpriced: boolean };
const empty = (): Usage => ({ tokens: 0, cost: 0, unpriced: false });

function add(usage: Usage, tokens: number, cost: number, unpriced = tokens > 0 && cost === 0) {
  usage.tokens += tokens;
  usage.cost += cost;
  usage.unpriced ||= unpriced;
}

function aggregate(groups: readonly UsageStatePayload["models"][]) {
  const rows = new Map<string, Usage>();
  for (const group of groups) {
    for (const [name, value] of Object.entries(group)) {
      if (value.totalTokens === 0 && value.cost.total === 0) continue;
      const row = rows.get(name) ?? empty();
      add(row, value.totalTokens, value.cost.total);
      rows.set(name, row);
    }
  }
  return Array.from(rows, ([name, usage]) => ({ name, ...usage })).sort(
    (a, b) => b.cost - a.cost || b.tokens - a.tokens,
  );
}

export function usageReport(
  responses: readonly ProjectUsageResponse[],
  range: number,
  now = new Date(),
) {
  const total = empty();
  const period = empty();
  const models = aggregate(responses.map((item) => item.usage.models));
  const tools = aggregate(responses.map((item) => item.usage.tools));
  for (const row of [...models, ...tools]) add(total, row.tokens, row.cost, row.unpriced);
  const buckets = new Map<string, Usage>();
  const roles = { router: empty(), worker: empty(), compaction: empty() };
  for (const response of responses) {
    for (const item of response.daily) {
      const bucket = buckets.get(item.date) ?? empty();
      add(bucket, item.totalTokens, item.cost);
      buckets.set(item.date, bucket);
    }
    for (const role of ["router", "worker", "compaction"] as const) {
      const row = response.byRole[role];
      add(roles[role], row.totalTokens, row.cost);
    }
  }
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daily = Array.from({ length: range }, (_, i) => {
    const date = new Date(today - (range - i - 1) * 86_400_000).toISOString().slice(0, 10);
    const day = buckets.get(date) ?? empty();
    add(period, day.tokens, day.cost, day.unpriced);
    return { date, ...day };
  });
  return { total, period, models, tools, daily, roles };
}
