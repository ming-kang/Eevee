import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type ConversationId,
  type DocumentReader,
  LiveDoc,
  type LiveState,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  isTaskActiveStatus,
  listConversationTasks,
  type ModelChoice,
  type TaskManager,
} from "@eevee/agent";
import {
  deriveTicketDisplayStatus,
  type ProjectActivitySummary,
  type ProjectId,
  type ProjectState,
  type RouterActivity,
  type RouterSummary,
  type RunFailureSummary,
  type TicketActivity,
  type TicketId,
  type TicketView,
} from "@eevee/protocol";
import {
  readInboxItems,
  readProjectIndex,
  readTicket,
  readTickets,
  type TicketDocState,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";

export const DELIBERATE_FAILURE_REASONS = new Set(["aborted", "reset"]);

function extractRunFailure(live: Readonly<LiveState> | undefined): RunFailureSummary | undefined {
  const failure = live?.runFailure;
  if (live?.run !== undefined || failure === undefined) return undefined;
  if (DELIBERATE_FAILURE_REASONS.has(failure.reason)) return undefined;
  return {
    reason: failure.reason,
    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
  };
}

export function deriveRouterActivity(live: Readonly<LiveState> | undefined): RouterActivity {
  if (live?.run !== undefined) return "running";
  if (live?.runFailure !== undefined && !DELIBERATE_FAILURE_REASONS.has(live.runFailure.reason)) {
    return "failed";
  }
  return "idle";
}

export function deriveTicketActivity(input: {
  readonly ticket: Pick<TicketDocState, "id" | "status" | "execution">;
  readonly pendingStarts: ReadonlySet<TicketId> | readonly TicketId[];
  readonly live?: Readonly<LiveState>;
  readonly activeTaskCount: number;
}): TicketActivity | undefined {
  if (input.ticket.status !== "open") return undefined;
  const isPending = Array.isArray(input.pendingStarts)
    ? input.pendingStarts.includes(input.ticket.id)
    : (input.pendingStarts as ReadonlySet<TicketId>).has(input.ticket.id);
  if (isPending) return "queued";
  if (input.live?.run !== undefined || input.activeTaskCount > 0) return "running";
  if (
    input.live?.runFailure !== undefined &&
    !DELIBERATE_FAILURE_REASONS.has(input.live.runFailure.reason)
  ) {
    return "failed";
  }
  return "idle";
}

async function assembleTicketView(
  reader: DocumentReader,
  ticket: TicketDocState,
  pendingStarts: ReadonlySet<TicketId>,
  pendingInboxCount: number,
  context: Context,
  taskManager?: TaskManager,
): Promise<TicketView> {
  const conversationId = ticket.execution?.conversationId as ConversationId | undefined;
  const [live, rawTasks] =
    conversationId === undefined
      ? [undefined, []]
      : await Promise.all([
          reader.snapshot(LiveDoc, conversationId, context),
          listConversationTasks(reader, conversationId, context),
        ]);
  const tasks =
    conversationId === undefined || taskManager === undefined
      ? rawTasks
      : rawTasks.map((task) => taskManager.overlayLastOutputAt(conversationId, task));
  const activeTaskCount = tasks.filter((task) => isTaskActiveStatus(task.status)).length;
  const activity = deriveTicketActivity({ ticket, pendingStarts, live, activeTaskCount });
  const displayStatus = deriveTicketDisplayStatus(ticket.status, pendingInboxCount);
  const runFailure = activity === "failed" ? extractRunFailure(live) : undefined;
  return {
    ticket,
    displayStatus,
    ...(activity === undefined ? {} : { activity }),
    activeTaskCount,
    tasks: [...tasks],
    pendingInboxCount,
    ...(runFailure === undefined ? {} : { runFailure }),
  };
}

export async function readTicketView(
  reader: DocumentReader,
  ticketId: TicketId,
  context: Context,
  taskManager?: TaskManager,
): Promise<TicketView> {
  const [index, ticket] = await Promise.all([
    readProjectIndex(reader, context),
    readTicket(reader, ticketId, context),
  ]);
  if (ticket === undefined) {
    throw new ProjectError("ticket_not_found", `Unknown ticket ${ticketId}`);
  }
  const inboxItems = await readInboxItems(reader, context, index);
  const pendingStarts = new Set(index?.pendingStarts ?? []);
  const pendingInboxCount = inboxItems.filter(
    (item) => item.status === "pending" && item.ticketId === ticket.id,
  ).length;
  return assembleTicketView(reader, ticket, pendingStarts, pendingInboxCount, context, taskManager);
}

export async function readRouterSummary(
  reader: DocumentReader,
  context: Context,
): Promise<RouterSummary> {
  const [live, agentState] = await Promise.all([
    reader.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context),
    reader.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context),
  ]);
  const activity = deriveRouterActivity(live);
  const runFailure = activity === "failed" ? extractRunFailure(live) : undefined;
  const model: ModelChoice | undefined =
    agentState?.model === undefined
      ? undefined
      : {
          provider: agentState.model.provider,
          modelId: agentState.model.modelId,
          ...(agentState.thinkingLevel === undefined
            ? {}
            : { thinkingLevel: agentState.thinkingLevel }),
        };
  return {
    activity,
    ...(model === undefined ? {} : { model }),
    ...(runFailure === undefined ? {} : { runFailure }),
  };
}

export async function readProjectState(
  reader: DocumentReader,
  projectId: ProjectId,
  version: number,
  context: Context,
  taskManager?: TaskManager,
): Promise<ProjectState> {
  const [index, router] = await Promise.all([
    readProjectIndex(reader, context),
    readRouterSummary(reader, context),
  ]);
  const [rawTickets, inbox] = await Promise.all([
    readTickets(reader, context, index),
    readInboxItems(reader, context, index),
  ]);
  const pendingStarts = new Set(index?.pendingStarts ?? []);
  const pendingByTicket = new Map<TicketId, number>();
  for (const item of inbox) {
    if (item.status === "pending" && item.ticketId !== undefined) {
      pendingByTicket.set(item.ticketId, (pendingByTicket.get(item.ticketId) ?? 0) + 1);
    }
  }
  const tickets = await Promise.all(
    rawTickets.map((ticket) =>
      assembleTicketView(
        reader,
        ticket,
        pendingStarts,
        pendingByTicket.get(ticket.id) ?? 0,
        context,
        taskManager,
      ),
    ),
  );
  return {
    projectId,
    version,
    router,
    tickets,
    inbox,
  };
}

export function deriveProjectActivitySummary(state: ProjectState): ProjectActivitySummary {
  let activeTicketCount = 0;
  let runningTicketCount = 0;
  let failedCount = state.router.activity === "failed" ? 1 : 0;
  for (const view of state.tickets) {
    if (view.ticket.status !== "open") continue;
    activeTicketCount += 1;
    if (view.activity === "running") runningTicketCount += 1;
    if (view.activity === "failed") failedCount += 1;
  }
  let pendingInboxCount = 0;
  for (const item of state.inbox) {
    if (item.status === "pending") pendingInboxCount += 1;
  }
  return {
    projectId: state.projectId,
    routerActivity: state.router.activity,
    activeTicketCount,
    runningTicketCount,
    pendingInboxCount,
    failedCount,
  };
}
