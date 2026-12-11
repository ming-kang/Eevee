import type { TicketUsage } from "@eevee/protocol";
import type { ProjectFeedSignal } from "./project-events-core.ts";

export function ticketUsageStale(signal: ProjectFeedSignal): boolean {
  if (signal.type === "snapshot") return true;
  return signal.event.type === "run.ended" || signal.event.type === "ticket.deleted";
}

export function formatUsageCost(cost: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    ...(cost < 1 ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 2 }),
  }).format(cost);
}

export function formatUsageTokens(tokens: number, locale: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(
    tokens,
  );
}

export type TicketUsageLabel = {
  readonly short: string;
  readonly tokens: string;
  readonly cost?: string;
};

export function ticketUsageLabel(
  usage: TicketUsage | undefined,
  locale: string,
): TicketUsageLabel | undefined {
  if (!usage || (usage.totalTokens <= 0 && usage.cost <= 0)) return undefined;
  const tokens = formatUsageTokens(usage.totalTokens, locale);
  if (usage.cost <= 0) return { short: tokens, tokens };
  const cost = formatUsageCost(usage.cost, locale);
  return { short: cost, tokens, cost };
}
