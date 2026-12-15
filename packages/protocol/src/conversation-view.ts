import { formatReportId } from "./report-id.ts";
import type {
  ModelChoice,
  RunFailureSummary,
  ThinkingLevel,
  UsageStatePayload,
} from "./schemas/common.ts";
import type { ConversationViewPayload } from "./schemas/conversation.ts";
import {
  type LiveNestedToolSlot,
  type LiveToolSlot,
  parseAgentDocPayload,
  parseLiveDocPayload,
  parseSubmissionQueuePayload,
  parseUsageDocPayload,
  type TicketReportNoticeData,
} from "./schemas/conversation-docs.ts";

export type ExtractedToolCall = {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly namespace?: string;
  readonly argumentsError?: string;
};

export type ParsedConversationLive = {
  readonly busy: boolean;
  readonly turns: number;
  readonly attempt?: number;
  readonly partialText: string;
  readonly partialThinking: string;
  readonly partialToolCalls: readonly ExtractedToolCall[];
  readonly activeTools: readonly LiveToolSlot[];
  readonly nestedTools: readonly LiveNestedToolSlot[];
  readonly compacting: boolean;
  readonly retryError?: string;
  readonly retryAt?: number;
  readonly deferredPollAt?: number;
  readonly runFailure?: RunFailureSummary;
};

export type QueuedConversationInput = {
  readonly id: number;
  readonly mode: "steer" | "followUp";
  readonly text: string;
  readonly entryKind?: string;
};

export type ParsedConversationAgent = {
  readonly model?: ModelChoice;
  readonly modelLabel?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly cwd?: string;
};

export type ConversationUsageSummary = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly totalTokens: number;
  readonly cost: number;
};

export type ParsedConversationView = {
  readonly live: ParsedConversationLive;
  readonly queuedInputs: readonly QueuedConversationInput[];
  readonly agent: ParsedConversationAgent;
  readonly usage?: ConversationUsageSummary;
};

const EMPTY_LIVE: ParsedConversationLive = {
  busy: false,
  turns: 0,
  partialText: "",
  partialThinking: "",
  partialToolCalls: [],
  activeTools: [],
  nestedTools: [],
  compacting: false,
};

const EMPTY_QUEUED: readonly QueuedConversationInput[] = [];
const EMPTY_AGENT: ParsedConversationAgent = {};
const EMPTY_PARSED_VIEW: ParsedConversationView = {
  live: EMPTY_LIVE,
  queuedInputs: EMPTY_QUEUED,
  agent: EMPTY_AGENT,
};

const liveDocCache = new WeakMap<object, ParsedConversationLive>();
const queuedDocCache = new WeakMap<object, readonly QueuedConversationInput[]>();
const agentDocCache = new WeakMap<object, ParsedConversationAgent>();
const usageDocCache = new WeakMap<object, ConversationUsageSummary | null>();
const viewCache = new WeakMap<ConversationViewPayload, ParsedConversationView>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

export const REPORT_BLOCK_SEPARATOR = "\n\n---\n";

export function reportSpecLabel(specVersion: number, currentSpecVersion?: number): string {
  const version = `spec v${specVersion}`;
  return currentSpecVersion === undefined || specVersion === currentSpecVersion
    ? version
    : `${version}, current v${currentSpecVersion} — recheck against the current requirements`;
}

export function ticketReportHeading(
  report: Pick<
    TicketReportNoticeData,
    | "ticketId"
    | "answerEntryId"
    | "status"
    | "title"
    | "run"
    | "conversationId"
    | "specVersion"
    | "currentSpecVersion"
  >,
): string {
  const spec =
    report.specVersion === undefined
      ? ""
      : `; ${reportSpecLabel(report.specVersion, report.currentSpecVersion)}`;
  const id = report.answerEntryId === undefined ? "" : `, ${formatReportId(report.run)}`;
  return `Ticket ${report.ticketId} [${report.status}]${report.title === undefined ? "" : ` ${report.title}`} (Worker ${report.conversationId}, run ${report.run}${id}${spec}):`;
}

