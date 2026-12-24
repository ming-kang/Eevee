import type { TicketId, TicketUsage } from "@eevee/protocol";
import type { ProjectFeedSignal } from "./project-events-core.ts";

export function ticketUsageStale(
  signal: ProjectFeedSignal,
  running: Map<TicketId, number>,
): boolean {
  const { tickets } = signal.type === "snapshot" ? signal.state : signal.change;
  let stale = signal.type === "snapshot" || signal.change.removedTicketIds.length > 0;
  for (const { id, activity } of tickets) {
    const count = activity === "running" ? 1 : 0;
    if (count < (running.get(id) ?? Infinity)) stale = true;
    running.set(id, count);
  }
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
