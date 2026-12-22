import {
  MAX_SERIAL,
  type ResolveProjectFileQuery,
  type ResolveProjectFileResponse,
  type TicketId,
  type TicketSummary,
  WorkerId,
  type WorkspaceFile,
} from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { MessageFocus, QuoteAnchor } from "./quote.ts";

type SourceTarget =
  | { readonly kind: "board"; readonly selection: BoardSelection; readonly changed?: true }
  | { readonly kind: "router"; readonly focus: MessageFocus }
  | { readonly kind: "file"; readonly file: WorkspaceFile; readonly focus: FileFocus }
  | { readonly kind: "directory"; readonly workspace: number; readonly path: string }
  | { readonly kind: "unavailable" };

export type SourceAnchor = QuoteAnchor & {
  readonly routerEntryId?: number;
  readonly heading?: string;
};

type SourceContext = {
  readonly tickets: readonly Pick<TicketSummary, "id" | "specVersion">[];
  readonly resolveTicket?: (
    id: TicketId,
  ) => Promise<Pick<TicketSummary, "id" | "specVersion"> | undefined>;
  readonly resolveWorker: (id: WorkerId) => Promise<{ ticketId: TicketId }>;
  readonly resolveFile: (ref: ResolveProjectFileQuery) => Promise<ResolveProjectFileResponse>;
  readonly excerpt?: string;
  readonly deliveredAt?: number;
};

export async function resolveSource(
  anchor: SourceAnchor,
  context: SourceContext,
): Promise<SourceTarget> {
  const findTicket = async (id: TicketId) =>
    context.tickets.find((item) => item.id === id) ??
    (await context.resolveTicket?.(id).catch(() => undefined));
  const ticket = async (
    id: TicketId,
    selection: Omit<BoardSelection, "id">,
  ): Promise<SourceTarget> => {
    if ((await findTicket(id))?.id !== id) return { kind: "unavailable" };
    const workerId = selection.resultFocus?.workerId ?? selection.panel?.workerId;
    if (workerId) {
      const owner = await context.resolveWorker(workerId).catch(() => undefined);
      if (owner?.ticketId !== id) return { kind: "unavailable" };
    }
    return { kind: "board", selection: { id, ...selection } };
  };
  switch (anchor.kind) {
    case "ticket": {
      const current = await findTicket(anchor.ticketId);
      if (!current) return { kind: "unavailable" };
      const target: SourceTarget = {
        kind: "board",
        selection: { id: anchor.ticketId, todoId: anchor.todoId },
      };
      return current.specVersion !== anchor.specVersion ? { ...target, changed: true } : target;
    }
    case "delivery":
      return ticket(anchor.ticketId, {
        delivery: { revision: anchor.revision, item: anchor.item },
      });
    case "report":
      return ticket(anchor.ticketId, {
        resultFocus: { workerId: anchor.workerId, view: "report" },
      });
    case "message":
      if (anchor.ticketId && anchor.conversationId > MAX_SERIAL) return { kind: "unavailable" };
      return anchor.ticketId
        ? ticket(anchor.ticketId, {
            panel: { kind: "run", workerId: WorkerId.from(anchor.conversationId) },
            messageFocus: anchor,
          })
        : { kind: "router", focus: { ...anchor } };
    case "file": {
      const { workspace, routerEntryId, ...focus } = anchor;
      const found = await context
        .resolveFile({
          path: anchor.path,
          ...(workspace && { workspace }),
          ...(routerEntryId && { routerEntryId }),
        })
        .catch(() => undefined);
      if (!found) return { kind: "unavailable" };
      if ("directory" in found) return { kind: "directory", ...found.directory };
      const { file } = found;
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
