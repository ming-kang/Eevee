import type { ProjectState } from "@eevee/protocol";
import type { InboxItemDocState, TicketDocState, TicketTodoStatus } from "./docs.ts";

export function formatTodoCheckbox(status: TicketTodoStatus): string {
  switch (status) {
    case "completed":
      return "[x]";
    case "in_progress":
      return "[~]";
    case "pending":
      return "[ ]";
  }
}

export function formatTicketMarkdown(ticket: TicketDocState): string {
  const headerLines = [
    `# Ticket ${ticket.id}: ${ticket.title}`,
    `Status: ${ticket.status} (revision ${ticket.revision})`,
  ];
  if (ticket.sourceTicketId !== undefined) {
    headerLines.push(`Forked from: ${ticket.sourceTicketId}`);
  }
  if (ticket.note !== undefined && ticket.note.trim() !== "") {
    headerLines.push(`Note: ${ticket.note}`);
  }
  const sections: string[] = [headerLines.join("\n")];
  const body = ticket.body.trim();
  if (body !== "") {
    sections.push(body);
  }
  if (ticket.todos.length > 0) {
    const completed = ticket.todos.filter((t) => t.status === "completed").length;
    const todoLines = ticket.todos.map(
      (todo) =>
        `- ${formatTodoCheckbox(todo.status)} \`${todo.id}\` ${todo.content} (${todo.status})`,
    );
    sections.push(`## TODOs (${completed}/${ticket.todos.length})\n${todoLines.join("\n")}`);
  } else {
    sections.push("## TODOs\n(none)");
  }
  return sections.join("\n\n");
}

export function formatWorkerBriefing(input: {
  readonly ticket: Pick<TicketDocState, "id" | "title" | "body" | "todos">;
  readonly prompt?: string;
}): string {
  const sections: string[] = [`# Ticket ${input.ticket.id}: ${input.ticket.title}`];
  const body = input.ticket.body.trim();
  if (body !== "") {
    sections.push(body);
  }
  if (input.ticket.todos.length > 0) {
    const todoLines = input.ticket.todos.map(
      (todo) => `- ${formatTodoCheckbox(todo.status)} \`${todo.id}\` ${todo.content}`,
    );
    sections.push(`## Initial TODOs\n${todoLines.join("\n")}`);
  }
  const prompt = input.prompt?.trim();
  if (prompt !== undefined && prompt !== "") {
    sections.push(
      body === "" && input.ticket.todos.length === 0 ? prompt : `## Dispatch Notes\n${prompt}`,
    );
  }
  return sections.join("\n\n");
}

function summarizeInboxItem(item: InboxItemDocState): string {
  const ticketSuffix = item.ticketId === undefined ? "" : ` (${item.ticketId})`;
  if (item.payload.kind === "question") {
    const summary = item.payload.items.map((q) => q.question).join("; ");
    return `- ${item.id} [question]${ticketSuffix}: ${summary}`;
  }
  if (item.payload.kind === "review") {
    return `- ${item.id} [review]${ticketSuffix}: ${item.payload.summary}`;
  }
  return `- ${item.id} [failure]${ticketSuffix}: ${item.payload.message}`;
}

export function formatProjectOverview(state: ProjectState): string {
  const lines: string[] = [];
  const openTickets = state.tickets.filter((view) => view.ticket.status === "open");
  const draftTickets = state.tickets.filter((view) => view.ticket.status === "draft");
  const closedCount = state.tickets.length - openTickets.length - draftTickets.length;

  if (openTickets.length === 0) {
    lines.push(
      closedCount === 0 ? "Open tickets: none." : `Open tickets: none (${closedCount} closed).`,
    );
  } else {
    lines.push("Open tickets:");
    for (const view of openTickets) {
      const { ticket } = view;
      const completed = ticket.todos.filter((t) => t.status === "completed").length;
      const todosSuffix =
        ticket.todos.length > 0 ? ` (${completed}/${ticket.todos.length} todos)` : "";
      const activitySuffix = view.activity === undefined ? "" : `/${view.activity}`;
      const details: string[] = [];
      if (view.activeTaskCount > 0) {
        details.push(`${view.activeTaskCount} running background task(s)`);
      }
      if (view.pendingInboxCount > 0) {
        details.push(`${view.pendingInboxCount} pending inbox item(s)`);
      }
      if (view.runFailure !== undefined) {
        details.push(`failed: ${view.runFailure.reason}`);
      }
      const detailText = details.length === 0 ? "" : ` — ${details.join(", ")}`;
      lines.push(
        `- ${ticket.id} "${ticket.title}" [${view.displayStatus}${activitySuffix}]${todosSuffix}${detailText}`,
      );
    }
    if (closedCount > 0) lines.push(`(${closedCount} closed ticket(s))`);
  }

  if (draftTickets.length > 0) {
    lines.push("", "Draft tickets:");
    for (const view of draftTickets) {
      const { ticket } = view;
      const completed = ticket.todos.filter((t) => t.status === "completed").length;
      const todosSuffix =
        ticket.todos.length > 0 ? ` (${completed}/${ticket.todos.length} todos)` : "";
      lines.push(`- ${ticket.id} "${ticket.title}"${todosSuffix}`);
    }
  }

  const pendingInbox = state.inbox.filter((item) => item.status === "pending");
  if (pendingInbox.length > 0) {
    lines.push("", "Pending inbox items:");
    for (const item of pendingInbox) {
      lines.push(summarizeInboxItem(item));
    }
  }

  return lines.join("\n");
}
