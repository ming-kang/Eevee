import {
  MAX_SERIAL,
  type ResolveProjectFileQuery,
  type ResolveProjectFileResponse,
  type TicketId,
  type TicketSummary,
  WorkerId,
  type WorkspaceFile,
  type WorkspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import type { MessageFocus, QuoteAnchor } from "./quote.ts";
import { entryIdFromKey } from "./transcript-history.ts";

type SourceTarget =
  | { readonly kind: "board"; readonly selection: BoardSelection }
  | { readonly kind: "router"; readonly focus: MessageFocus }
  | { readonly kind: "file"; readonly file: WorkspaceFile; readonly focus: FileFocus }
  | { readonly kind: "directory"; readonly workspace: WorkspaceKey; readonly path: string }
  | { readonly kind: "unavailable" };

export type SourceAnchor = QuoteAnchor & {
  readonly routerEntryId?: number;
  readonly heading?: string;
};

type SourceContext = {
  readonly workspaces: readonly string[];
  readonly tickets: readonly Pick<TicketSummary, "id">[];
  readonly resolveTicket?: (id: TicketId) => Promise<Pick<TicketSummary, "id"> | undefined>;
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
    const { workerId } = selection;
    if (workerId) {
      const owner = await context.resolveWorker(workerId).catch(() => undefined);
      if (owner?.ticketId !== id) return { kind: "unavailable" };
    }
    return { kind: "board", selection: { id, ...selection } };
  };
  switch (anchor.kind) {
    case "ticket":
      return ticket(anchor.ticketId, {});
    case "message": {
      if (anchor.ticketId && anchor.conversationId > MAX_SERIAL) return { kind: "unavailable" };
      if (!anchor.ticketId) return { kind: "router", focus: { ...anchor } };
      const entryId = entryIdFromKey(anchor.key);
      if (entryId === undefined) return { kind: "unavailable" };
      return ticket(anchor.ticketId, {
        tab: "workers",
        workerId: WorkerId.from(anchor.conversationId),
        entryId,
      });
    }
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
      const known = (item: { readonly workspace: WorkspaceKey }) =>
        workspaceRoot(context.workspaces, item.workspace) !== undefined;
      if ("directory" in found)
        return known(found.directory)
          ? { kind: "directory", ...found.directory }
          : { kind: "unavailable" };
      const { file } = found;
      if (!known(file)) return { kind: "unavailable" };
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
