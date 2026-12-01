import type {
  TicketAction,
  TicketActivity,
  TicketDisplayStatus,
  TicketStatus,
} from "./schemas/common.ts";
import type { TicketRecord } from "./schemas/ticket.ts";

export type TicketActionTarget = {
  readonly ticket: Pick<TicketRecord, "status">;
  readonly activity?: TicketActivity;
};

export function deriveTicketDisplayStatus(
  status: TicketStatus,
  pendingInboxCount: number,
): TicketDisplayStatus {
  switch (status) {
    case "draft":
      return "draft";
    case "open":
      return pendingInboxCount > 0 ? "needs_you" : "active";
    case "done":
      return "done";
    case "cancelled":
      return "cancelled";
  }
}

export function availableTicketActions(view: TicketActionTarget): readonly TicketAction[] {
  switch (view.ticket.status) {
    case "draft":
      return ["edit", "delete", "start"];
    case "open":
      return [
        "edit",
        "send",
        ...(view.activity === "running" ? (["pause"] as const) : []),
        ...(view.activity === "failed" ? (["retry"] as const) : []),
        "accept",
        "cancel",
      ];
    case "done":
    case "cancelled":
      return ["fork"];
  }
}

export function isTicketActionAllowed(view: TicketActionTarget, action: TicketAction): boolean {
  return availableTicketActions(view).includes(action);
}
