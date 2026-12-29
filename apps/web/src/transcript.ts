import type { ReplyEnd } from "@eevee/genui";
import {
  type CompactionSummary,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  GENUI_CHECK_ENTRY_KIND,
  isCompactionEntry,
  isFramingEntry,
  type LiveState,
  messageTotalTokens,
  type NoticeData,
  parseCompaction,
  parseNoticeData,
  parseRouterMessageData,
  parseTaskNotification,
  QuestionId,
  REPLY_RECOVERY_ENTRY_KIND,
  ROUTER_MESSAGE_ENTRY_KIND,
  type RouterInputData,
  type RouterQuestion,
  routerGeneration,
  routerInputData,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskNotification,
  type TicketId,
  type ToolDiagnostic,
  type ToolSlot,
  toolResultDiagnostics,
  toolResultOutputText,
  type WorkerId,
} from "@eevee/protocol";
import { groupChatWork } from "./chat-work.ts";
import { localDate } from "./conversation-date-core.ts";
import { inputProse, type UserReference } from "./message-references.ts";
import { isConversationBlobUrl } from "./preview.ts";
import type { Annotation } from "./quote.ts";
import { settledTps } from "./tps.ts";
import { asRecord, cleanOutput, nestedSteps } from "./transcript-tools.ts";

const REPLY_ENDS: Readonly<Record<string, ReplyEnd>> = {
  aborted: "stopped",
  length: "cut-off",
  error: "cut-off",
};

export type ToolStep = {
  key: string;
  entryKey?: string;
  name: string;
  args?: Record<string, unknown>;
  runsCode?: boolean;
  output: string;
  images?: TranscriptImages;
  details?: unknown;
  children?: ToolStep[];
  status:
    | "preparing"
    | "pending"
    | "running"
    | "sleeping"
    | "waiting"
    | "done"
    | "failed"
    | "unpaired";
  at?: number;
  durationMs?: number;
  diagnostics?: readonly ToolDiagnostic[];
};

export type ThoughtStep = {
  key: string;
  thinking: string;
  at?: number;
};

export type WorkedStep = ToolStep | ThoughtStep;

export function isThoughtStep(step: WorkedStep): step is ThoughtStep {
  return "thinking" in step;
}

export function isToolStep(step: WorkedStep): step is ToolStep {
  return !isThoughtStep(step);
}

export function toolAnchor(step?: WorkedStep) {
  if (step && isToolStep(step) && step.entryKey) return `tool:${step.entryKey}:${step.key}`;
  return;
}

export type Worked = {
  kind: "worked";
  key: string;
  steps: WorkedStep[];
  live: boolean;
  autoOpen: boolean;
  liveThinking?: string;
  thinkingSources?: readonly TicketSource[];
  startedAt?: number;
  durationMs?: number;
};

export type TicketSource = { ticketId: TicketId; title?: string };

export type ModelAttempt = {
  entryId: number;
  at?: number;
  text: string;
  partial?: string;
};

export type Prose = {
  markEntryId?: number;
  kind: "user" | "assistant" | "notice" | "error";
  key: string;
  text: string;
  at?: number;
  byTaskId?: number;
  failedAttempt?: boolean;
  resolved?: boolean;
  attempts?: readonly ModelAttempt[];
  images?: TranscriptImages;
  references?: UserReference[];
  annotations?: Annotation[];
  streaming?: boolean;
  generation?: string;
  model?: string;
  durationMs?: number;
  questionId?: QuestionId;
  task?: TaskNotification;
  from?: "router" | WorkerId;
  sources?: readonly TicketSource[];
  thinking?: string;
  thinkingActive?: boolean;
  interim?: boolean;
  speed?: number;
  tokens?: number;
  completion?: "length" | "aborted" | "empty";
  /** How the reply this text belongs to ended, unless it was finished. */
  end?: ReplyEnd;
};

type Compaction = CompactionSummary & {
  kind: "compaction";
  key: string;
  entryId: number;
  delta?: number;
};
type DateAnchor = { kind: "date"; key: string; date: string; weekday?: string };
type GenuiCheck = { kind: "genui-check"; key: string; text: string; blocks: number };
export type TranscriptImages = readonly {
  readonly mimeType: string;
  readonly data?: string;
  readonly blobUrl?: string;
}[];

function messageImages(content: unknown): TranscriptImages {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part): TranscriptImages => {
    const { type, mimeType, data, blobUrl } = asRecord(part);
    if (type !== "image" || typeof mimeType !== "string") return [];
    if (typeof data === "string") return [{ mimeType, data }];
    return typeof blobUrl === "string" && isConversationBlobUrl(blobUrl)
      ? [{ mimeType, blobUrl }]
      : [];
  });
}

