import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import {
  type CompleteTicketRequest,
  formatReportId,
  isClosedTicket,
  type TicketAcceptance,
  type TicketAcceptanceInput,
  type TicketArtifact,
} from "@eevee/protocol";
import type { StoredTicket } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import type { TicketEventDraft } from "./events.ts";
import { TicketResultsDoc, ticketResultInTx } from "./ticket-results.ts";
import { setTicketStatus } from "./ticket-store.ts";
import { hasActiveRun } from "./ticket-workers.ts";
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
  const ids = new Set<string>();
  const reports = new Set(input.runs.map(formatReportId));
  return input.artifacts.map(({ path: given, ...item }) => {
    if (item.reportId && !reports.has(item.reportId))
      throw new ProjectError("invalid_message", "Link findings only to cited evidence.");
    if (item.line && !given)
      throw new ProjectError("invalid_message", "A line number needs a workspace file.");
    if (item.href && !URL.canParse(item.href))
      throw new ProjectError("invalid_message", "Provide a valid HTTP(S) link.");
    const file = given === undefined ? undefined : files.get(given);
    if (given !== undefined && !file)
      throw new ProjectError("invalid_message", `Delivered file ${given} was not checked.`);
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          item.title,
          item.detail,
          file?.path,
          item.line,
          item.href,
          item.reportId,
          file?.workspace,
        ]),
      )
      .digest("hex")
      .slice(0, 16);
    if (ids.has(id)) throw new ProjectError("invalid_message", "Duplicate delivery item.");
    ids.add(id);
    return { ...item, ...(file && { path: file.path, workspace: file.workspace }), id };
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
    saved.artifacts?.map((item) => item.id).join() ===
      artifactsOf(acceptance, files)
        ?.map((item) => item.id)
        .join() &&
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
  input: PinnedCompletion,
  now: number,
): Promise<TicketEventDraft[]> {
  const from = ticket.status;
  if (ticket.activeTasks || from === "stopping" || ticket.workers.some(hasActiveRun))
    throw new ProjectError(
      "ticket_busy",
      "Wait for Workers and background tasks to finish or explicitly stop them before accepting this Ticket.",
    );
  if (isClosedTicket(ticket))
    throw new ProjectError("invalid_message", "This Ticket is already closed.");
  const history = await tx.doc(TicketResultsDoc, ticket.id, null);
  await verifyEvidence(tx, ticket, input.acceptance);
  const conclusion = input.acceptance.conclusion?.trim();
  const artifacts = artifactsOf(input.acceptance, input.files);
  const acceptance: TicketAcceptance = {
    revision: ticket.revision + 1,
    by: "router",
    at: now,
    specVersion: ticket.specVersion,
    runs: [...input.acceptance.runs],
    ...(conclusion && { conclusion }),
    ...(artifacts && { artifacts }),
  };
  history.acceptances.push(acceptance);
  ticket.acceptance = {
    ...acceptance,
    runs: [...acceptance.runs],
    ...(artifacts && { artifacts: artifacts.map((item) => ({ ...item })) }),
  };
  await setTicketStatus(tx, ticket, "done");
  return [{ type: "ticket.status", data: { from, to: "done", acceptance } }];
}
