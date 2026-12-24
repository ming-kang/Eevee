import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { DocumentReader, ToolExecutionResult } from "@earendil-works/pi-durable";
import { isClosedTicket, ticketTitle } from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { listTickets } from "../ticket-ops.ts";

export function toolResult<T extends Record<string, JsonValue>>(text: string, data: T) {
  return { output: [{ type: "text" as const, text }], structuredOutput: data };
}

export const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();

export async function projectToolError(
  error: unknown,
  reader: DocumentReader,
  context: Context,
): Promise<ToolExecutionResult<never>> {
  if (!(error instanceof ProjectError)) throw error;
  const recent = <T extends { updatedAt: number }>(items: T[], label: (item: T) => string) =>
    items
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 5)
      .map(label)
      .join(", ") || "none";
  let hint: string | undefined;
  if (error.code === "ticket_not_found") {
    hint = `Recent tickets: ${recent(await listTickets(reader, context), (t) => `${t.id} (${isClosedTicket(t) ? "closed" : "open"}: ${singleLine(ticketTitle(t.content))})`)}`;
  }
  return toolErrorResult(hint === undefined ? error.message : `${error.message} ${hint}`);
}

export function toolErrorResult(message: string): ToolExecutionResult<never> {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}
