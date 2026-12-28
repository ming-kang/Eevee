import {
  isClosedTicket,
  type TicketSummary as Ticket,
  TicketId,
  WorkerId,
  type Workspace,
  type WorkspaceFile,
} from "@eevee/protocol";

export type Reference = { start: number; end: number; query: string };

export function referenceAt(text: string, end: number): Reference | undefined {
  const match = /(?:^|[\s\p{Script=Han}，。；：、])[@＠]([^\s@＠]*)$/u.exec(text.slice(0, end));
  const query = match?.[1];
  return query === undefined ? undefined : { start: end - query.length - 1, end, query };
}

export function startMention(text: string, cursor: number) {
  if (referenceAt(text, cursor)) return { text, cursor };
  const before = text.slice(0, cursor);
  const trigger = referenceAt(`${before}@`, cursor + 1) ? "@" : " @";
  const reuseSpace = trigger === " @" && text[cursor] === " ";
  return {
    text: before + trigger + text.slice(reuseSpace ? cursor + 1 : cursor),
    cursor: cursor + trigger.length,
  };
}

type TicketMatch = Pick<Ticket, "id" | "title" | "closedAt">;

export type Suggestion =
  | { kind: "ticket"; key: Ticket["id"]; label: string }
  | { kind: "file"; key: string; file: WorkspaceFile };

const rootName = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .at(-1);

export function fileMention(
  { label, path }: Pick<WorkspaceFile, "label" | "path">,
  workspaces: readonly Workspace[] = [],
): string | undefined {
  const root = label === path ? undefined : label.slice(0, -path.length - 1);
  const sameRoot = workspaces.filter((workspace) => rootName(workspace.path) === root);
  if (label.includes('"') || sameRoot.length > 1) return undefined;
  const plain =
    !/[\s@]|[.,;:!?)\]]$|^files?:/i.test(label) && !TicketId.is(label) && !WorkerId.is(label);
  return plain ? label : `"${label}"`;
}

export function insertMention(
  text: string,
  { start, end }: { start: number; end: number },
  mention: string,
) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (!mention) return { text: before + after, cursor: before.length };
  const gap = !TicketId.is(mention) && /\S$/u.test(before) ? " " : "";
  const prefix = `${before}${gap}@${mention}`;
  const suffix = /^\s/u.test(after) ? after : ` ${after}`;
  return { text: prefix + suffix, cursor: prefix.length + (suffix.startsWith(" ") ? 1 : 0) };
}

export function mentionGroups(
  query: string,
  tickets: readonly TicketMatch[],
  files: readonly WorkspaceFile[],
) {
  const needle = query.toLowerCase();
  const rank = (value: string) => {
    const label = value.toLowerCase();
    if (label === needle) return 0;
    if (label.startsWith(needle)) return 1;
    return label.includes(needle) ? 2 : 3;
  };
  const matchingTickets = (closed: boolean, limit: number) =>
    tickets
      .filter((ticket) => isClosedTicket(ticket) === closed)
      .map((ticket) => ({ ticket, score: Math.min(rank(ticket.title), rank(ticket.id)) }))
      .filter(({ score }) => score < 3)
      .sort((left, right) => left.score - right.score)
      .slice(0, limit)
      .map(
        ({ ticket: { id, title } }): Suggestion => ({
          kind: "ticket",
          key: id,
          label: `${id} · ${title}`,
        }),
      );
  return [
    { label: "Open Tickets", kind: "ticket", items: matchingTickets(false, 5) },
    {
      label: "Workspace files",
      kind: "file",
      items: files.map(
        (file): Suggestion => ({ kind: "file", key: `${file.workspace}:${file.path}`, file }),
      ),
    },
    { label: "Closed Tickets", kind: "ticket", items: needle ? matchingTickets(true, 3) : [] },
  ] as const;
}
