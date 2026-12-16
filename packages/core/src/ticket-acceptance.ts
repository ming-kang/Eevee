import type { Tx } from "@earendil-works/pi-durable";
import {
  type CompleteTicketRequest,
  formatReportId,
  isClosedTicket,
  type TicketAcceptance,
  type TicketAcceptanceInput,
} from "@eevee/protocol";
import type { StoredTicket, TicketCloser } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";
import { TicketResultsDoc, ticketResultInTx } from "./ticket-results.ts";
import { hasActiveRun } from "./ticket-workers.ts";

export function isCompletionReplay(
  ticket: StoredTicket,
  { status, expectedRevision, acceptance }: CompleteTicketRequest,
  by: TicketCloser,
): boolean {
  if (
    ticket.status !== status ||
    expectedRevision !== ticket.revision - 1 ||
    ticket.lastCloseRevision !== ticket.revision
  )
    return false;
  const saved = ticket.acceptance;
  if (!saved) return !acceptance && by === "user";
  return (
    acceptance !== undefined &&
    saved.by === by &&
    saved.conclusion === (acceptance.conclusion?.trim() || undefined) &&
    saved.runs.length === acceptance.runs.length &&
    saved.runs.every((run, i) => run === acceptance.runs[i])
  );
}

async function verifyEvidence(
  tx: Tx,
  ticket: StoredTicket,
  input: TicketAcceptanceInput,
): Promise<void> {
  const { runs, rechecked } = input;
  if (new Set(runs).size !== runs.length)
    throw new ProjectError("invalid_message", "A report can be cited only once.");
  if (!runs.some((run) => run > (ticket.closedThrough ?? 0)))
    throw new ProjectError("invalid_message", "Include a new delivery since reopening the Ticket.");
  for (const run of runs) {
    const id = formatReportId(run);
    const result = await ticketResultInTx(tx, ticket.id, run);
    if (result?.outcome !== "review")
      throw new ProjectError(
        "invalid_message",
        `${id} is not a delivery on ${ticket.id}. Cite a successful review report.`,
      );
    if (result.accepted !== true)
      throw new ProjectError("invalid_message", `${id} has not been approved by the Router.`);
    if (!result.text || result.specVersion === undefined)
      throw new ProjectError("invalid_message", `The original report for ${id} is unavailable.`);
    if (result.specVersion !== ticket.specVersion && !rechecked)
      throw new ProjectError(
        "invalid_message",
        `${id} used spec v${result.specVersion}. Recheck against v${ticket.specVersion} before setting rechecked=true.`,
      );
  }
}

export async function completeTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: CompleteTicketRequest,
  by: TicketCloser,
  now: number,
): Promise<TicketEventDraft[]> {
  const from = ticket.status;
  if (ticket.activeTasks || from === "stopping" || ticket.workers.some(hasActiveRun))
    throw new ProjectError(
      "ticket_busy",
      "Wait for Workers and background tasks to finish or explicitly stop them before accepting this Ticket.",
    );
  if (input.expectedRevision === undefined)
    throw new ProjectError(
      "invalid_message",
      "Read the Ticket and supply expectedRevision to mark it done.",
    );
  if (isClosedTicket(ticket))
    throw new ProjectError("invalid_message", "This Ticket is already closed.");
  const history = await tx.doc(TicketResultsDoc, ticket.id, null);
  let acceptance: TicketAcceptance | undefined;
  if (input.acceptance) {
    await verifyEvidence(tx, ticket, input.acceptance);
    const conclusion = input.acceptance.conclusion?.trim();
    acceptance = {
      revision: ticket.revision + 1,
      by,
      at: now,
      specVersion: ticket.specVersion,
      runs: [...input.acceptance.runs],
      ...(conclusion && { conclusion }),
    };
    history.acceptances.push(acceptance);
    ticket.acceptance = { ...acceptance, runs: [...acceptance.runs] };
  } else if (
    by !== "user" ||
    history.results.some((row) => row.run > (ticket.closedThrough ?? 0) && row.outcome === "review")
  ) {
    throw new ProjectError(
      "invalid_message",
      "Choose verified reports as acceptance evidence. Only the user can manually close work without a delivery.",
    );
  }
  ticket.status = "done";
  return [{ type: "ticket.status", data: { from, to: "done", ...(acceptance && { acceptance }) } }];
}
