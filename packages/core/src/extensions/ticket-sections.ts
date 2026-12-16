import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, obj, type Static, str } from "@earendil-works/pi-schema";
import {
  summarizeWorkerProgress,
  TicketTodoSchema,
  TicketWorkerProgressSchema,
} from "@eevee/protocol";
import { formatTicketBody, requireWorkerTicketInTx } from "../ticket-ops.ts";
import { toolResult } from "./tool-result.ts";

export const ticketSection = StringEnum(["title", "body", "todos", "progress"] as const, {
  description: "Read just one section. Omit to refresh your full brief after a change.",
});
export const sectionResults = [
  obj({ title: str() }),
  obj({ body: str() }),
  obj({ todos: arr(TicketTodoSchema) }),
  obj({ workerProgress: arr(TicketWorkerProgressSchema) }),
] as const;

export function readTicketSection(
  section: Static<typeof ticketSection>,
  api: ToolExecutionApi,
  context: Context,
) {
  return api.commit(async (tx) => {
    const { ticket, worker } = await requireWorkerTicketInTx(tx, api.conversationId);
    switch (section) {
      case "title":
        return toolResult(ticket.title, { title: ticket.title });
      case "body":
        return toolResult(ticket.body || "No body.", { body: ticket.body });
      case "todos": {
        const todos = ticket.todos.map((item) => ({ ...item }));
        return toolResult(
          formatTicketBody({ title: ticket.title, body: "", todos }) || "No to-dos.",
          { todos },
        );
      }
      case "progress": {
        const workers = worker.history === "own" ? [worker] : ticket.workers;
        const workerProgress = summarizeWorkerProgress(workers) ?? [];
        return toolResult(
          workerProgress
            .map(
              (item) =>
                `Worker ${item.conversationId} · ${item.title}\n${item.progress ?? "In progress"}`,
            )
            .join("\n\n") || "No active Workers.",
          { workerProgress },
        );
      }
    }
  }, context);
}
