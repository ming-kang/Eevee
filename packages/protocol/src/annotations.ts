import {
  compile,
  int,
  lit,
  obj,
  opt,
  type Static,
  str,
  union,
  unsafe,
} from "@earendil-works/pi-schema";
import { parseEeveeRef } from "./eevee-links.ts";
import { TicketId } from "./ids.ts";
import { WorkspaceKeySchema } from "./schemas/common.ts";

const positive = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const QuoteContextSchema = obj({ before: str(), after: str() });
export type QuoteContext = Static<typeof QuoteContextSchema>;
const QuoteAnchorSchema = union([
  obj({
    kind: lit("file"),
    path: str(),
    workspace: WorkspaceKeySchema,
    start: opt(positive),
    end: opt(positive),
    page: opt(positive),
    revision: opt(lit("HEAD")),
    diff: opt(lit(true)),
    context: opt(QuoteContextSchema),
  }),
  obj({
    kind: lit("ticket"),
    ticketId: TicketId.schema,
    title: str(),
    revision: opt(positive),
    context: opt(QuoteContextSchema),
  }),
  obj({
    kind: lit("message"),
    ticketId: opt(TicketId.schema),
    conversationId: positive,
    key: str(),
  }),
]);
export type QuoteAnchor = Static<typeof QuoteAnchorSchema>;

export type Annotation = {
  source?: QuoteAnchor;
  excerpt?: string;
  feedback?: string;
  replyTo?: string;
};

const excerpt = str({ pattern: "\\S" });
const note = {
  feedback: opt(str()),
  replyTo: opt(str({ pattern: "^eevee:(?:[^/]+/)?(?:w-[1-9][0-9]*/)?m-[1-9][0-9]*$" })),
};
export const AnnotationSchema = unsafe<Annotation>(
  union([
    obj({ source: QuoteAnchorSchema, excerpt: opt(excerpt), ...note }),
    obj({ excerpt, ...note }),
  ]),
);
const validator = compile(AnnotationSchema);

export function isAnnotation(value: unknown): value is Annotation {
  const parsed = validator.validate(value);
  return (
    parsed.ok &&
    (parsed.value.replyTo === undefined || repliedEntry(parsed.value.replyTo) !== undefined)
  );
}

export function repliedEntry(replyTo: unknown): number | undefined {
  const ref = typeof replyTo === "string" ? parseEeveeRef(replyTo) : undefined;
  return ref?.kind === "message" ? ref.entryId : undefined;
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
