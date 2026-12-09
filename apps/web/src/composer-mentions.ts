import type { Note, Ticket, WorkspaceFile } from "@eevee/protocol";

type NoteMatch = Pick<Note, "id" | "title">;
type TicketMatch = Pick<Ticket, "id" | "title" | "status">;

export type Suggestion =
  | { kind: "note"; key: string; label: string; token: string }
  | { kind: "ticket"; key: string; label: string; token: string }
  | { kind: "file"; key: string; label: string; token: string; file: WorkspaceFile };

export function insertMention(
  text: string,
  reference: { start: number; end: number },
  item: Pick<Suggestion, "kind" | "token">,
) {
  const token = item.kind === "file" ? "" : `${item.token} `;
  return {
    text: text.slice(0, reference.start) + token + text.slice(reference.end),
    cursor: reference.start + token.length,
  };
}

function mentionToken(title: string) {
  return `@"${title.replace(/["\r\n]+/g, " ").trim()}"`;
}

export function mentionGroups(
  query: string,
  notes: readonly NoteMatch[],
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
      label: "Notes",
      kind: "note",
      items: matches(notes, (note) => [note.title, note.id], 5).map(
        ({ id, title }): Suggestion => ({
          kind: "note",
          key: id,
          label: title,
          token: mentionToken(title),
        }),
      ),
    },
    {
      label: "Open Tickets",
      kind: "ticket",
      items: matches(
        tickets.filter(({ status }) => status === "open"),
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
