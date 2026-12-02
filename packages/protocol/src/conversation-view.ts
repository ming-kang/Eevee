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
  parseConversationInboxDocPayload,
  parseLiveDocPayload,
  parseUsageDocPayload,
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

function parseLive(raw: unknown): ParsedConversationLive {
  const doc = parseLiveDocPayload(raw);
  if (!doc) return EMPTY_LIVE;

  const partialContent = doc.generation?.message?.content;
  return {
    busy: doc.run !== undefined,
    turns: doc.run?.turns ?? 0,
    ...(doc.generation?.attempt === undefined ? {} : { attempt: doc.generation.attempt }),
    partialText: extractContentText(partialContent),
    partialThinking: extractContentThinking(partialContent),
    partialToolCalls: extractContentToolCalls(partialContent),
    activeTools: doc.tools ?? [],
    nestedTools: doc.nestedTools ?? [],
    compacting: (doc.compactions?.length ?? 0) > 0,
    ...(doc.generation?.retry === undefined
      ? {}
      : {
          retryError: doc.generation.retry.error,
          ...(doc.generation.retry.at === undefined ? {} : { retryAt: doc.generation.retry.at }),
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
}

function parseQueuedInputs(raw: unknown): readonly QueuedConversationInput[] {
  const doc = parseConversationInboxDocPayload(raw);
  if (!doc?.items) return [];
  const queued: QueuedConversationInput[] = [];
  for (const item of doc.items) {
    if (item.mode === "write") continue;
    queued.push({
      id: item.id,
      mode: item.mode,
      text: extractContentText(item.content),
      ...(item.entry?.kind === undefined ? {} : { entryKind: item.entry.kind }),
    });
  }
  return queued;
}

function parseAgent(raw: unknown): ParsedConversationAgent {
  const doc = parseAgentDocPayload(raw);
  if (!doc) return {};
  return {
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
}

export function parseConversationView(
  view: ConversationViewPayload | undefined,
): ParsedConversationView {
  const docs = view?.docs;
  const usage = summarizeUsageState(parseUsageDocPayload(docs?.["pi.usage"]));
  return {
    live: parseLive(docs?.["pi.live"]),
    queuedInputs: parseQueuedInputs(docs?.["pi.inbox"]),
    agent: parseAgent(docs?.["pi.agent"]),
    ...(usage === undefined ? {} : { usage }),
  };
}
