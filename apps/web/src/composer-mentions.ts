import { isClosedTicket, type TicketSummary as Ticket, type WorkspaceFile } from "@eevee/protocol";

export type Reference = { start: number; end: number; query: string };

export function referenceAt(text: string, end: number): Reference | undefined {
  const match = /(?:^|[\s\p{Script=Han}，。；：、])@([^\s@]*)$/u.exec(text.slice(0, end));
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

type TicketMatch = Pick<Ticket, "id" | "title" | "status">;

export type Suggestion =
  | { kind: "ticket"; key: string; label: string; token: string }
  | { kind: "file"; key: string; label: string; token: string; file: WorkspaceFile };

export function insertMention(
  text: string,
  reference: { start: number; end: number },
  item: Pick<Suggestion, "kind" | "token">,
) {
  const before = text.slice(0, reference.start);
  const after = text.slice(reference.end);
  if (item.kind === "file") return { text: before + after, cursor: before.length };
  const prefix = before + item.token;
  const suffix = /^\s/u.test(after) ? after : ` ${after}`;
  return { text: prefix + suffix, cursor: prefix.length + (suffix.startsWith(" ") ? 1 : 0) };
}

function mentionToken(title: string) {
  return `@"${title.replace(/["\r\n]+/g, " ").trim()}"`;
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
  function matches<T>(items: readonly T[], fields: (item: T) => string[], limit: number): T[] {
    return items
      .map((item) => ({ item, score: Math.min(...fields(item).map(rank)) }))
      .filter(({ score }) => score < 3)
      .sort((left, right) => left.score - right.score)
      .slice(0, limit)
      .map(({ item }) => item);
  }
  return [
    {
      label: "Open Tickets",
      kind: "ticket",
      items: matches(
        tickets.filter((ticket) => !isClosedTicket(ticket)),
        (ticket) => [ticket.title, ticket.id],
        5,
      ).map(
        ({ id, title }): Suggestion => ({
          kind: "ticket",
          key: id,
          label: title,
          token: mentionToken(title),
        }),
      ),
    },
    {
      label: "Workspace Files",
      kind: "file",
      items: matches(files, (file) => [file.name, file.label, file.path], 6).map(
        (file): Suggestion => ({
          kind: "file",
          key: `${file.workspace}:${file.path}`,
          label: file.label,
          token: "",
          file,
        }),
      ),
    },
  ] as const;
}
