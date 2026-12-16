import {
  MAX_ACCEPTANCE_RUNS,
  type Ticket,
  type TicketResultSummary,
  type TicketResultsQuery,
  type TicketResultsResponse,
  type TicketSummary,
  type UpdateTicketRequest,
} from "@eevee/protocol";

export const COMPLETION_PAGE_SIZE = 50;

export type CompletionTicket = Pick<Ticket, "specVersion" | "workers" | "closedThrough">;

export type CompletionBasis = Pick<TicketSummary, "revision" | "specVersion"> & {
  projectId: string;
  ticketId: string;
};

export function completionBasis(
  projectId: string,
  { id, revision, specVersion }: Pick<TicketSummary, "id" | "revision" | "specVersion">,
): CompletionBasis {
  return { projectId, ticketId: id, revision, specVersion };
}

export function needsCompletionConfirmation(ticket: Pick<TicketSummary, "status" | "run">) {
  return ticket.status !== "draft" || ticket.run !== undefined;
}

export function completionConflict(
  ticket: Pick<Ticket, "revision" | "specVersion">,
  basis: Pick<CompletionBasis, "revision" | "specVersion">,
) {
  return ticket.revision !== basis.revision || ticket.specVersion !== basis.specVersion;
}

export function unresolvedAssignments(ticket: CompletionTicket) {
  return ticket.workers.filter(
    (worker) =>
      worker.n > (ticket.closedThrough ?? 0) &&
      (worker.status === "blocked" || worker.status === "failed"),
  );
}

export function completionEvidence(
  results: readonly TicketResultSummary[],
  ticket: CompletionTicket,
) {
  const workers = new Map(ticket.workers.map((worker) => [worker.conversationId, worker]));
  return results
    .filter(
      (result) =>
        result.outcome === "review" &&
        result.accepted === true &&
        result.run > (ticket.closedThrough ?? 0),
    )
    .map((result) => {
      const worker = workers.get(result.conversationId);
      const staleRequirements = result.specVersion !== ticket.specVersion;
      return {
        ...result,
        workerTitle: result.workerTitle ?? worker?.title,
        staleRequirements,
        recommended: !staleRequirements,
      };
    });
}

export type CompletionEvidence = ReturnType<typeof completionEvidence>[number];

export function hasDelivery(results: readonly TicketResultSummary[], ticket: CompletionTicket) {
  return results.some(
    (result) => result.outcome === "review" && result.run > (ticket.closedThrough ?? 0),
  );
}

export function defaultCompletionRuns(evidence: readonly CompletionEvidence[]) {
  return evidence.filter((item) => item.recommended).map((item) => item.run);
}

export function completionRequiresRecheck(
  evidence: readonly CompletionEvidence[],
  selected: readonly number[],
) {
  const chosen = new Set(selected);
  return evidence.some((item) => chosen.has(item.run) && item.staleRequirements);
}

export function completionPayload(
  evidence: readonly CompletionEvidence[],
  selected: readonly number[],
  rechecked: boolean,
  expectedRevision: number,
  hasDelivery = false,
): UpdateTicketRequest | undefined {
  const done = { status: "done", expectedRevision } as const;
  if (!evidence.length) return hasDelivery ? undefined : done;
  const chosen = new Set(selected);
  const runs = evidence
    .filter((item) => chosen.has(item.run))
    .map((item) => item.run)
    .sort((a, b) => a - b);
  if (!runs.length || runs.length > MAX_ACCEPTANCE_RUNS) return;
  const needsRecheck = completionRequiresRecheck(evidence, runs);
  if (needsRecheck && !rechecked) return;
  return { ...done, acceptance: { runs, ...(needsRecheck && { rechecked: true }) } };
}

export async function loadCompletionResults(
  fetchPage: (query: TicketResultsQuery) => Promise<TicketResultsResponse>,
  closedThrough: number,
) {
  const results: TicketResultSummary[] = [];
  let before: number | undefined;
  for (;;) {
    const page = await fetchPage({
      ...(before !== undefined && { before }),
      limit: COMPLETION_PAGE_SIZE,
    });
    results.push(...page.results);
    const oldest = page.results.at(-1)?.run;
    if (
      !page.more ||
      oldest === undefined ||
      oldest <= closedThrough ||
      (before !== undefined && oldest >= before)
    )
      return results;
    before = oldest;
  }
}
