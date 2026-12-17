export type QuoteAnchor =
  | {
      kind: "file";
      path: string;
      workspace?: string;
      start?: number;
      end?: number;
      revision?: "HEAD";
      diff?: true;
    }
  | { kind: "note"; id: string; title?: string }
  | { kind: "today"; date: string; nodeId: string }
  | { kind: "ticket"; ticketId: string; title: string; specVersion: number; todoId?: string }
  | { kind: "delivery"; ticketId: string; revision: number; artifactId?: string }
  | { kind: "report"; ticketId: string; run: number }
  | { kind: "message"; ticketId?: string; conversationId: number; key: string };

export type Annotation = { source?: QuoteAnchor; excerpt: string; feedback?: string };

const positive = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function validSource(value: unknown): value is QuoteAnchor {
  if (!value || typeof value !== "object") return false;
  const a = value as Record<string, unknown>;
  switch (a.kind) {
    case "ticket":
      return (
        typeof a.ticketId === "string" &&
        typeof a.title === "string" &&
        positive(a.specVersion) &&
        (a.todoId === undefined || typeof a.todoId === "string")
      );
    case "delivery":
      return (
        typeof a.ticketId === "string" &&
        positive(a.revision) &&
        (a.artifactId === undefined || typeof a.artifactId === "string")
      );
    case "report":
      return typeof a.ticketId === "string" && positive(a.run);
    case "message":
      return (
        (a.ticketId === undefined || typeof a.ticketId === "string") &&
        positive(a.conversationId) &&
        typeof a.key === "string"
      );
    case "today":
      return (
        typeof a.date === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(a.date) &&
        typeof a.nodeId === "string"
      );
    case "file":
      return (
        typeof a.path === "string" &&
        (a.workspace === undefined || typeof a.workspace === "string") &&
        (a.start === undefined || positive(a.start)) &&
        (a.end === undefined || positive(a.end)) &&
        (a.revision === undefined || a.revision === "HEAD") &&
        (a.diff === undefined || a.diff === true)
      );
    case "note":
      return typeof a.id === "string" && (a.title === undefined || typeof a.title === "string");
    default:
      return false;
  }
}

export function isAnnotation(value: unknown): value is Annotation {
  return (
    !!value &&
    typeof value === "object" &&
    "excerpt" in value &&
    typeof value.excerpt === "string" &&
    !!value.excerpt.trim() &&
    (!("source" in value) || validSource(value.source)) &&
    (!("feedback" in value) || typeof value.feedback === "string")
  );
}

export function annotationBlock(items: readonly Annotation[] | undefined) {
  return items?.length
    ? `<annotations>\n${items.map((item) => JSON.stringify(item)).join("\n")}\n</annotations>`
    : "";
}

export function splitAnnotations(text: string): { annotations: Annotation[]; body: string } {
  const block = /^<annotations>\r?\n([\s\S]*?)\r?\n<\/annotations>(?:\r?\n|$)/.exec(text);
  if (block?.[1]) {
    try {
      const items: unknown[] = block[1].split(/\r?\n/).map((line) => JSON.parse(line));
      if (items.every(isAnnotation))
        return { annotations: items, body: text.slice(block[0].length).trimStart() };
    } catch {}
  }
  return { annotations: [], body: text };
}
