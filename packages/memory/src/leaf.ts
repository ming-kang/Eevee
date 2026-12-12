import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { estimateTokens, fitTokens, oneLine } from "./text.ts";

export const MEMORY_TOOL = "memory";
const LOOKUPS = new Set([MEMORY_TOOL, "search", "zoom"]);
const EXCLUDED = new Set(["aborted", "error", "deferred"]);
const OBSERVATION_TOKENS = 1024;
const DATE_ANCHOR_ENTRY_KIND = "eevee.date-anchor";
const NOTICE_ENTRY_KIND = "eevee.notice";
const TASK_NOTIFICATION_ENTRY_KIND = "eevee.task-notification";

export type LeafKind = "user" | "assistant" | "tool";
export type LeafFieldKind = "prose" | "path" | "arguments" | "output" | "diagnostics";
export type LeafField = {
  readonly entry: number;
  readonly field: LeafFieldKind;
  readonly text: string;
  readonly tool?: string;
};
export type LeafDraft = {
  readonly entry: number;
  readonly kind: LeafKind;
  readonly text: string;
  readonly source?: string;
  readonly prose?: string;
  readonly results?: readonly number[];
  readonly fields?: readonly LeafField[];
  readonly at: number;
};
export type Leaf = LeafDraft & { readonly index: number };
type Content = Pick<Leaf, "kind" | "text" | "source" | "prose">;
export const sourceOf = (leaf: Content) => `${leaf.kind}: ${leaf.source ?? leaf.text}`;
export const proseOf = (leaf: Content) => leaf.prose ?? (leaf.kind === "tool" ? "" : leaf.text);

/**
 * A tool's one-clause account of a call, from its arguments and, once present, its result.
 * Memory still marks unknown and failed results; undefined leaves the call to Memory's own reading.
 */
export type ToolFacts = (
  call: ToolCall,
  result: ToolResultMessage | undefined,
) => string | undefined;

type CallState = {
  readonly call: ToolCall;
  readonly callEntry: number;
  resultEntry?: number;
  result?: ToolResultMessage;
  output?: string;
  diagnostics?: string;
  clause?: string;
  skipped?: boolean;
  sequence?: number;
};

type Round = {
  readonly entry: number;
  readonly at: number;
  readonly prose: string;
  readonly calls: CallState[];
  nextSequence: number;
};

function collapseRuns(output: string): string {
  const lines = output.split("\n");
  const result: string[] = [];
  for (let start = 0; start < lines.length; ) {
    let end = start + 1;
    while (end < lines.length && lines[end] === lines[start]) end++;
    const count = end - start;
    if (count >= 3) result.push(`${lines[start]} [×${count}]`);
    else result.push(...lines.slice(start, end));
    start = end;
  }
  return result.join("\n");
}