export function ticketReportParts(reports: readonly TicketReportNoticeData[], content: unknown) {
  const blocks = Array.isArray(content)
    ? content.map((block) => extractContentText([block]))
    : [extractContentText(content)];
  return reports.map((report, index) => {
    const block = blocks.length === reports.length ? (blocks[index] ?? "") : "";
    const text =
      index < reports.length - 1 && block.endsWith(REPORT_BLOCK_SEPARATOR)
        ? block.slice(0, -REPORT_BLOCK_SEPARATOR.length)
        : block;
    return { report, text };
  });
}

export function extractContentThinking(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "thinking" && typeof block.thinking === "string") {
      parts.push(block.thinking);
    }
  }
  return parts.join("\n\n");
}

export function extractContentToolCalls(content: unknown): ExtractedToolCall[] {
  if (!Array.isArray(content)) return [];
  const calls: ExtractedToolCall[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      block.type === "toolCall" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      calls.push({
        id: block.id,
        name: block.name,
        arguments: isRecord(block.arguments) ? block.arguments : {},
        ...(typeof block.namespace === "string" && block.namespace.length > 0
          ? { namespace: block.namespace }
          : {}),
        ...(typeof block.argumentsError === "string" && block.argumentsError.length > 0
          ? { argumentsError: block.argumentsError }
          : {}),
      });
    }
  }
  return calls;
}

export function summarizeUsageState(
  usage: UsageStatePayload | undefined,
): ConversationUsageSummary | undefined {
  if (!usage) return undefined;
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let totalTokens = 0;
  let cost = 0;
  let sawMetric = false;

  for (const bucket of [usage.models, usage.tools]) {
    for (const metric of Object.values(bucket)) {
      sawMetric = true;
      input += metric.input;
      output += metric.output;
      cacheRead += metric.cacheRead;
      cacheWrite += metric.cacheWrite;
      totalTokens += metric.totalTokens;
      cost += metric.cost.total;
    }
  }

  if (!sawMetric) return undefined;
  return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

function extractPartialContent(content: unknown): {
  readonly partialText: string;
  readonly partialThinking: string;
  readonly partialToolCalls: readonly ExtractedToolCall[];
} {
  if (typeof content === "string") {
    return { partialText: content, partialThinking: "", partialToolCalls: [] };
  }
  if (!Array.isArray(content) || content.length === 0) {
    return { partialText: "", partialThinking: "", partialToolCalls: [] };
  }
  let textParts: string[] | undefined;
  let firstText: string | undefined;
  let thinkingParts: string[] | undefined;
  let firstThinking: string | undefined;
  let calls: ExtractedToolCall[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!isRecord(block)) continue;
    const type = block.type;
    if (type === "text" && typeof block.text === "string") {
      if (firstText === undefined) firstText = block.text;
      else {
        textParts ??= [firstText];
        textParts.push(block.text);
      }
    } else if (type === "thinking" && typeof block.thinking === "string") {
      if (firstThinking === undefined) firstThinking = block.thinking;
      else {
        thinkingParts ??= [firstThinking];
        thinkingParts.push(block.thinking);
      }
    } else if (
      type === "toolCall" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      calls ??= [];
      calls.push({
        id: block.id,
        name: block.name,
        arguments: isRecord(block.arguments) ? block.arguments : {},
        ...(typeof block.namespace === "string" && block.namespace.length > 0
          ? { namespace: block.namespace }
          : {}),
        ...(typeof block.argumentsError === "string" && block.argumentsError.length > 0
          ? { argumentsError: block.argumentsError }
          : {}),
      });
    }
  }
  return {
    partialText: textParts !== undefined ? textParts.join("\n") : (firstText ?? ""),
    partialThinking:
      thinkingParts !== undefined ? thinkingParts.join("\n\n") : (firstThinking ?? ""),
    partialToolCalls: calls ?? [],
  };
}

