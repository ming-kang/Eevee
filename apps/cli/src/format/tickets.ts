import {
  availableTicketActions,
  type InboxItem,
  type ProjectState,
  type TicketTodoStatus,
  type TicketView,
} from "@eevee/protocol";
import { formatInboxItemSummary } from "./inbox.ts";
import { tabular } from "./settings.ts";

function todoCheckbox(status: TicketTodoStatus): string {
  switch (status) {
    case "completed":
      return "[x]";
    case "in_progress":
      return "[~]";
    case "pending":
      return "[ ]";
  }
}

function formatTodoProgress(view: TicketView): string {
  const todos = view.ticket.todos;
  if (todos.length === 0) return "";
  const completed = todos.filter((todo) => todo.status === "completed").length;
  return `${completed}/${todos.length} todos`;
}

function formatTicketStatusLabel(view: TicketView): string {
  return view.activity === undefined
    ? `${view.displayStatus}`
    : `${view.displayStatus}/${view.activity}`;
}

export function formatTicketList(tickets: readonly TicketView[]): string {
  if (tickets.length === 0) return "No tickets.";
  return tabular(
    tickets.map((view) => {
      const { ticket } = view;
      const meta: string[] = [];
      const todos = formatTodoProgress(view);
      if (todos.length > 0) meta.push(todos);
      if (view.activeTaskCount > 0) meta.push(`tasks=${view.activeTaskCount}`);
      if (view.pendingInboxCount > 0) meta.push(`inbox=${view.pendingInboxCount}`);
      if (view.runFailure !== undefined) meta.push(`failed=${view.runFailure.reason}`);
      return [
        ticket.id,
        formatTicketStatusLabel(view),
        `rev=${ticket.revision}`,
        ticket.title,
        ...(meta.length > 0 ? [meta.join(", ")] : []),
      ];
    }),
  );
}

export function formatTicketDetail(
  view: TicketView,
  pendingInbox: readonly InboxItem[] = [],
): string {
  const { ticket } = view;
  const actions = availableTicketActions(view);
  const lines: string[] = [
    `Ticket ${ticket.id}: ${ticket.title}`,
    `Status: ${ticket.status} (displayStatus=${view.displayStatus}${view.activity === undefined ? "" : `, activity=${view.activity}`})`,
    `Revision: ${ticket.revision}`,
    `Allowed actions: ${actions.length > 0 ? actions.join(", ") : "(none)"}`,
  ];

  if (ticket.sourceTicketId !== undefined) {
    lines.push(`Forked from: ${ticket.sourceTicketId}`);
  }
  if (ticket.note !== undefined && ticket.note.trim().length > 0) {
    lines.push(`Note: ${ticket.note}`);
  }
  if (ticket.execution !== undefined) {
    lines.push(`Workspace: ${ticket.execution.cwd}`);
    lines.push(`Epoch: ${ticket.execution.epoch}`);
    if (ticket.execution.profile !== undefined) {
      lines.push(`Profile: ${ticket.execution.profile}`);
    }
    if (ticket.execution.model !== undefined) {
      const m = ticket.execution.model;
      lines.push(
        `Model: ${m.provider}/${m.modelId}${m.thinkingLevel === undefined ? "" : ` (${m.thinkingLevel})`}`,
      );
    }
  }
  if (view.runFailure !== undefined) {
    const detail = view.runFailure.detail ? `: ${view.runFailure.detail}` : "";
    lines.push(`Run failure: ${view.runFailure.reason}${detail}`);
  }

  lines.push("", "Body:");
  lines.push(ticket.body.trim().length > 0 ? ticket.body : "(empty)");

  lines.push("", "TODOs:");
  if (ticket.todos.length === 0) {
    lines.push("(none)");
  } else {
    for (const todo of ticket.todos) {
      lines.push(`- ${todoCheckbox(todo.status)} ${todo.id} (${todo.status}) ${todo.content}`);
    }
  }

  if (view.tasks.length > 0) {
    lines.push("", `Tasks (${view.activeTaskCount} active / ${view.tasks.length} total):`);
    for (const task of view.tasks) {
      const exitInfo = task.exitCode === undefined ? "" : ` exit=${task.exitCode}`;
      const cancelInfo = task.cancelReason === undefined ? "" : ` reason=${task.cancelReason}`;
      lines.push(`- ${task.id} [${task.status}${exitInfo}${cancelInfo}] ${task.command}`);
    }
  }

  if (pendingInbox.length > 0) {
    lines.push("", `Pending inbox (${pendingInbox.length}):`);
    for (const item of pendingInbox) {
      lines.push(`- ${formatInboxItemSummary(item)}`);
    }
  } else if (view.pendingInboxCount > 0) {
    lines.push("", `Pending inbox: ${view.pendingInboxCount}`);
  }

  return lines.join("\n");
}

export function formatTicketActionSummary(action: string, view: TicketView): string {
  const { ticket } = view;
  const activitySuffix = view.activity === undefined ? "" : `, activity=${view.activity}`;
  return `${action} ticket ${ticket.id} ("${ticket.title}", status=${ticket.status}, displayStatus=${view.displayStatus}${activitySuffix}, rev=${ticket.revision})`;
}

export function formatProjectState(state: ProjectState): string {
  const lines: string[] = [`Project ${state.projectId} (state v${state.version})`];

  const modelSuffix =
    state.router.model === undefined
      ? ""
      : ` (${state.router.model.provider}/${state.router.model.modelId})`;
  const failureSuffix =
    state.router.runFailure === undefined
      ? ""
      : ` — failed: ${state.router.runFailure.reason}${state.router.runFailure.detail ? `: ${state.router.runFailure.detail}` : ""}`;
  lines.push(`Router: ${state.router.activity}${modelSuffix}${failureSuffix}`);

  lines.push("", `Tickets (${state.tickets.length}):`);
  if (state.tickets.length === 0) {
    lines.push("(none)");
  } else {
    for (const view of state.tickets) {
      const { ticket } = view;
      const details: string[] = [];
      const todos = formatTodoProgress(view);
      if (todos.length > 0) details.push(todos);
      if (view.activeTaskCount > 0) details.push(`${view.activeTaskCount} active task(s)`);
      if (view.pendingInboxCount > 0) details.push(`${view.pendingInboxCount} pending inbox`);
      if (view.runFailure !== undefined) details.push(`failed: ${view.runFailure.reason}`);
      const suffix = details.length > 0 ? ` — ${details.join(", ")}` : "";
      lines.push(
        `- ${ticket.id} [${formatTicketStatusLabel(view)}] (rev ${ticket.revision}) ${ticket.title}${suffix}`,
      );
    }
  }

  const pendingInbox = state.inbox.filter((item) => item.status === "pending");
  lines.push("", `Pending inbox (${pendingInbox.length}):`);
  if (pendingInbox.length === 0) {
    lines.push("(none)");
  } else {
    for (const item of pendingInbox) {
      lines.push(`- ${formatInboxItemSummary(item)}`);
    }
  }

  return lines.join("\n");
}