export type QuestionRow = {
  kind: "question";
  key: string;
  item: RouterQuestion;
  text: string;
  toolAnchor?: string;
};
export type HistoryGap = { kind: "gap"; key: string; after: number; before: number };
export type TranscriptItem =
  Worked | Prose | Compaction | DateAnchor | GenuiCheck | QuestionRow | HistoryGap;
type ResultMatch = {
  entry: EntryRecordPayload;
  message: EntryModelMessagePayload;
};

export function toolCallStep(
  call: Pick<ToolStep, "key" | "entryKey" | "name" | "args" | "at">,
  found?: ResultMatch,
  pending: ToolStep["status"] = "unpaired",
  slot?: ToolSlot,
  nestedTools?: LiveState["nestedTools"],
): ToolStep {
  const result = found?.message;
  const images = messageImages(result?.content);
  const diagnostics = found ? toolResultDiagnostics(found.entry) : slot?.diagnostics;
  const liveStatus = slot?.status === "done" ? "unpaired" : (slot?.status ?? pending);
  const durationMs =
    result?.durationMs ??
    (call.at !== undefined && result?.timestamp !== undefined && result.timestamp >= call.at
      ? result.timestamp - call.at
      : undefined);
  return {
    ...call,
    status: result ? (result.isError ? "failed" : "done") : liveStatus,
    output: found
      ? toolResultOutputText(found.entry, found.message)
      : cleanOutput(slot?.output ?? ""),
    ...(images.length && { images }),
    details: result ? result.details : slot?.details,
    ...(diagnostics?.length ? { diagnostics } : {}),
    ...(call.name === "codemode"
      ? {
          runsCode: typeof call.args?.code === "string",
          children: nestedSteps(call.key, result?.details, nestedTools),
        }
      : {}),
    at: result?.timestamp ?? call.at,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

type FlatMessage = {
  input?: RouterInputData;
  entry: EntryRecordPayload;
  markEntryId?: number;
  message: EntryModelMessagePayload;
  key: string;
  kind: string;
  notice: boolean;
  compaction: boolean;
  first: boolean;
  data: unknown;
};

const isResultRole = (role: string) => role === "toolResult";

type LoopState = {
  results: Map<string, ResultMatch>;
  resultEntriesById: Map<number, ResultMatch>;
  pairedResults: Set<string>;
  resolvedTaskIds?: ReadonlySet<number>;
  openWork?: Worked;
  prefixUsed?: ReadonlySet<string>;
  turnStartedAt?: number;
  lastActivityAt?: number;
  lastDate?: string;
};

function noticeSources(notice?: NoticeData): readonly TicketSource[] {
  if (notice?.type === "ticket_message") {
    const sources: TicketSource[] = [{ ticketId: notice.ticketId }];
    for (const { ticketId, title } of notice.replies ?? []) {
      if (!sources.some((source) => source.ticketId === ticketId))
        sources.push({ ticketId, title });
    }
    return sources;
  }
  if (notice?.type !== "worker_replies") return [];
  return notice.replies.map(({ ticketId, title }) => ({ ticketId, title }));
}

export function streamingThought(thinking: string, thinkingActive: boolean): Prose {
  return {
    kind: "assistant",
    key: "streaming",
    text: "",
    streaming: true,
    thinking,
    thinkingActive,
  };
}

function reduceMessagesSlice(messages: readonly FlatMessage[], state: LoopState, live?: LiveState) {
  const tools = live?.tools ?? [];
  const nestedTools = live?.nestedTools ?? [];
  const generationContent = live?.generation?.message?.content;
  const partialText = extractContentText(generationContent);
  const partialThinkingText = extractContentThinking(generationContent);
  const partialToolCalls = extractContentToolCalls(generationContent);
  const active = tools.length
    ? new Map(tools.map((slot: ToolSlot) => [slot.callId, slot]))
    : undefined;
  let group = state.openWork && { ...state.openWork };
  const items: TranscriptItem[] = group ? [group] : [];
  let pendingNote: ThoughtStep | undefined;
  let turnStartedAt = state.turnStartedAt;
  let lastActivityAt = state.lastActivityAt;
  let lastDate = state.lastDate;
  let workEndedAt: number | undefined;
  const used = new Set<string>();
  const cursor = { msgIdx: 0, itemCount: 0, turnStartedAt, lastActivityAt, lastDate };

  function pushDateDivider(timestamp: number | undefined) {
    if (timestamp === undefined) return;
    const date = localDate(new Date(timestamp));
    if (lastDate !== undefined && date !== lastDate)
      items.push({ kind: "date", key: `date:${date}`, date });
    lastDate = date;
  }
  let openGroup: (typeof cursor & { addedIds: string[] }) | undefined;

  function appendStep(step: ToolStep, startedAt?: number, callId?: string) {
    if (!group) {
      if (!live) openGroup = { ...cursor, addedIds: [] };
      group = {
        kind: "worked",
        key: `worked:${step.key}`,
        steps: [],
        live: false,
        autoOpen: true,
        startedAt: turnStartedAt ?? startedAt ?? step.at,
      };
      items.push(group);
    }
    if (callId !== undefined && !used.has(callId)) {
      used.add(callId);
      openGroup?.addedIds.push(callId);
    }
    if (pendingNote) {
      group.steps.push(pendingNote);
      pendingNote = undefined;
    }
    group.steps.push(step);
    if (step.at !== undefined) workEndedAt = Math.max(workEndedAt ?? step.at, step.at);
  }

  function finishGroup(hasReply: boolean, running = false) {
    if (!group) return;
    group.live = running;
    group.autoOpen =
      running ||
      !hasReply ||
      group.steps.some(
        (step) => isToolStep(step) && (step.status === "failed" || step.status === "waiting"),
      );
    if (group.startedAt !== undefined && workEndedAt !== undefined) {
      group.durationMs = Math.max(0, workEndedAt - group.startedAt);
    }
    group = undefined;
    workEndedAt = undefined;
    openGroup = undefined;
  }

  function addCall(
    id: string,
    name: string,
    args?: Record<string, unknown>,
    { at, entryKey, preparing }: { at?: number; entryKey?: string; preparing?: boolean } = {},
  ) {
    if (used.has(id) || state.prefixUsed?.has(id)) return;
    const slot = active?.get(id);
    const found =
      (slot?.entry === undefined ? undefined : state.resultEntriesById.get(Number(slot.entry))) ??
      state.results.get(id);
    appendStep(
      toolCallStep(
        { key: id, ...(entryKey && { entryKey }), name, args, at },
        found,
        preparing ? "preparing" : "unpaired",
        slot,
        nestedTools,
      ),
      at,
      id,
    );
  }

  for (let i = 0; i < messages.length; i++) {
    const entry = messages[i];
    if (!entry) continue;
    const { message, key, kind, notice, compaction, first, data } = entry;
    cursor.msgIdx = i;
    cursor.itemCount = items.length;
    cursor.turnStartedAt = turnStartedAt;
    cursor.lastActivityAt = lastActivityAt;
    cursor.lastDate = lastDate;

    const text = entry.input?.text ?? extractContentText(message.content);
    const at = message.timestamp;
    if (kind === GENUI_CHECK_ENTRY_KIND) {
      if (!first || !text.trim()) continue;
      finishGroup(false);
      const { blocks } = asRecord(data);
      items.push({
        kind: "genui-check",
        key,
        text,
        blocks: typeof blocks === "number" ? blocks : 1,
      });
    } else if (compaction) {
      if (!first) continue;
      finishGroup(false);
      const { tokensBefore, tokensAfter } = asRecord(data);
      items.push({
        kind: "compaction",
        key,
        entryId: entry.entry.id,
        ...parseCompaction(text),
        delta:
          typeof tokensBefore === "number" && typeof tokensAfter === "number"
            ? tokensBefore - tokensAfter
            : undefined,
      });
    } else if (kind === ROUTER_MESSAGE_ENTRY_KIND) {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      const routed = parseRouterMessageData(data);
      const body = routed?.text ?? text;
      const assignment = routed?.assignment;
      if (body.trim() || assignment) {
        items.push({
          kind: "notice",
          key,
          text: body,
          from: "router",
          ...(assignment && {
            references: [{ kind: "ticket", label: assignment.title, detail: assignment.ticketId }],
          }),
          ...(at !== undefined ? { at } : {}),
        });
      }
    } else if (notice) {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      const task = kind === TASK_NOTIFICATION_ENTRY_KIND ? parseTaskNotification(data) : undefined;
      if (task) {
        items.push({
          kind: "notice",
          key,
          text: task.command,
          task,
          ...(at !== undefined ? { at } : {}),
        });
      } else if (text.trim()) {
        const raw = asRecord(data);
        const noticeData = kind === "eevee.notice" ? parseNoticeData(data) : undefined;
        const sources = noticeSources(noticeData);
        const questionId =
          raw.type === "question_answered" && QuestionId.is(raw.questionId)
            ? raw.questionId
            : undefined;
        if (noticeData?.type === "ticket_message" && !noticeData.replies?.length) {
          items.push({
            kind: "notice",
            key,
            from: noticeData.workerId,
            text: noticeData.body,
            sources,
            ...(at !== undefined ? { at } : {}),
          });
        } else {
          items.push({
            kind: "notice",
            key,
            text,
            ...(at !== undefined ? { at } : {}),
            ...(questionId ? { questionId } : {}),
            ...(sources.length ? { sources } : {}),
          });
        }
      } else if (asRecord(data).type === "question_answered") {
        const questionId = asRecord(data).questionId;
        if (QuestionId.is(questionId))
          items.push({
            kind: "notice",
            key,
            text,
            questionId,
            ...(at !== undefined ? { at } : {}),
          });
      }
    } else if (message.role === "user") {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      const images = entry.input ? [] : messageImages(message.content);
      if (entry.input || text.trim() || images.length) {
        if (first && (entry.input || kind === "pi.user")) pushDateDivider(at);
        items.push({
          kind: "user",
          key,
          ...(entry.input ? inputProse(entry.input) : { text }),
          ...(entry.markEntryId && { markEntryId: entry.markEntryId }),
          ...(at !== undefined ? { at } : {}),
          ...(images.length ? { images } : {}),
        });
      }
    } else if (message.role === "assistant") {
      const calls = extractContentToolCalls(message.content);
      const thinking = extractContentThinking(message.content).trim();
      const completion =
        message.stopReason === "length" || message.stopReason === "aborted"
          ? message.stopReason
          : !text.trim() &&
              !calls.length &&
              !message.errorMessage &&
              message.stopReason !== "error" &&
              message.stopReason !== "toolUse"
            ? "empty"
            : undefined;
      const end = REPLY_ENDS[message.stopReason ?? ""];
      const failed = message.stopReason === "error" || Boolean(message.errorMessage);
      if (
        first &&
        kind === "pi.assistant" &&
        !failed &&
        message.stopReason !== "aborted" &&
        text.trim()
      )
        pushDateDivider(at);
      const byTaskId = entry.entry.byTaskId;
      if (calls.length) {
        if (text.trim()) {
          finishGroup(true);
          items.push({
            kind: "assistant",
            key,
            text: text.trim(),
            ...(thinking ? { thinking } : {}),
            ...(completion ? { completion } : { interim: true }),
            ...(end && { end }),
            ...(at !== undefined ? { at } : {}),
            ...(byTaskId !== undefined ? { byTaskId } : {}),
            ...(failed ? { failedAttempt: true } : {}),
          });
          turnStartedAt = at ?? turnStartedAt;
        } else if (thinking && !failed)
          pendingNote = {
            key: `thought:${key}`,
            thinking,
            ...(at !== undefined ? { at } : {}),
          };
        if (completion && !text.trim()) {
          finishGroup(false);
          items.push({
            kind: "assistant",
            key,
            text: "",
            completion,
            ...(at !== undefined ? { at } : {}),
            ...(byTaskId !== undefined ? { byTaskId } : {}),
          });
        }
      } else if (text.trim() || thinking || completion) {
        finishGroup(!!text.trim() && !message.errorMessage);
        const rawModel = asRecord(message).model;
        const model = typeof rawModel === "string" ? rawModel : undefined;
        const durationMs =
          message.durationMs ??
          (at !== undefined && lastActivityAt !== undefined && at > lastActivityAt
            ? at - lastActivityAt
            : undefined);
        const speed =
          message.errorMessage || message.stopReason === "aborted"
            ? undefined
            : settledTps(message.usage?.output, message.durationMs);
        const tokens = messageTotalTokens(message.usage);
        items.push({
          kind: "assistant",
          key,
          text,
          ...(entry.markEntryId && text.trim() && { markEntryId: entry.markEntryId }),
          model,
          durationMs,
          ...(completion ? { completion } : {}),
          ...(end && { end }),
          ...(at !== undefined ? { at } : {}),
          ...(thinking ? { thinking } : {}),
          ...(speed === undefined ? {} : { speed }),
          ...(tokens === undefined ? {} : { tokens }),
          ...(byTaskId !== undefined ? { byTaskId } : {}),
          ...(failed ? { failedAttempt: true } : {}),
        });
      }
      if (!failed)
        for (const call of calls)
          addCall(call.id, call.name, call.arguments, { at, entryKey: key });
      if (pendingNote) {
        const note = pendingNote;
        pendingNote = undefined;
        items.push({
          kind: "assistant",
          key: note.key,
          text: "",
          ...(note.thinking ? { thinking: note.thinking } : {}),
          ...(note.at !== undefined ? { at: note.at } : {}),
        });
      }
      if (!calls.length && (text.trim() || completion)) turnStartedAt = undefined;
      lastActivityAt = at ?? lastActivityAt;
    } else if (isResultRole(message.role)) {
      if (
        !message.toolCallId ||
        (!state.pairedResults.has(message.toolCallId) &&
          !partialToolCalls.some((call) => call.id === message.toolCallId))
      ) {
        const images = messageImages(message.content);
        const diagnostics = toolResultDiagnostics(entry.entry);
        appendStep(
          {
            key: message.toolCallId ?? key,
            entryKey: key,
            name: message.toolName ?? "Tool",
            output: toolResultOutputText(entry.entry, message),
            ...(images.length ? { images } : {}),
            details: message.details,
            ...(diagnostics.length ? { diagnostics } : {}),
            ...(message.durationMs !== undefined ? { durationMs: message.durationMs } : {}),
            ...(message.toolName === "codemode" && message.toolCallId
              ? {
                  runsCode: Array.isArray(asRecord(message.details).calls),
                  children: nestedSteps(message.toolCallId, message.details, nestedTools),
                }
              : {}),
            status: message.isError ? "failed" : "done",
            at,
          },
          undefined,
          message.toolCallId || undefined,
        );
      }
      lastActivityAt = at ?? lastActivityAt;
    }
    if (message.errorMessage || message.stopReason === "error") {
      finishGroup(false);
      const byTaskId = entry.entry.byTaskId;
      const resolved = byTaskId !== undefined && state.resolvedTaskIds?.has(byTaskId);
      const error = message.errorMessage ?? "";
      items.push({
        kind: "error",
        key: `error:${key}`,
        text: error,
        attempts: [
          {
            entryId: entry.entry.id,
            text: error,
            ...(at !== undefined && { at }),
            ...(text && { partial: text }),
          },
        ],
        ...(byTaskId !== undefined ? { byTaskId } : {}),
        ...(resolved ? { resolved: true } : {}),
        ...(at !== undefined ? { at } : {}),
      });
    }
  }

  const capturedOpenGroup = openGroup;

  const partialThinking = partialThinkingText.trim() ? partialThinkingText : undefined;
  if (partialText.trim()) {
    finishGroup(true);
    pushDateDivider(live?.generation?.message?.timestamp);
    items.push({
      kind: "assistant",
      key: "streaming",
      text: partialText,
      streaming: true,
      ...(live?.run &&
        live.generation && {
          generation: routerGeneration(live.run.taskId, live.generation.attempt),
        }),
      ...(partialThinking ? { thinking: partialThinking } : {}),
    });
  } else if (live && partialThinking) {
    if (group) group.liveThinking = partialThinking;
    else
      items.push(
        streamingThought(
          partialThinking,
          live.run !== undefined && !partialToolCalls.length && !tools.length,
        ),
      );
  }
  for (const call of partialToolCalls)
    addCall(call.id, call.name, call.arguments, { preparing: true });
  for (const slot of tools) addCall(slot.callId, slot.name);
  finishGroup(
    false,
    Boolean(live?.run !== undefined || tools.some((slot) => slot.status !== "done")),
  );

  return {
    items,
    capturedOpenGroup,
    used,
    endTurnStartedAt: turnStartedAt,
    endLastActivityAt: lastActivityAt,
    endLastDate: lastDate,
  };
}

export type SettledTranscript = {
  messages: readonly FlatMessage[];
  finalItems: readonly TranscriptItem[];
  prefixItems: readonly TranscriptItem[];
  tailMessages: readonly FlatMessage[];
  results: Map<string, ResultMatch>;
  resultEntriesById: Map<number, ResultMatch>;
  pairedResults: Set<string>;
  prefixUsed: ReadonlySet<string>;
  tailTurnStartedAt?: number;
  tailLastActivityAt?: number;
  tailLastDate?: string;
  prefixUnpairedCallIds: Set<string>;
  prefixCodemodeIds: Set<string>;
  prefixUnpairedResultIds: Set<string>;
  resolvedTaskIds: ReadonlySet<number>;
};

export function latestRouterContinueKey(
  settled: SettledTranscript,
  live?: LiveState,
): string | undefined {
  if (live?.run !== undefined) return undefined;
  const failure = live?.runFailure?.reason;
  if (failure && failure !== "aborted") return undefined;

  const current = settled.messages.findLastIndex(
    ({ kind, message, notice, compaction }) =>
      !notice &&
      !compaction &&
      !isFramingEntry({ kind }) &&
      (message.role === "user" || message.role === "assistant"),
  );
  const latest = settled.messages[current];
  if (latest?.message.role !== "assistant") return undefined;
  const { stopReason, errorMessage } = latest.message;
  return (stopReason === "length" || stopReason === "aborted") && !errorMessage
    ? latest.key
    : undefined;
}

export function reduceSettledTranscript(entries: readonly EntryRecordPayload[]): SettledTranscript {
  const messages: FlatMessage[] = [];
  const results = new Map<string, ResultMatch>();
  const resultEntriesById = new Map<number, ResultMatch>();
  const pairedResults = new Set<string>();

  for (const entry of entries) {
    if (entry.kind === REPLY_RECOVERY_ENTRY_KIND) continue;
    const notice = entry.kind === "eevee.notice" || entry.kind === TASK_NOTIFICATION_ENTRY_KIND;
    const compaction = isCompactionEntry(entry);
    const input = routerInputData(entry);
    const list: readonly EntryModelMessagePayload[] = input
      ? [{ role: "user", timestamp: entry.model?.[0]?.timestamp }]
      : entry.model?.length
        ? entry.model
        : [{ role: "" }];
    for (let index = 0; index < list.length; index++) {
      const message = list[index];
      if (!message) continue;
      messages.push({
        entry,
        input,
        message,
        key: `${entry.id}:${index}`,
        markEntryId:
          list.length === 1 &&
          Number.isSafeInteger(entry.id) &&
          entry.id > 0 &&
          !message.isError &&
          !message.errorMessage &&
          (!message.stopReason || message.stopReason === "stop") &&
          (((input || entry.kind === "pi.user") && message.role === "user") ||
            (entry.kind === "pi.assistant" && message.role === "assistant"))
            ? entry.id
            : undefined,
        kind: entry.kind,
        notice,
        compaction,
        first: index === 0,
        data: entry.data,
      });
      if (!notice) {
        if (isResultRole(message.role) && message.toolCallId) {
          const match = { entry, message };
          results.set(message.toolCallId, match);
          resultEntriesById.set(entry.id, match);
        } else if (message.role === "assistant") {
          for (const call of extractContentToolCalls(message.content)) {
            pairedResults.add(call.id);
          }
        }
      }
    }
  }

  const resolvedTaskIds = recoveredByTools(messages);
  const { items, capturedOpenGroup, used, endTurnStartedAt, endLastActivityAt, endLastDate } =
    reduceMessagesSlice(messages, {
      results,
      resultEntriesById,
      pairedResults,
      resolvedTaskIds,
    });
  if (capturedOpenGroup) {
    for (const id of capturedOpenGroup.addedIds) used.delete(id);
  }
  const prefixItems = capturedOpenGroup ? items.slice(0, capturedOpenGroup.itemCount) : items;
  const tailMessages = capturedOpenGroup ? messages.slice(capturedOpenGroup.msgIdx) : [];
  const prefixMsgEnd = capturedOpenGroup ? capturedOpenGroup.msgIdx : messages.length;

  const prefixUnpairedCallIds = new Set<string>();
  const prefixCodemodeIds = new Set<string>();
  for (const item of prefixItems) {
    if (item.kind !== "worked") continue;
    for (const step of item.steps) {
      if (isThoughtStep(step)) continue;
      if (step.status === "unpaired") prefixUnpairedCallIds.add(step.key);
      if (step.name === "codemode") prefixCodemodeIds.add(step.key);
    }
  }
  const prefixUnpairedResultIds = new Set<string>();
  for (let i = 0; i < prefixMsgEnd; i++) {
    const entry = messages[i];
    if (
      entry &&
      !entry.notice &&
      isResultRole(entry.message.role) &&
      entry.message.toolCallId &&
      !pairedResults.has(entry.message.toolCallId)
    ) {
      prefixUnpairedResultIds.add(entry.message.toolCallId);
    }
  }

  return {
    messages,
    finalItems: items,
    prefixItems,
    tailMessages,
    results,
    resultEntriesById,
    pairedResults,
    prefixUsed: used,
    tailTurnStartedAt: capturedOpenGroup ? capturedOpenGroup.turnStartedAt : endTurnStartedAt,
    tailLastActivityAt: capturedOpenGroup ? capturedOpenGroup.lastActivityAt : endLastActivityAt,
    tailLastDate: capturedOpenGroup ? capturedOpenGroup.lastDate : endLastDate,
    prefixUnpairedCallIds,
    prefixCodemodeIds,
    prefixUnpairedResultIds,
    resolvedTaskIds,
  };
}

function recoveredByTools(messages: readonly FlatMessage[]): Set<number> {
  const pending = new Set<number>();
  const resolved = new Set<number>();
  for (const { entry, message, compaction, notice } of messages) {
    if (notice || (!compaction && message.role === "user" && !isFramingEntry(entry)))
      pending.clear();
    if (message.role !== "assistant") continue;
    if (message.stopReason === "error" || message.errorMessage) {
      if (entry.byTaskId !== undefined) pending.add(entry.byTaskId);
    } else {
      if (message.stopReason === "toolUse") for (const id of pending) resolved.add(id);
      pending.clear();
    }
  }
  return resolved;
}

const NO_TAIL: readonly TranscriptItem[] = [];

export function splitLiveTranscript(
  settled: SettledTranscript,
  live?: LiveState,
): { prefix: readonly TranscriptItem[]; tail: readonly TranscriptItem[] } {
  const tools = live?.tools ?? [];
  const nestedTools = live?.nestedTools ?? [];
  const generationContent = live?.generation?.message?.content;
  const partialText = extractContentText(generationContent);
  const partialThinking = extractContentThinking(generationContent);
  const partialToolCalls = extractContentToolCalls(generationContent);
  if (
    !live ||
    (live.run === undefined &&
      !partialText &&
      !partialThinking &&
      !partialToolCalls.length &&
      !tools.length &&
      !nestedTools.length)
  ) {
    return { prefix: settled.finalItems, tail: NO_TAIL };
  }

  const touchesPrefix =
    (settled.prefixUnpairedCallIds.size > 0 &&
      tools.some((slot) => settled.prefixUnpairedCallIds.has(slot.callId))) ||
    (settled.prefixCodemodeIds.size > 0 &&
      nestedTools.some((slot) => settled.prefixCodemodeIds.has(slot.parentCallId))) ||
    (settled.prefixUnpairedResultIds.size > 0 &&
      partialToolCalls.some((call) => settled.prefixUnpairedResultIds.has(call.id)));

  const last = settled.finalItems.at(-1);
  const openWork =
    !tools.length &&
    !nestedTools.length &&
    !partialToolCalls.length &&
    last?.kind === "worked" &&
    settled.finalItems.length === settled.prefixItems.length + 1
      ? last
      : undefined;
  const messages = touchesPrefix ? settled.messages : settled.tailMessages;
  const { items } = reduceMessagesSlice(
    openWork ? [] : messages,
    {
      openWork,
      results: settled.results,
      resultEntriesById: settled.resultEntriesById,
      pairedResults: settled.pairedResults,
      resolvedTaskIds: settled.resolvedTaskIds,
      ...(!touchesPrefix && {
        prefixUsed: settled.prefixUsed,
        turnStartedAt: settled.tailTurnStartedAt,
        lastActivityAt: settled.tailLastActivityAt,
        lastDate: settled.tailLastDate,
      }),
    },
    live,
  );
  return { prefix: touchesPrefix ? NO_TAIL : settled.prefixItems, tail: items };
}

export function reduceTranscript(entries: readonly EntryRecordPayload[], live?: LiveState) {
  const { prefix, tail } = splitLiveTranscript(reduceSettledTranscript(entries), live);
  return tail.length ? [...prefix, ...tail] : prefix;
}

export type Turn = {
  id: number;
  /** Undefined when the turn began before the loaded history. */
  asked: boolean | undefined;
  ended: boolean;
  /** The stopped or truncated reply that ended it. */
  endedBy?: string;
  sources: readonly TicketSource[];
};

export function startTurn(): Turn {
  return { id: 0, asked: undefined, ended: false, sources: [] };
}

function nextTurn(turn: Turn, item: TranscriptItem): Turn {
  const fresh = { ...startTurn(), id: turn.id + 1 };
  switch (item.kind) {
    case "gap":
      return fresh;
    case "user":
      return { ...(turn.ended ? fresh : turn), asked: true };
    case "notice": {
      const open = turn.ended ? fresh : turn;
      const sources = [...open.sources];
      for (const source of item.sources ?? [])
        if (!sources.some(({ ticketId }) => ticketId === source.ticketId)) sources.push(source);
      return { ...open, asked: open.asked ?? false, sources };
    }
    case "worked": {
      const steps = item.steps.filter(isToolStep);
      // A stopped reply's own calls follow it. Any others are new work, as after a retry.
      const own = !!turn.endedBy && steps.every(({ entryKey }) => entryKey === turn.endedBy);
      return {
        ...turn,
        ended:
          (turn.ended && own) ||
          steps.some(({ name, status }) => name === "end_turn" && status !== "failed"),
      };
    }
    case "assistant": {
      const endedBy = item.completion && item.key;
      if (item.text.trim()) return { ...turn, sources: [], ended: !item.interim, endedBy };
      return item.completion ? { ...turn, ended: true, endedBy } : turn;
    }
    case "error":
      return { ...turn, ended: true };
    default:
      return turn;
  }
}

export function turnAfter(items: readonly TranscriptItem[], initial = startTurn()): Turn {
  return items.reduce(nextTurn, initial);
}

export function silenceBackgroundCoordination(
  items: readonly TranscriptItem[],
  initial = startTurn(),
  reveal?: string,
): readonly TranscriptItem[] {
  let last = initial;
  const turns = items.map((item) => {
    last = nextTurn(last, item);
    return last;
  });
  const asked = new Set(turns.flatMap((turn) => (turn.asked ? [turn.id] : [])));
  const result: TranscriptItem[] = [];
  const attributed = (reply: Prose, { sources }: Turn): Prose =>
    sources.length ? { ...reply, sources } : reply;
  for (const [index, item] of items.entries()) {
    const before = turns[index - 1] ?? initial;
    const forUser = asked.has((turns[index] ?? initial).id);
    if (item.kind === "notice") {
      if (reveal === item.key) result.push(item);
      continue;
    }
    if (item.kind === "worked") {
      const steps = item.steps.filter((step) => {
        if (reveal !== undefined && toolAnchor(step) === reveal) return true;
        if (forUser)
          return isThoughtStep(step) || step.name !== "end_turn" || step.status === "failed";
        return (
          isToolStep(step) &&
          (step.name === "edit" ||
            step.name === "write" ||
            step.name === "bash" ||
            step.name === "powershell")
        );
      });
      if (steps.some((step) => isToolStep(step)))
        result.push({ ...item, steps, autoOpen: false, liveThinking: undefined });
      if (item.liveThinking)
        result.push(attributed(streamingThought(item.liveThinking, item.live), before));
      continue;
    }
    if (!forUser && item.kind === "assistant" && !item.text.trim() && !item.streaming) continue;
    result.push(
      item.kind === "assistant" && (item.text.trim() || item.streaming)
        ? attributed(item, before)
        : item,
    );
  }
  return groupChatWork(result);
}

/** A stop between replies leaves no aborted message in the history to show it. */
export function stoppedBetweenReplies(items: readonly TranscriptItem[], live?: LiveState) {
  if (live?.run !== undefined || live?.runFailure?.reason !== "aborted") return false;
  const last = items.findLast((item) => item.kind === "user" || item.kind === "assistant");
  return !(last?.kind === "assistant" && last.completion === "aborted");
}

function isConversationMessage(item: TranscriptItem) {
  if (item.kind === "assistant") return !!item.text.trim() || !!item.streaming;
  return item.kind === "user" || item.kind === "question" || item.kind === "error";
}

/** Rows that frame the conversation without being part of it. */
export const isMarginal = (
  item: TranscriptItem,
): item is Extract<TranscriptItem, { kind: "date" | "gap" | "genui-check" }> =>
  item.kind === "date" || item.kind === "gap" || item.kind === "genui-check";

export function firstReadableKey(items: readonly TranscriptItem[], chat: boolean) {
  return items.find((item) => (chat ? isConversationMessage(item) : !isMarginal(item)))?.key;
}

const GROUP_WINDOW_MS = 3 * 60_000;

export function formatMessageTime(at?: number): string {
  if (at === undefined || !Number.isFinite(at)) return "";
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function messageSpeaker(item: Prose): "You" | "Router" | undefined {
  if (item.kind === "user") return "You";
  const replied = item.kind === "assistant" && !item.streaming && !item.interim;
  return replied && item.text.trim() ? "Router" : undefined;
}

export function isGroupedMessage(
  previous: TranscriptItem | undefined,
  current: TranscriptItem | undefined,
): boolean {
  if (!previous || !current) return false;
  if (
    (previous.kind !== "user" && previous.kind !== "assistant") ||
    previous.kind !== current.kind ||
    current.sources
  ) {
    return false;
  }
  if (previous.at !== undefined && current.at !== undefined) {
    const gap = current.at - previous.at;
    return gap >= 0 && gap <= GROUP_WINDOW_MS;
  }
  return true;
}
