import { isClosedTicket, type ProjectId, type TicketId, ticketTitle } from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";

export type TicketTarget = {
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  readonly action: "close" | "open" | "delete";
};

export type Confirmation = TicketTarget & {
  readonly title: string;
  readonly revision: number;
  readonly requestId: string;
  readonly closed: boolean;
  readonly hasOpenWorkers: boolean;
};

export class TicketPreviews {
  #sequence = 0;
  #request?: AbortController;

  cancel() {
    this.#sequence++;
    this.#request?.abort();
    this.#request = undefined;
  }

  async prepare(
    target: TicketTarget,
    getTicket: EeveeClient["getTicket"],
  ): Promise<Confirmation | undefined> {
    this.cancel();
    const sequence = this.#sequence;
    const request = new AbortController();
    this.#request = request;
    try {
      const { ticket } = await getTicket(target.projectId, target.ticketId, request.signal);
      if (this.#sequence !== sequence) return;
      return {
        ...target,
        revision: ticket.revision,
        requestId: crypto.randomUUID(),
        title: ticketTitle(ticket.content) || ticket.id,
        closed: isClosedTicket(ticket),
        hasOpenWorkers: ticket.workers.some((worker) => worker.closedAt === undefined),
      };
    } catch (error) {
      if (this.#sequence === sequence) throw error;
    } finally {
      if (this.#sequence === sequence) this.#request = undefined;
    }
  }
}

export function commitTicket(
  api: Pick<EeveeClient, "closeTicket" | "openTicket" | "deleteTicket">,
  { projectId, ticketId, action, revision, requestId }: Confirmation,
  signal: AbortSignal,
) {
  const input = { revision, requestId };
  switch (action) {
    case "close":
      return api.closeTicket(projectId, ticketId, input, signal);
    case "open":
      return api.openTicket(projectId, ticketId, input, signal);
    case "delete":
      return api.deleteTicket(projectId, ticketId, input, signal);
  }
}
