import type { ResolveProjectFileQuery, TicketSummary, WorkspaceFile } from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { MessageFocus, QuoteAnchor } from "./quote.ts";
import type { TodayRequest } from "./today-view.tsx";

export type SourceTarget =
  | { readonly kind: "board"; readonly selection: BoardSelection; readonly changed?: true }
  | { readonly kind: "router"; readonly focus: MessageFocus }
  | { readonly kind: "today"; readonly request: TodayRequest }
  | { readonly kind: "file"; readonly file: WorkspaceFile; readonly focus: FileFocus }
  | { readonly kind: "unavailable" };

export type SourceAnchor = QuoteAnchor & { readonly routerEntryId?: number };

export type SourceContext = {
  readonly tickets: readonly Pick<TicketSummary, "id" | "specVersion">[];
  readonly resolveTicket?: (
    id: string,
  ) => Promise<Pick<TicketSummary, "id" | "specVersion"> | undefined>;
  readonly resolveFile: (ref: ResolveProjectFileQuery) => Promise<WorkspaceFile>;
  readonly excerpt?: string;
  readonly deliveredAt?: number;
};

export async function resolveSource(
  anchor: SourceAnchor,
  context: SourceContext,
): Promise<SourceTarget> {
  const findTicket = async (id: string) =>
    context.tickets.find((item) => item.id === id) ??
    (await context.resolveTicket?.(id).catch(() => undefined));
  const ticket = async (
    id: string,
    selection: Omit<BoardSelection, "kind" | "id">,
  ): Promise<SourceTarget> =>
    (await findTicket(id))
      ? { kind: "board", selection: { kind: "ticket", id, ...selection } }
      : { kind: "unavailable" };
  switch (anchor.kind) {
    case "note":
      return { kind: "unavailable" };
    case "today":
      return {
        kind: "today",
        request: { date: anchor.date, nodeId: anchor.nodeId, excerpt: context.excerpt },
      };
    case "ticket": {
      const current = await findTicket(anchor.ticketId);
      if (!current) return { kind: "unavailable" };
      const target: SourceTarget = {
        kind: "board",
        selection: {
          kind: "ticket",
          id: anchor.ticketId,
          section: "requirements",
          todoId: anchor.todoId,
        },
      };
      return current.specVersion !== anchor.specVersion ? { ...target, changed: true } : target;
    }
    case "delivery":
      return ticket(anchor.ticketId, {
        delivery: { revision: anchor.revision, artifactId: anchor.artifactId },
      });
    case "report":
      return ticket(anchor.ticketId, { resultFocus: { run: anchor.run } });
    case "message":
      return anchor.ticketId
        ? ticket(anchor.ticketId, {
            panel: { kind: "run", conversationId: anchor.conversationId },
            messageFocus: anchor,
          })
        : { kind: "router", focus: { ...anchor } };
    case "file": {
      const { workspace, routerEntryId, ...focus } = anchor;
      const file = await context
        .resolveFile({
          path: anchor.path,
          ...(workspace && { workspace }),
          ...(routerEntryId && { routerEntryId }),
        })
        .catch(() => undefined);
      if (!file) return { kind: "unavailable" };
      return {
        kind: "file",
        file,
        focus: {
          ...focus,
          path: file.path,
          workspace: file.workspace,
          excerpt: context.excerpt,
          deliveredAt: context.deliveredAt,
        },
      };
    }
  }
}
