import type { Tx } from "@earendil-works/pi-durable";
import {
  type CompleteTicketRequest,
  deepEqualJson,
  isClosedTicket,
  isReport,
  type TicketAcceptance,
  type TicketAcceptanceInput,
  type TicketArtifact,
  type WorkerId,
} from "@eevee/protocol";
import { cloneTicketAcceptance, type StoredTicket } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { Revision } from "./revision.ts";
import { closeTicketWorkInTx } from "./ticket-closure.ts";
import { TicketResultsDoc, ticketResultInTx } from "./ticket-results.ts";
import { setTicketStatus, type TicketRevisionEvent } from "./ticket-store.ts";
import { awaitingFeedback, hasActiveRun } from "./ticket-workers.ts";
import { pinWorkspaceFile, type WorkspacePath } from "./workspace-paths.ts";

type DeliveredFiles = ReadonlyMap<string, WorkspacePath>;
type PinnedCompletion = CompleteTicketRequest & { files: DeliveredFiles };

export async function pinDeliveredFiles(
  input: CompleteTicketRequest,
  workspaces: readonly string[],
): Promise<PinnedCompletion> {
  const pinned = new Map<string, WorkspacePath>();
  for (const { path } of input.acceptance.artifacts ?? [])
    if (path !== undefined && !pinned.has(path))
      pinned.set(path, await pinWorkspaceFile(workspaces, path));
  return { ...input, files: pinned };
}

function artifactsOf(
  input: TicketAcceptanceInput,
  files: DeliveredFiles,
): TicketArtifact[] | undefined {
  if (!input.artifacts?.length) return;
  const seen: TicketArtifact[] = [];
  const reports = new Set<WorkerId>(input.reportWorkers);
  return input.artifacts.map(({ path: given, ...item }) => {
    if (item.workerId && !reports.has(item.workerId))
      throw new ProjectError("invalid_request", "Link findings only to cited evidence.");
    if (item.line && !given)
      throw new ProjectError("invalid_request", "A line number needs a workspace file.");
    if (item.href && !URL.canParse(item.href))
      throw new ProjectError("invalid_request", "Provide a valid HTTP(S) link.");
    const file = given === undefined ? undefined : files.get(given);
    if (given !== undefined && !file)
      throw new ProjectError("invalid_request", `Delivered file ${given} was not checked.`);
    const artifact: TicketArtifact = {
      title: item.title,
      ...(item.detail !== undefined && { detail: item.detail }),
      ...(file && { path: file.path, workspace: file.workspace }),
      ...(item.line !== undefined && { line: item.line }),
      ...(item.href !== undefined && { href: item.href }),
      ...(item.workerId !== undefined && { workerId: item.workerId }),
    };
    if (seen.some((other) => deepEqualJson(other, artifact)))
      throw new ProjectError("invalid_request", "Duplicate delivery item.");
    seen.push(artifact);
    return artifact;
  });
}

export function isCompletionReplay(
  ticket: StoredTicket,
  { status, expectedRevision, acceptance, files }: PinnedCompletion,
): boolean {
  if (
    ticket.status !== status ||
    expectedRevision !== ticket.revision - 1 ||
    ticket.lastCloseRevision !== ticket.revision
  )
    return false;
  const saved = ticket.acceptance;
  if (!saved) return false;
  return (
    deepEqualJson(saved.artifacts ?? [], artifactsOf(acceptance, files) ?? []) &&
    saved.conclusion === (acceptance.conclusion?.trim() || undefined) &&
    saved.reportWorkers.length === acceptance.reportWorkers.length &&
    saved.reportWorkers.every((workerId, i) => workerId === acceptance.reportWorkers[i])
  );
}

async function verifyEvidence(
  tx: Tx,
  ticket: StoredTicket,
  input: TicketAcceptanceInput,
): Promise<void> {
  const { reportWorkers, rechecked } = input;
  if (new Set(reportWorkers).size !== reportWorkers.length)
    throw new ProjectError("invalid_request", "A report can be cited only once.");
  const cited = reportWorkers.map((workerId) => {
    const worker = ticket.workers.find((item) => item.id === workerId);
    if (!worker)
      throw new ProjectError(
        "invalid_request",
        `${workerId} is not a Worker on ${ticket.id}. Cite a Worker of this Ticket.`,
      );
    return { workerId, dispatchNo: worker.dispatchNo };
  });
  if (!cited.length && !input.conclusion?.trim())
    throw new ProjectError(
      "invalid_request",
      "Describe what you completed and verified, or cite a saved report.",
    );
  if (
    cited.length &&
    !cited.some((item) => item.dispatchNo > (ticket.closedThrough ?? 0)) &&
    !input.conclusion?.trim()
  )
    throw new ProjectError("invalid_request", "Include a new delivery since reopening the Ticket.");
  for (const { workerId } of cited) {
    const result = await ticketResultInTx(tx, ticket.id, workerId);
    if (result?.workerId !== workerId || !isReport(result))
      throw new ProjectError(
        "invalid_request",
        `${workerId} is not a delivery on ${ticket.id}. Cite a saved report.`,
      );
    if (!result.entryRef || !result.text || result.specVersion === undefined)
      throw new ProjectError(
        "invalid_request",
        `The original report for ${workerId} is unavailable.`,
      );
    if (result.specVersion !== ticket.specVersion && !rechecked)
      throw new ProjectError(
        "invalid_request",
        `${workerId} used spec v${result.specVersion}. Recheck against v${ticket.specVersion} before setting rechecked=true.`,
      );
  }
}

export async function completeTicketInTx(
  tx: Tx,
  ticket: StoredTicket,
  input: PinnedCompletion,
  next: Revision,
): Promise<TicketRevisionEvent[]> {
  const from = ticket.status;
  if (ticket.activeTasks || from === "stopping" || ticket.workers.some(hasActiveRun))
    throw new ProjectError(
      "ticket_busy",
      "Wait for Workers and background tasks to finish or explicitly stop them before accepting this Ticket.",
    );
  if (isClosedTicket(ticket))
    throw new ProjectError("invalid_request", "This Ticket is already closed.");
  const pending = ticket.workers.filter(awaitingFeedback);
  if (pending.length)
    throw new ProjectError(
      "ticket_busy",
      `Workers awaiting feedback: ${pending.map((worker) => worker.id).join(", ")}. Save their replies, follow up, or stop the assignments first.`,
    );
  const history = await tx.doc(TicketResultsDoc, ticket.id, null);
  await verifyEvidence(tx, ticket, input.acceptance);
  const conclusion = input.acceptance.conclusion?.trim();
  const artifacts = artifactsOf(input.acceptance, input.files);
  const acceptance: TicketAcceptance = {
    revision: next.revision,
    by: "router",
    at: next.updatedAt,
    specVersion: ticket.specVersion,
    reportWorkers: [...input.acceptance.reportWorkers],
    ...(conclusion && { conclusion }),
    ...(artifacts && { artifacts }),
  };
  history.acceptances.push(acceptance);
  ticket.acceptance = cloneTicketAcceptance(acceptance);
  await setTicketStatus(tx, ticket, "done");
  await closeTicketWorkInTx(tx, ticket, next);
  return [{ type: "ticket.status", data: { from, to: "done", acceptance } }];
}
