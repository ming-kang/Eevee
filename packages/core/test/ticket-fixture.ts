import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Ticket, TicketRun } from "@eevee/protocol";
import { RouterOutboxDoc } from "../src/events.ts";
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

export async function isProjectQuiet(
  project: Pick<ProjectHandle, "busy" | "harness" | "settled" | "snapshot">,
): Promise<boolean> {
  await project.settled();
  if (project.busy) return false;
  const state = await project.snapshot();
  if (state.router.activity === "running") return false;
  if (state.tickets.some((ticket) => ticket.status === "running" || ticket.status === "stopping")) {
    return false;
  }
  const outbox = await project.harness.snapshot(RouterOutboxDoc, BACKGROUND_CONTEXT);
  return (outbox?.pending.length ?? 0) === 0 && !project.busy;
}