function bounded(text: string, preserveDiagnostics = false): string {
  if (estimateTokens(text) <= OBSERVATION_TOKENS) return text;
  const head = fitTokens(text, OBSERVATION_TOKENS / 2);
  const tail = Array.from(text.slice(-4096)).reverse().join("");
  const end = Array.from(fitTokens(tail, OBSERVATION_TOKENS / 2 - 2))
    .reverse()
    .join("");
  if (preserveDiagnostics) {
    const prefix = fitTokens(text, 252);
    const middle = text.slice(prefix.length - 1, text.length - end.length + 1);
    const diagnostics = middle
      .split("\n")
      .filter((line) =>
        /\b(?:error|failure|failed|fatal|exception|panic)\b|错误|失败/iu.test(line),
      );
    if (diagnostics.length) {
      const evidence = fitTokens([...new Set(diagnostics)].join("\n"), 256);
      return `${prefix}\n${evidence}\n${end}`;
    }
  }
  return `${head} ${end}`;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function stringsOf(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? (value as string[])
    : undefined;
}

function diagnosticsTextOf(entry: EntryRecord): string | undefined {
  const data = recordOf(entry.data);
  const diagnostics = data?.diagnostics;
  if (!Array.isArray(diagnostics)) return undefined;
  const lines: string[] = [];
  for (const item of diagnostics) {
    const diagnostic = recordOf(item);
    const message = stringOf(diagnostic?.message);
    if (message === undefined) continue;
    const severity = stringOf(diagnostic?.severity) ?? "error";
    const code = stringOf(diagnostic?.code);
    lines.push(code === undefined ? `${severity}: ${message}` : `${severity} ${code}: ${message}`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function codeSummary(result: ToolResultMessage): string | undefined {
  const details = recordOf(result.details);
  const fromDetails = Array.isArray(details?.calls) ? details.calls : undefined;
  const calls = fromDetails ?? result.nestedCalls?.calls;
  if (calls === undefined) return "";
  const counts = new Map<string, number>();
  let failed = 0;
  for (const call of calls) {
    const record = recordOf(call);
    const name = record?.name;
    if (typeof name !== "string" || LOOKUPS.has(name)) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const status = record?.status;
    if (status === "error" || status === "failed" || status === "cancelled") failed++;
  }
  if (!counts.size) return calls.length ? undefined : "";
  const names = Array.from(counts, ([name, count]) => `${name}×${count}`);
  if (failed) names.push(`${failed} failed`);
  return ` [${names.join(", ")}]`;
}

function bashFlags(details: unknown): string {
  const record = recordOf(details);
  if (record === undefined) return "";
  const flags: string[] = [];
  if (typeof record.exitCode === "number") flags.push(`[exit ${record.exitCode}]`);
  if (record.timedOut === true) flags.push("[timed out]");
  if (record.aborted === true) flags.push("[aborted]");
  if (record.backgrounded === true) {
    const taskId = stringOf(record.taskId);
    flags.push(taskId === undefined ? "[backgrounded]" : `[background ${taskId}]`);
  }
  return flags.length > 0 ? ` ${flags.join(" ")}` : "";
}

function project(
  call: ToolCall,
  result: ToolResultMessage | undefined,
  output: string,
  diagnosticsText: string | undefined,
  facts: ToolFacts | undefined,
): string | undefined {
  const fact = facts?.(call, result);
  if (fact !== undefined) {
    if (result === undefined) return `${fact} (result unknown)`;
    if (!result.isError) return bounded(fact);
    return bounded(`${fact} (error): ${outcomeText(output, diagnosticsText)}`, true);
  }
  const name = call.name;
  const args = call.arguments ?? {};
  const details: unknown = result?.details;
  let label = name;
  let includeOutput = true;
  switch (name) {
    case "read":
    case "edit":
    case "write": {
      if (typeof args.path !== "string") break;
      label += ` ${args.path}`;
      if (name === "read") {
        if (typeof args.offset === "number") label += ` offset=${args.offset}`;
        if (typeof args.limit === "number") label += ` limit=${args.limit}`;
      } else if (name === "edit" && Array.isArray(args.edits))
        label += ` (${args.edits.length} edits)`;
      else if (typeof args.content === "string")
        label += ` (${args.content.split("\n").length} lines)`;
      if (result !== undefined && !result.isError) includeOutput = false;
      break;
    }
    case "bash":
    case "powershell": {
      if (result?.isError && estimateTokens(output) > OBSERVATION_TOKENS)
        output = collapseRuns(output);
      if (typeof args.command === "string") label += ` ${fitTokens(args.command, 256)}`;
      label += bashFlags(details);
      break;
    }
    case "codemode": {
      if (result !== undefined) {
        const summary = codeSummary(result);
        if (summary === undefined) return undefined;
        label += summary;
      }
      break;
    }
    case "tasks": {
      if (typeof args.taskId === "string") label += ` ${args.taskId}`;
      break;
    }
    default:
      label += ` ${fitTokens(JSON.stringify(args), 80)}`;
      if (result !== undefined && !result.isError && ["grep", "ls", "find"].includes(name))
        output = fitTokens(oneLine(output), 64);
  }
  if (result === undefined) return `${label} (result unknown)`;
  if (!includeOutput) return bounded(label);
  const status = result.isError ? " (error)" : "";
  const raw = `${label}${status}: ${outcomeText(output, diagnosticsText)}`;
  const preserveDiagnostics =
    result.isError &&
    (name === "bash" ||
      name === "powershell" ||
      name === "codemode" ||
      diagnosticsText !== undefined);
  return bounded(raw, preserveDiagnostics);
}

const outcomeText = (output: string, diagnosticsText: string | undefined) =>
  [output, diagnosticsText ?? ""].filter((part) => part !== "").join("\n");

function visible(message: Exclude<Message, { role: "system" }>): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .flatMap((part) =>
      part.type === "text" ? [part.text] : part.type === "image" ? ["[image]"] : [],
    )
    .join("\n");
}

const PI_DIAGNOSTICS_BLOCK = /^<harness>\n[\s\S]*\n<\/harness>$/;

// Pi appends `data.diagnostics` to the content as a closing <harness> block; Memory keeps them once, as diagnostics.
function ownOutput(message: ToolResultMessage, entry: EntryRecord): string {
  const last = message.content.at(-1);
  const appended =
    Array.isArray(recordOf(entry.data)?.diagnostics) &&
    last?.type === "text" &&
    PI_DIAGNOSTICS_BLOCK.test(last.text);
  return visible(appended ? { ...message, content: message.content.slice(0, -1) } : message);
}

function fieldOf(entry: number, field: LeafFieldKind, text: string, tool?: string): LeafField {
  return tool === undefined ? { entry, field, text } : { entry, field, text, tool };
}

function plainDraft(
  entry: number,
  at: number,
  kind: "user" | "assistant",
  text: string,
): LeafDraft {
  return {
    entry,
    at,
    kind,
    text,
    prose: text,
    fields: [fieldOf(entry, "prose", text)],
  };
}

function noticeDraft(entry: EntryRecord, at: number, messageText: string): LeafDraft | undefined {
  const data = recordOf(entry.data);
  const type = stringOf(data?.type);
  if (type === "inbox_answered" && data !== undefined) {
    const questions = stringsOf(data.questions);
    const answers = stringsOf(data.answers);
    const subject = stringOf(data.subject);
    const response = stringOf(data.response);
    let text = "";
    if (questions !== undefined && questions.length > 0) {
      const count = Math.max(questions.length, answers?.length ?? 0);
      text = Array.from({ length: count }, (_, index) =>
        questions[index] === undefined
          ? `Answer: ${answers?.[index] ?? ""}`
          : `${questions[index]}\nAnswer: ${answers?.[index] ?? ""}`,
      ).join("\n");
    } else if (answers !== undefined && answers.length > 0) {
      text = answers.map((answer) => `Answer: ${answer}`).join("\n");
    }
    if (text === "" && (subject !== undefined || response !== undefined)) {
      text = [subject, response === undefined ? undefined : `Response: ${response}`]
        .filter((part): part is string => part !== undefined)
        .join("\n");
    }
    if (text === "") text = messageText;
    return text.trim() === "" ? undefined : plainDraft(entry.id, at, "user", text);
  }
  if (type === "inbox_dismissed" && data !== undefined) {
    const kind = stringOf(data.kind) ?? "request";
    const inboxId = stringOf(data.inboxId);
    const ticketId = stringOf(data.ticketId);
    const text = `Dismissed ${kind}${inboxId === undefined ? "" : ` ${inboxId}`}${
      ticketId === undefined ? "" : ` (Ticket ${ticketId})`
    }`;
    return plainDraft(entry.id, at, "user", text);
  }
  if ((type === "ticket_report" || type === "ticket_reports") && data !== undefined) {
    const reports =
      type === "ticket_report"
        ? [data]
        : Array.isArray(data.reports)
          ? data.reports.flatMap((report) => {
              const record = recordOf(report);
              return record === undefined ? [] : [record];
            })
          : [];
    const headings = reports.map((report) => {
      const ticketId = stringOf(report.ticketId) ?? "?";
      const status = stringOf(report.status) ?? "?";
      const title = stringOf(report.title);
      const editedPaths = stringsOf(report.editedPaths);
      return `Ticket ${ticketId} [${status}]${title === undefined ? "" : ` ${title}`}${
        editedPaths === undefined || editedPaths.length === 0
          ? ""
          : ` (edited: ${editedPaths.join(", ")})`
      }`;
    });
    const source = headings.join("; ");
    const text = messageText.trim() === "" ? source : messageText;
    if (text.trim() === "") return undefined;
    return {
      entry: entry.id,
      at,
      kind: "tool",
      text,
      ...(source === "" ? {} : { source }),
      prose: text,
      fields: [fieldOf(entry.id, "prose", text)],
    };
  }
  return undefined;
}

function taskNotificationDraft(
  entry: EntryRecord,
  at: number,
  messageText: string,
): LeafDraft | undefined {
  const data = recordOf(entry.data);
  const taskId = stringOf(data?.taskId);
  if (taskId === undefined) return undefined;
  const status = stringOf(data?.status) ?? "unknown";
  const command = stringOf(data?.command);
  const exitCode = typeof data?.exitCode === "number" ? data.exitCode : undefined;
  const cancelReason = stringOf(data?.cancelReason);
  const error = stringOf(data?.error);
  const source = `task ${taskId} [${status}]${
    exitCode === undefined ? "" : ` [exit ${exitCode}]`
  }${cancelReason === undefined ? "" : ` [${cancelReason}]`}: ${command ?? ""}${
    error === undefined ? "" : ` (${error})`
  }`;
  const text = messageText.trim() === "" ? source : messageText;
  const fields: LeafField[] = [];
  if (command !== undefined) fields.push(fieldOf(entry.id, "arguments", command));
  if (messageText !== "") fields.push(fieldOf(entry.id, "output", messageText));
  if (error !== undefined) fields.push(fieldOf(entry.id, "diagnostics", error));
  return {
    entry: entry.id,
    at,
    kind: "tool",
    text,
    source,
    fields,
  };
}

function roundDraft(round: Round, facts: ToolFacts | undefined): LeafDraft | undefined {
  const prose = round.prose.trim() === "" ? "" : round.prose;
  const effective = round.calls.filter((state) => state.skipped !== true);
  if (effective.length === 0) {
    return prose === "" ? undefined : plainDraft(round.entry, round.at, "assistant", prose);
  }
  const fields: LeafField[] = [];
  if (prose !== "") fields.push(fieldOf(round.entry, "prose", prose));
  const textParts: string[] = prose === "" ? [] : [prose];
  const clauses: string[] = prose === "" ? [] : [oneLine(prose)];
  const seenClauses = new Set<string>();
  const results = effective
    .filter((state) => state.result !== undefined && state.resultEntry !== undefined)
    .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
    .map((state) => state.resultEntry as number);
  for (const state of effective) {
    const name = state.call.name;
    const argsText = JSON.stringify(state.call.arguments ?? {});
    fields.push(fieldOf(state.callEntry, "arguments", argsText, name));
    const path = state.call.arguments?.path;
    if (typeof path === "string" && path !== "")
      fields.push(fieldOf(state.callEntry, "path", path, name));
    const renderedArgs =
      typeof path === "string" && !argsText.includes(path)
        ? `${argsText} (path: ${path})`
        : argsText;
    const clause =
      state.clause ??
      project(state.call, state.result, state.output ?? "", state.diagnostics, facts);
    if (clause !== undefined && !seenClauses.has(clause)) {
      seenClauses.add(clause);
      clauses.push(clause);
    }
    if (state.result !== undefined && state.resultEntry !== undefined) {
      if (state.output !== undefined && state.output !== "")
        fields.push(fieldOf(state.resultEntry, "output", state.output, name));
      if (state.diagnostics !== undefined)
        fields.push(fieldOf(state.resultEntry, "diagnostics", state.diagnostics, name));
      textParts.push(
        `${name} ${renderedArgs}${state.result.isError ? " (error)" : ""}: ${outcomeText(state.output ?? "", state.diagnostics)}`,
      );
    } else {
      textParts.push(`${name} ${renderedArgs}: (result unknown)`);
    }
  }
  let source = clauses.join("; ");
  if (estimateTokens(source) > OBSERVATION_TOKENS) source = bounded(source, true);
  return {
    entry: round.entry,
    at: round.at,
    kind: "assistant",
    text: textParts.join("\n"),
    source,
    prose,
    results,
    fields,
  };
}

export class LeafProjector {
  readonly #facts: ToolFacts | undefined;
  #open: Round | undefined;
  #queue: LeafDraft[] = [];

  constructor(facts?: ToolFacts) {
    this.#facts = facts;
  }

  pendingEntry(): number | undefined {
    return this.#open?.entry ?? this.#queue[0]?.entry;
  }

  extract(entry: EntryRecord): LeafDraft[] {
    if (entry.kind === DATE_ANCHOR_ENTRY_KIND) return [];
    const out: LeafDraft[] = [];
    if (entry.head !== undefined) {
      this.#sealOpen(out);
      this.#flushQueue(out);
      return out;
    }
    for (const message of entry.model ?? []) {
      if (message.role === "system") continue;
      if (message.role === "assistant") {
        this.#assistant(entry, message, out);
      } else if (message.role === "toolResult") {
        this.#toolResult(entry, message, out);
      } else {
        const text = visible(message);
        const draft =
          entry.kind === NOTICE_ENTRY_KIND
            ? noticeDraft(entry, message.timestamp, text)
            : entry.kind === TASK_NOTIFICATION_ENTRY_KIND
              ? taskNotificationDraft(entry, message.timestamp, text)
              : text.trim() === ""
                ? undefined
                : plainDraft(entry.id, message.timestamp, "user", text);
        if (draft !== undefined) this.#emit(draft, out);
      }
    }
    return out;
  }

  #emit(draft: LeafDraft, out: LeafDraft[]): void {
    if (this.#open === undefined) out.push(draft);
    else this.#queue.push(draft);
  }

  #flushQueue(out: LeafDraft[]): void {
    out.push(...this.#queue);
    this.#queue = [];
  }

  #sealOpen(out: LeafDraft[]): void {
    if (this.#open === undefined) return;
    const draft = roundDraft(this.#open, this.#facts);
    this.#open = undefined;
    if (draft !== undefined) out.push(draft);
  }

  #assistant(
    entry: EntryRecord,
    message: Extract<Message, { role: "assistant" }>,
    out: LeafDraft[],
  ): void {
    if (EXCLUDED.has(message.stopReason)) return;
    this.#sealOpen(out);
    this.#flushQueue(out);
    const prose = visible(message);
    const calls = message.content.filter(
      (part): part is ToolCall => part.type === "toolCall" && !LOOKUPS.has(part.name),
    );
    if (calls.length === 0) {
      if (prose.trim() !== "")
        this.#emit(plainDraft(entry.id, message.timestamp, "assistant", prose), out);
      return;
    }
    this.#open = {
      entry: entry.id,
      at: message.timestamp,
      prose,
      calls: calls.map((call) => ({ call, callEntry: entry.id })),
      nextSequence: 0,
    };
  }

  #toolResult(entry: EntryRecord, message: ToolResultMessage, out: LeafDraft[]): void {
    if (LOOKUPS.has(message.toolName)) return;
    const round = this.#open;
    if (round === undefined) return;
    const state = round.calls.find(
      (candidate) =>
        candidate.result === undefined &&
        candidate.call.id === message.toolCallId &&
        candidate.call.name === message.toolName,
    );
    if (state === undefined) return;
    const output = ownOutput(message, entry);
    const diagnostics = diagnosticsTextOf(entry);
    const clause = project(state.call, message, output, diagnostics, this.#facts);
    state.result = message;
    state.resultEntry = entry.id;
    state.output = output;
    state.diagnostics = diagnostics;
    state.clause = clause;
    state.skipped = clause === undefined;
    state.sequence = round.nextSequence++;
    if (round.calls.every((candidate) => candidate.result !== undefined)) {
      this.#sealOpen(out);
      this.#flushQueue(out);
    }
  }
}

export const leafOf = (entry: EntryRecord) => new LeafProjector().extract(entry)[0];

export const isTurnLeaf = (leaf: Pick<Leaf, "results">) => leaf.results !== undefined;

export type CallField = "arguments" | "output" | "diagnostics";

export type LeafCall = { readonly tool: string } & Partial<Record<CallField, string>>;

/** A turn leaf's calls in the order its fields keep them, each with its raw evidence. */
export function leafCalls(leaf: Pick<Leaf, "fields">): LeafCall[] {
  const calls: ({ tool: string } & Partial<Record<CallField, string>>)[] = [];
  for (const field of leaf.fields ?? []) {
    if (field.field === "arguments") calls.push({ tool: field.tool ?? "", arguments: field.text });
    else if (field.field === "output" || field.field === "diagnostics") {
      const call = calls.at(-1);
      if (call !== undefined) call[field.field] = field.text;
    }
  }
  return calls;
}

export type TurnCall = {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly result?: {
    readonly entry: number;
    readonly isError: boolean;
    readonly output: string;
    readonly details?: unknown;
  };
};

/**
 * The calls of a turn leaf from its Pi entries, each with the result the leaf kept. `entries` must
 * cover the leaf's entry through its last result; calls the leaf skipped are left out.
 */
export function turnCalls(
  leaf: Pick<Leaf, "entry" | "results">,
  entries: readonly EntryRecord[],
): TurnCall[] {
  const assistant = entries
    .find((entry) => entry.id === leaf.entry)
    ?.model?.find(
      (message): message is Extract<Message, { role: "assistant" }> =>
        message.role === "assistant" && !EXCLUDED.has(message.stopReason),
    );
  if (assistant === undefined) return [];
  const kept = new Set(leaf.results ?? []);
  const results = new Map<string, NonNullable<TurnCall["result"]>>();
  const answered = new Set<string>();
  for (const entry of entries) {
    if (entry.id <= leaf.entry) continue;
    for (const message of entry.model ?? []) {
      if (message.role !== "toolResult") continue;
      const key = `${message.toolCallId}\n${message.toolName}`;
      answered.add(key);
      if (!kept.has(entry.id) || results.has(key)) continue;
      results.set(key, {
        entry: entry.id,
        isError: message.isError,
        output: visible(message),
        ...(message.details === undefined ? {} : { details: message.details }),
      });
    }
  }
  return assistant.content.flatMap((part) => {
    if (part.type !== "toolCall" || LOOKUPS.has(part.name)) return [];
    const key = `${part.id}\n${part.name}`;
    const result = results.get(key);
    if (result === undefined && answered.has(key)) return [];
    const call = { tool: part.name, args: part.arguments ?? {} };
    return [result === undefined ? call : { ...call, result }];
  });
}

/** Pairs each leaf call with the Pi call it records, matching tool and arguments in order. */
export function alignTurnCalls(
  calls: readonly LeafCall[],
  turn: readonly TurnCall[],
): (TurnCall | undefined)[] {
  let next = 0;
  return calls.map((call) => {
    for (let at = next; at < turn.length; at++) {
      const candidate = turn[at] as TurnCall;
      if (candidate.tool !== call.tool || JSON.stringify(candidate.args) !== call.arguments) {
        continue;
      }
      next = at + 1;
      return candidate;
    }
    return undefined;
  });
}