function parseLive(raw: unknown): ParsedConversationLive {
  if (typeof raw === "object" && raw !== null) {
    const cached = liveDocCache.get(raw);
    if (cached !== undefined) return cached;
  }
  const doc = parseLiveDocPayload(raw);
  const parsed: ParsedConversationLive = !doc
    ? EMPTY_LIVE
    : (() => {
        const partial = extractPartialContent(doc.generation?.message?.content);
        return {
          busy: doc.run !== undefined,
          turns: doc.run?.turns ?? 0,
          ...(doc.generation?.attempt === undefined ? {} : { attempt: doc.generation.attempt }),
          partialText: partial.partialText,
          partialThinking: partial.partialThinking,
          partialToolCalls: partial.partialToolCalls,
          activeTools: doc.tools ?? [],
          nestedTools: doc.nestedTools ?? [],
          compacting: (doc.compactions?.length ?? 0) > 0,
          ...(doc.generation?.retry === undefined
            ? {}
            : {
                retryError: doc.generation.retry.error,
                ...(doc.generation.retry.at === undefined
                  ? {}
                  : { retryAt: doc.generation.retry.at }),
              }),
          ...(doc.generation?.deferred?.pollAt === undefined
            ? {}
            : { deferredPollAt: doc.generation.deferred.pollAt }),
          ...(doc.runFailure === undefined
            ? {}
            : {
                runFailure: {
                  reason: doc.runFailure.reason,
                  ...(doc.runFailure.detail === undefined ? {} : { detail: doc.runFailure.detail }),
                },
              }),
        };
      })();
  if (typeof raw === "object" && raw !== null) liveDocCache.set(raw, parsed);
  return parsed;
}

function parseQueuedInputs(raw: unknown): readonly QueuedConversationInput[] {
  if (typeof raw === "object" && raw !== null) {
    const cached = queuedDocCache.get(raw);
    if (cached !== undefined) return cached;
  }
  const doc = parseSubmissionQueuePayload(raw);
  let queued: readonly QueuedConversationInput[];
  if (!doc?.items || doc.items.length === 0) {
    queued = EMPTY_QUEUED;
  } else {
    const list: QueuedConversationInput[] = [];
    for (const item of doc.items) {
      if (item.mode === "write") continue;
      list.push({
        id: item.id,
        mode: item.mode,
        text: extractContentText(item.content),
        ...(item.entry?.kind === undefined ? {} : { entryKind: item.entry.kind }),
      });
    }
    queued = list.length === 0 ? EMPTY_QUEUED : list;
  }
  if (typeof raw === "object" && raw !== null) queuedDocCache.set(raw, queued);
  return queued;
}

function parseAgent(raw: unknown): ParsedConversationAgent {
  if (typeof raw === "object" && raw !== null) {
    const cached = agentDocCache.get(raw);
    if (cached !== undefined) return cached;
  }
  const doc = parseAgentDocPayload(raw);
  const parsed: ParsedConversationAgent = !doc
    ? EMPTY_AGENT
    : {
        ...(doc.model === undefined
          ? {}
          : {
              model: {
                provider: doc.model.provider,
                modelId: doc.model.modelId,
                ...(doc.thinkingLevel === undefined ? {} : { thinkingLevel: doc.thinkingLevel }),
              },
              modelLabel: `${doc.model.provider}/${doc.model.modelId}`,
            }),
        ...(doc.thinkingLevel === undefined ? {} : { thinkingLevel: doc.thinkingLevel }),
        ...(doc.cwd === undefined ? {} : { cwd: doc.cwd }),
      };
  if (typeof raw === "object" && raw !== null) agentDocCache.set(raw, parsed);
  return parsed;
}

function parseUsage(raw: unknown): ConversationUsageSummary | undefined {
  if (typeof raw === "object" && raw !== null) {
    const cached = usageDocCache.get(raw);
    if (cached !== undefined) return cached ?? undefined;
  }
  const usage = summarizeUsageState(parseUsageDocPayload(raw));
  if (typeof raw === "object" && raw !== null) usageDocCache.set(raw, usage ?? null);
  return usage;
}

export function parseConversationView(
  view: ConversationViewPayload | undefined,
): ParsedConversationView {
  if (view === undefined) return EMPTY_PARSED_VIEW;
  const cached = viewCache.get(view);
  if (cached !== undefined) return cached;
  const docs = view.docs;
  const usage = parseUsage(docs["pi.usage"]);
  const parsed: ParsedConversationView = {
    live: parseLive(docs["pi.live"]),
    queuedInputs: parseQueuedInputs(docs["pi.inbox"]),
    agent: parseAgent(docs["pi.agent"]),
    ...(usage === undefined ? {} : { usage }),
  };
  viewCache.set(view, parsed);
  return parsed;
}
