import { extractContentToolCalls } from "./conversation-view.ts";
import { REPLY_RECOVERY_ENTRY_KIND } from "./schemas/conversation-docs.ts";

export const DATE_ANCHOR_ENTRY_KIND = "eevee.date-anchor";
export const GENUI_CHECK_ENTRY_KIND = "eevee.genui-check";
export const ROUTER_RETRY_ENTRY_KIND = "eevee.router-retry";

const FRAMING: ReadonlySet<string> = new Set([
  DATE_ANCHOR_ENTRY_KIND,
  GENUI_CHECK_ENTRY_KIND,
  REPLY_RECOVERY_ENTRY_KIND,
  ROUTER_RETRY_ENTRY_KIND,
]);

/** Whether Eevee wrote this entry around the user's messages rather than as a user prompt. */
export const isFramingEntry = ({ kind }: { readonly kind: string }) => FRAMING.has(kind);

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "ls",
  "find",
  "grep",
  "history",
  "tool_search",
  "end_turn",
]);

const READ_ONLY_ACTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ["ticket", ["list", "read"]],
  ["worker", ["read", "trace"]],
  ["report", ["list", "read"]],
  ["tasks", ["list", "read"]],
]);

type TurnEntry = {
  readonly id: number;
  readonly kind: string;
  readonly head?: number;
  readonly model?: readonly {
    readonly role: string;
    readonly content?: unknown;
    readonly toolCallId?: string;
    readonly details?: unknown;
  }[];
};

const field = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" ? Reflect.get(value, key) : undefined;

export function readsOnly(name: string, args: unknown): boolean {
  if (READ_ONLY_TOOLS.has(name)) return true;
  const action = field(args, "action");
  return typeof action === "string" && !!READ_ONLY_ACTIONS.get(name)?.includes(action);
}

function scriptReadsOnly(details: unknown): boolean {
  const calls = field(details, "calls");
  if (!Array.isArray(calls)) return false;
  return calls.every((call: unknown) => {
    const name = field(call, "name");
    const args = field(call, "args");
    if (typeof name !== "string") return false;
    try {
      return readsOnly(name, typeof args === "string" && args ? JSON.parse(args) : undefined);
    } catch {
      // Pi cuts `args` to a preview, which may not be valid JSON.
      return readsOnly(name, undefined);
    }
  });
}

export function toolCallReadsOnly(name: string, args: unknown, resultDetails?: unknown): boolean {
  return name === "codemode" ? scriptReadsOnly(resultDetails) : readsOnly(name, args);
}

export function replaceableMessage(entries: readonly TurnEntry[]): number | undefined {
  const sent = entries.findLast(({ kind }) => kind === "pi.user")?.id;
  if (sent === undefined) return undefined;
  const later = entries.filter((entry) => entry.id > sent && !isFramingEntry(entry));
  if (later.some(({ head, kind }) => head !== undefined || kind === "pi.reset")) return undefined;
  const messages = later.flatMap(({ model }) => model ?? []);
  if (messages.some(({ role }) => role === "user")) return undefined;
  const results = new Map(
    messages.flatMap(({ role, toolCallId, details }) =>
      role === "toolResult" && toolCallId ? [[toolCallId, details] as const] : [],
    ),
  );
  const harmless = messages
    .flatMap(({ role, content }) => (role === "assistant" ? extractContentToolCalls(content) : []))
    .every(({ id, name, arguments: args }) => toolCallReadsOnly(name, args, results.get(id)));
  return harmless ? sent : undefined;
}
