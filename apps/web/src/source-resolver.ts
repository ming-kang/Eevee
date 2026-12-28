import {
  MAX_SERIAL,
  type ResolveProjectFileQuery,
  type ResolveProjectFileResponse,
  type RouterFileSource,
  type TicketId,
  type TicketSummary,
  WorkerId,
  type Workspace,
  type WorkspaceFile,
  type WorkspaceKey,
  workspaceRoot,
} from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { FileFocus } from "./document-quote.ts";
import { type EeveeFileRef, fileQuery } from "./eevee-links.ts";
import type { MessageFocus, QuoteAnchor } from "./quote.ts";
import { ticketQuoteFocus } from "./ticket-quote.ts";
import { entryIdFromKey } from "./transcript-history.ts";

type SourceTarget =
  | { readonly kind: "board"; readonly selection: BoardSelection }
  | { readonly kind: "router"; readonly focus: MessageFocus }
  | { readonly kind: "file"; readonly file: WorkspaceFile; readonly focus: FileFocus }
  | { readonly kind: "directory"; readonly workspace: WorkspaceKey; readonly path: string }
  | { readonly kind: "unavailable" };

export type SourceAnchor = (QuoteAnchor | EeveeFileRef) & {
  readonly routerSource?: RouterFileSource;
  readonly heading?: string;
};

type SourceContext = {
  readonly workspaces: readonly Workspace[];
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
    case "ticket": {
      const focus = ticketQuoteFocus(anchor, context.excerpt);
      return ticket(anchor.ticketId, focus ? { quote: focus } : {});
    }
    case "message": {
      if (anchor.ticketId && anchor.conversationId > MAX_SERIAL) return { kind: "unavailable" };
      if (!anchor.ticketId) return { kind: "router", focus: { ...anchor } };
      const entryId = entryIdFromKey(anchor.key);
      if (entryId === undefined) return { kind: "unavailable" };
      return ticket(anchor.ticketId, {
        workerId: WorkerId.from(anchor.conversationId),
        entryId,
      });
    }
    case "file": {
      const { workspace, routerSource, ...focus } = anchor;
      const found = await context
        .resolveFile(fileQuery(anchor, context.workspaces))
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
