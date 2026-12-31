import { type Static, str, unsafe } from "@earendil-works/pi-schema";

type Id<K extends string> = `${K}-${string}` & { readonly __eeveeId: K };

const SERIAL = "[1-9][0-9]{0,14}";
export const MAX_SERIAL = 999_999_999_999_999;

function identifier<K extends string>(prefix: K, suffix: string) {
  const source = `${prefix}-${suffix}`;
  const pattern = new RegExp(`^${source}$`);
  const schema = unsafe<Id<K>>(str({ pattern: pattern.source }));
  const is = (value: unknown): value is Id<K> => typeof value === "string" && pattern.test(value);
  function parse(value: unknown): Id<K> {
    if (!is(value)) throw new TypeError(`Invalid ${prefix}- identifier`);
    return value;
  }
  return { schema, source, is, parse };
}

function serial<K extends string>(prefix: K) {
  const id = identifier(prefix, SERIAL);
  function from(value: number): Id<K> {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SERIAL) {
      throw new RangeError(`Invalid ${prefix}- serial: ${value}`);
    }
    return `${prefix}-${value}` as Id<K>;
  }
  function number(value: Id<K>): number {
    return Number(id.parse(value).slice(prefix.length + 1));
  }
  return { ...id, from, number };
}

const PROJECT_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const PROJECT_LENGTH = 10;
const projectId = identifier("p", `[${PROJECT_ALPHABET}]{${PROJECT_LENGTH}}`);
export const ProjectId = {
  ...projectId,
  generate() {
    const bytes = crypto.getRandomValues(new Uint8Array(PROJECT_LENGTH));
    const suffix = Array.from(
      bytes,
      (byte) => PROJECT_ALPHABET[byte % PROJECT_ALPHABET.length],
    ).join("");
    return projectId.parse(`p-${suffix}`);
  },
};

export const WorkspaceId = serial("ws");
export const AssetId = serial("a");
export const TicketId = serial("t");
export const QuestionId = serial("q");
export const WorkerId = serial("w");
export const BackgroundTaskId = serial("task");

export type ProjectId = Static<typeof ProjectId.schema>;
export type WorkspaceId = Static<typeof WorkspaceId.schema>;
export type AssetId = Static<typeof AssetId.schema>;
export type TicketId = Static<typeof TicketId.schema>;
export type QuestionId = Static<typeof QuestionId.schema>;
export type WorkerId = Static<typeof WorkerId.schema>;
export type BackgroundTaskId = Static<typeof BackgroundTaskId.schema>;

const mention = new RegExp(`@(${TicketId.source})(?![a-zA-Z0-9_-])`, "g");

export function* ticketMentions(text: string) {
  for (const match of text.matchAll(mention)) {
    yield { index: match.index, text: match[0], ticketId: TicketId.parse(match[1]) };
  }
}
