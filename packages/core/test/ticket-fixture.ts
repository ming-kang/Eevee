import assert from "node:assert/strict";
import type { Ticket, TicketRun } from "@eevee/protocol";
import type { ProjectHandle } from "../src/index.ts";

export type StartedTicket = Ticket & { readonly run: TicketRun; readonly conversationId: number };

export async function startTicket(
  project: Pick<ProjectHandle, "tickets">,
  input: { readonly title: string; readonly prompt: string; readonly profile?: string },
): Promise<StartedTicket> {
  const created = await project.tickets.create({
    title: input.title,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
  });
  const sent = await project.tickets.send(created.id, input.prompt);
  assert.ok(sent.run, "sending a Ticket starts its run");
  return { ...sent, run: sent.run, conversationId: sent.run.conversationId };
}
