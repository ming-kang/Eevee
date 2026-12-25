import { defineSignal, defineTask } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { TicketId } from "@eevee/protocol";

export const TICKET_ANCHOR_TASK_NAME = "eevee.ticket-anchor";

const TicketAnchorHold = defineSignal({
  name: "eevee.ticket-anchor-hold",
  version: 1,
  schema: obj({}),
});

export const TicketAnchorTask = defineTask<{ ticketId: TicketId }, { phase: "hold" }, null>({
  name: TICKET_ANCHOR_TASK_NAME,
  version: 1,
  initial: () => ({ phase: "hold" }),
  phases: {
    hold: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "sleeping" as const,
          checkpoint: { phase: "hold" as const },
          signals: [TicketAnchorHold.key("hold")],
        }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({
        status: "terminal" as const,
        outcome: { status: "aborted" as const, reason: "ticket-closed" },
      }),
      context,
    );
  },
});
