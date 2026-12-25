import type { ProjectState, TicketId, TicketUsage } from "@eevee/protocol";

export function ticketUsageStale(
  state: ProjectState | undefined,
  running: Map<TicketId, number>,
): boolean {
  if (!state) return false;
  const next = new Map<TicketId, number>();
  let stale = running.size === 0;
  for (const { id, activity } of state.tickets) {
    const count = activity === "running" ? 1 : 0;
    if (running.get(id) === 1 && count === 0) stale = true;
    next.set(id, count);
  }
  for (const [id, count] of running) if (count === 1 && !next.has(id)) stale = true;
  running.clear();
  for (const [id, count] of next) running.set(id, count);
  return stale;
}

const tokenFormat = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const smallCost = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  maximumSignificantDigits: 2,
});
const largeCost = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});

export function formatTokens(tokens: number): string {
  return tokenFormat.format(tokens);
}

export function formatUsageCost(cost: number): string {
  return (cost < 1 ? smallCost : largeCost).format(cost);
}

type TicketUsageLabel = {
  readonly tokens: string;
  readonly cost?: string;
};

export function ticketUsageLabel(usage: TicketUsage | undefined): TicketUsageLabel | undefined {
  if (!usage || (usage.totalTokens <= 0 && usage.cost <= 0)) return undefined;
  const tokens = formatTokens(usage.totalTokens);
  if (usage.cost <= 0) return { tokens };
  const cost = formatUsageCost(usage.cost);
  return { tokens, cost };
}
