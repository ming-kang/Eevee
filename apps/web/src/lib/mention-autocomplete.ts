import type { TicketRecord, TicketView } from "@eevee/protocol";

export type MentionScope = "all" | "files" | "tickets";

export function filterTicketMentions(
  tickets: readonly TicketView[] | undefined,
  query: string,
  scope: MentionScope,
): readonly TicketRecord[] {
  if (!tickets || scope === "files") return [];
  const needle = query.trim().toLowerCase();

  return tickets
    .map((item) => item.ticket)
    .filter((ticket) => {
      if (needle === "") return ticket.status === "draft" || ticket.status === "open";
      return `${ticket.id} ${ticket.title}`.toLowerCase().includes(needle);
    })
    .sort((a, b) => {
      const aActive = a.status === "draft" || a.status === "open" ? 0 : 1;
      const bActive = b.status === "draft" || b.status === "open" ? 0 : 1;
      return aActive - bActive || b.updatedAt - a.updatedAt;
    })
    .slice(0, 8);
}
