import {
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  type NoticeData,
  type ParsedConversationLive,
  parseNoticeData,
  parseTaskNotification,
  QuestionId,
  REPLY_RECOVERY_ENTRY_KIND,
  ROUTER_RETRY_ENTRY_KIND,
  type RouterQuestion,
  stripRouterInputFraming,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskNotification,
  type TicketId,
  type WorkerId,
} from "@eevee/protocol";
import { parseUserReferences, type UserReference } from "./message-references.ts";
import { isConversationBlobUrl } from "./preview.ts";
import { type Annotation, splitAnnotations } from "./quote.ts";
import { settledTps } from "./tps.ts";
import { asRecord } from "./transcript-tools.ts";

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
  startedAt?: number;
  durationMs?: number;
};

export type TicketSource = { ticketId: TicketId; title?: string };

export type Prose = {
  markEntryId?: number;
  kind: "user" | "assistant" | "notice" | "error";
  key: string;
  text: string;
  at?: number;
  images?: TranscriptImages;
  references?: UserReference[];
  annotations?: Annotation[];
  streaming?: boolean;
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
};

type Compaction = { kind: "compaction"; key: string; text: string; delta?: number };
type DateAnchor = { kind: "date"; key: string; date: string; weekday?: string };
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
export type ReplacedTurn = { kind: "replaced"; key: string; items: readonly TranscriptItem[] };
export type TranscriptItem =
  | Worked
  | Prose
  | Compaction
  | DateAnchor
  | QuestionRow
  | HistoryGap
  | ReplacedTurn;
type Live = Pick<
  ParsedConversationLive,
  "busy" | "partialText" | "partialToolCalls" | "activeTools"
> &
  Partial<Pick<ParsedConversationLive, "partialThinking" | "nestedTools">>;

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences contain control characters.
const ansi = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-_])/g;
export const cleanOutput = (text: string) =>
  text
    .replace(ansi, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^<\/?harness>(?:\n|$)/gm, "")
    .trimEnd();

function nestedSteps(parent: string, details: unknown, live: Live["nestedTools"]): ToolStep[] {
  const record = asRecord(details);
  const children = new Map<string, ToolStep>();
  for (const raw of Array.isArray(record.calls) ? record.calls : []) {
    const { id, name, args, status, error, subject } = asRecord(raw);
    if (typeof id !== "number" || typeof name !== "string") continue;
    const callId = `${parent}/c${id}`;
    let parsed: unknown;
    if (typeof args === "string" && args !== "") {
      try {
        parsed = JSON.parse(args);
      } catch {
        parsed = undefined;
      }
    }
    const parameters = asRecord(parsed);
    const { path } = asRecord(subject);
    if (
      typeof path === "string" &&
      path &&
      (name === "read" || name === "edit" || name === "write")
    ) {
      parameters.path = path;
    }
    children.set(callId, {
      key: callId,
      name,
      args: parameters,
      status: status === "ok" ? "done" : status === "running" ? "running" : "failed",
      output: typeof error === "string" ? cleanOutput(error) : "",
    });
  }
  for (const slot of live ?? []) {
    if (slot.parentCallId !== parent) continue;
    children.set(slot.callId, {
      key: slot.callId,
      name: slot.name,
      args: slot.arguments ?? children.get(slot.callId)?.args,
      status: slot.summary?.isError ? "failed" : slot.status,
      output: cleanOutput(slot.output || slot.summary?.error || ""),
      details: slot.details,
    });
  }
  return [...children.values()];
}

type FlatMessage = {
  markEntryId?: number;
  message: EntryModelMessagePayload;
  key: string;
  kind: string;
  notice: boolean;
  compaction: boolean;
  first: boolean;
  data: unknown;
  replaced?: readonly EntryRecordPayload[];
};

const isResultRole = (role: string) => role === "toolResult";

type LoopState = {
  results: Map<string, EntryModelMessagePayload>;
  pairedResults: Set<string>;
  used: Set<string>;
  turnStartedAt?: number;
  lastActivityAt?: number;
};

function noticeSources(notice?: NoticeData): readonly TicketSource[] {
  if (notice?.type === "ticket_message") return [{ ticketId: notice.ticketId }];
  if (notice?.type !== "ticket_reports") return [];
  return notice.reports.map(({ ticketId, title }) => ({ ticketId, title }));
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

function reduceMessagesSlice(
  messages: readonly FlatMessage[],
  state: LoopState,
  live: Live | undefined,
  trackOpenGroup: boolean,
) {
  const active = live?.activeTools.length
    ? new Map(live.activeTools.map((slot) => [slot.callId, slot]))
    : undefined;
  const items: TranscriptItem[] = [];
  let group: Worked | undefined;
  let pendingNote: ThoughtStep | undefined;
  let turnStartedAt = state.turnStartedAt;
  let lastActivityAt = state.lastActivityAt;
  let workEndedAt: number | undefined;
  let openGroupMsgIdx = -1;
  let openGroupItemCount = 0;
  let openGroupTurnStartedAt: number | undefined;
  let openGroupLastActivityAt: number | undefined;
  let openGroupUsed: Set<string> | undefined;

  let currentMsgIdx = 0;
  let currentMsgItemStart = 0;
  let currentMsgTurnStartedAt: number | undefined;
  let currentMsgLastActivityAt: number | undefined;

  function appendStep(step: ToolStep, startedAt?: number, justAddedId?: string) {
    if (!group) {
      if (trackOpenGroup) {
        openGroupMsgIdx = currentMsgIdx;
        openGroupItemCount = currentMsgItemStart;
        openGroupTurnStartedAt = currentMsgTurnStartedAt;
        openGroupLastActivityAt = currentMsgLastActivityAt;
        openGroupUsed = new Set(state.used);
        if (justAddedId !== undefined) openGroupUsed.delete(justAddedId);
      }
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
    openGroupMsgIdx = -1;
    openGroupUsed = undefined;
  }

  function addCall(
    id: string,
    name: string,
    args?: Record<string, unknown>,
    { at, entryKey, preparing }: { at?: number; entryKey?: string; preparing?: boolean } = {},
  ) {
    if (state.used.has(id)) return;
    state.used.add(id);
    const result = state.results.get(id);
    const slot = active?.get(id);
    const images = messageImages(result?.content);
    appendStep(
      {
        key: id,
        ...(entryKey && { entryKey }),
        name,
        args,
        status: result
          ? result.isError
            ? "failed"
            : "done"
          : (slot?.status ?? (preparing ? "preparing" : "unpaired")),
        output: cleanOutput(result ? extractContentText(result.content) : (slot?.output ?? "")),
        ...(images.length && { images }),
        details: result?.details ?? slot?.details,
        ...(name === "codemode"
          ? {
              runsCode: typeof args?.code === "string",
              children: nestedSteps(id, result?.details, live?.nestedTools),
            }
          : {}),
        at: result?.timestamp ?? at,
        ...(result && at !== undefined && result.timestamp !== undefined && result.timestamp >= at
          ? { durationMs: result.timestamp - at }
          : {}),
      },
      at,
      id,
    );
  }

  for (let i = 0; i < messages.length; i++) {
    const entry = messages[i];
    if (!entry) continue;
    const { message, key, kind, notice, compaction, first, data } = entry;
    currentMsgIdx = i;
    currentMsgItemStart = items.length;
    currentMsgTurnStartedAt = turnStartedAt;
    currentMsgLastActivityAt = lastActivityAt;

    if (entry.replaced) {
      finishGroup(false);
      const previous = items.at(-1);
      const older = previous?.kind === "replaced" ? previous : undefined;
      if (older) items.pop();
      items.push({
        kind: "replaced",
        key: older?.key ?? key,
        items: [
          ...(older?.items ?? []),
          ...reduceSettledTranscript(entry.replaced, new Set()).finalItems,
        ],
      });
      continue;
    }
    const text = extractContentText(message.content);
    const at = message.timestamp;
    if (kind === "eevee.date-anchor") {
      if (!first) continue;
      finishGroup(false);
      const { date, weekday } = asRecord(data);
      const label = typeof date === "string" && date.trim() ? date.trim() : text.trim();
      if (label) {
        items.push({
          kind: "date",
          key,
          date: label,
          ...(typeof weekday === "string" && weekday ? { weekday } : {}),
        });
      }
    } else if (compaction) {
      if (!first) continue;
      finishGroup(false);
      const { tokensBefore, tokensAfter } = asRecord(data);
      items.push({
        kind: "compaction",
        key,
        text: text
          .replace(
            /^[\s\S]*?<summary>\s*(?:<handoff source="eevee">\s*)?|\s*(?:<\/handoff>\s*)?<\/summary>\s*$/g,
            "",
          )
          .trim(),
        delta:
          typeof tokensBefore === "number" && typeof tokensAfter === "number"
            ? tokensBefore - tokensAfter
            : undefined,
      });
    } else if (kind === "eevee.router-message") {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      const parsed = parseUserReferences(stripRouterInputFraming(text));
      if (parsed.text.trim() || parsed.references.length) {
        items.push({
          kind: "notice",
          key,
          text: parsed.text,
          from: "router",
          ...(parsed.references.length ? { references: parsed.references } : {}),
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
        if (noticeData?.type === "ticket_message") {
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
      const images = messageImages(message.content);
      const { body, annotations } = splitAnnotations(text);
      const user = parseUserReferences(body);
      if (user.text.trim() || user.references.length || images.length || annotations.length)
        items.push({
          kind: "user",
          key,
          text: user.text,
          ...(entry.markEntryId && { markEntryId: entry.markEntryId }),
          ...(annotations.length ? { annotations } : {}),
          ...(user.references.length ? { references: user.references } : {}),
          ...(at !== undefined ? { at } : {}),
          ...(images.length ? { images } : {}),
        });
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
      if (calls.length) {
        if (text.trim()) {
          finishGroup(true);
          items.push({
            kind: "assistant",
            key,
            text: text.trim(),
            ...(thinking ? { thinking } : {}),
            interim: true,
            ...(at !== undefined ? { at } : {}),
          });
          turnStartedAt = at ?? turnStartedAt;
        } else if (thinking)
          pendingNote = {
            key: `thought:${key}`,
            thinking,
            ...(at !== undefined ? { at } : {}),
          };
        if (completion)
          items.push({
            kind: "assistant",
            key,
            text: "",
            completion,
            ...(at !== undefined ? { at } : {}),
          });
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
        const tokens = usageTokens(message.usage);
        items.push({
          kind: "assistant",
          key,
          text,
          ...(entry.markEntryId && text.trim() && { markEntryId: entry.markEntryId }),
          model,
          durationMs,
          ...(completion ? { completion } : {}),
          ...(at !== undefined ? { at } : {}),
          ...(thinking ? { thinking } : {}),
          ...(speed === undefined ? {} : { speed }),
          ...(tokens === undefined ? {} : { tokens }),
        });
      }
      for (const call of calls) addCall(call.id, call.name, call.arguments, { at, entryKey: key });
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
          !live?.partialToolCalls.some((call) => call.id === message.toolCallId))
      ) {
        const images = messageImages(message.content);
        appendStep({
          key: message.toolCallId ?? key,
          entryKey: key,
          name: message.toolName ?? "Tool",
          output: cleanOutput(text),
          ...(images.length ? { images } : {}),
          details: message.details,
          ...(message.toolName === "codemode" && message.toolCallId
            ? {
                runsCode: Array.isArray(asRecord(message.details).calls),
                children: nestedSteps(message.toolCallId, message.details, live?.nestedTools),
              }
            : {}),
          status: message.isError ? "failed" : "done",
          at,
        });
        if (message.toolCallId) state.used.add(message.toolCallId);
      }
      lastActivityAt = at ?? lastActivityAt;
    }
    if (message.errorMessage)
      items.push({ kind: "error", key: `error:${key}`, text: message.errorMessage });
  }

  const capturedOpenGroup =
    trackOpenGroup && openGroupMsgIdx >= 0
      ? {
          msgIdx: openGroupMsgIdx,
          itemCount: openGroupItemCount,
          turnStartedAt: openGroupTurnStartedAt,
          lastActivityAt: openGroupLastActivityAt,
          used: openGroupUsed ?? new Set<string>(),
        }
      : undefined;

  const partialThinking = live?.partialThinking?.trim() ? live.partialThinking : undefined;
  if (live?.partialText.trim()) {
    finishGroup(true);
    items.push({
      kind: "assistant",
      key: "streaming",
      text: live.partialText,
      streaming: true,
      ...(partialThinking ? { thinking: partialThinking } : {}),
    });
  } else if (live && partialThinking) {
    if (group) group.liveThinking = partialThinking;
    else
      items.push(
        streamingThought(
          partialThinking,
          live.busy && !live.partialToolCalls.length && !live.activeTools.length,
        ),
      );
  }
  for (const call of live?.partialToolCalls ?? [])
    addCall(call.id, call.name, call.arguments, { preparing: true });
  for (const slot of live?.activeTools ?? []) addCall(slot.callId, slot.name);
  finishGroup(
    false,
    Boolean(live?.busy || live?.activeTools.some((slot) => slot.status !== "done")),
  );

  return {
    items,
    capturedOpenGroup,
    endTurnStartedAt: turnStartedAt,
    endLastActivityAt: lastActivityAt,
  };
}

type SettledTranscript = {
  messages: readonly FlatMessage[];
  finalItems: readonly TranscriptItem[];
  prefixItems: readonly TranscriptItem[];
  tailMessages: readonly FlatMessage[];
  results: Map<string, EntryModelMessagePayload>;
  pairedResults: Set<string>;
  prefixUsed: Set<string>;
  tailTurnStartedAt?: number;
  tailLastActivityAt?: number;
  prefixUnpairedCallIds: Set<string>;
  prefixCodemodeIds: Set<string>;
  prefixUnpairedResultIds: Set<string>;
};

export function latestRouterRetryKey(
  settled: SettledTranscript,
  live: Pick<ParsedConversationLive, "busy" | "runFailure">,
): string | undefined {
  if (live.busy) return undefined;
  const failure = live.runFailure?.reason;
  if (failure && failure !== "aborted" && failure !== "nothing_to_answer" && failure !== "reset")
    return undefined;

  const current = settled.messages.findLastIndex(
    ({ message, notice, compaction }) =>
      !notice && !compaction && (message.role === "user" || message.role === "assistant"),
  );
  const latest = settled.messages[current];
  if (!latest) return undefined;
  const { role, stopReason, errorMessage } = latest.message;
  const offered =
    role === "assistant" &&
    (stopReason === "stop" ||
      stopReason === "length" ||
      stopReason === "aborted" ||
      (stopReason === undefined && !errorMessage));
  if (offered) return latest.key;
  if (failure !== "aborted") return undefined;
  return settled.finalItems.findLast(({ kind }) => kind === "user")?.key;
}

export function retriedEntries(pages: readonly { entries: readonly EntryRecordPayload[] }[]) {
  const hidden = new Set<number>();
  for (const { entries } of pages) {
    for (const entry of entries) {
      if (entry.kind !== ROUTER_RETRY_ENTRY_KIND) continue;
      for (const edit of entry.edits ?? []) {
        const { target } = asRecord(edit);
        if (typeof target === "number") hidden.add(target);
      }
    }
  }
  return hidden;
}

export function reduceSettledTranscript(
  entries: readonly EntryRecordPayload[],
  retried = retriedEntries([{ entries }]),
): SettledTranscript {
  const messages: FlatMessage[] = [];
  const results = new Map<string, FlatMessage["message"]>();
  const pairedResults = new Set<string>();
  let replaced: EntryRecordPayload[] | undefined;

  for (const entry of entries) {
    if (entry.kind === REPLY_RECOVERY_ENTRY_KIND) continue;
    if (entry.kind === "pi.user") {
      replaced = retried.has(entry.id) ? [] : undefined;
      if (replaced)
        messages.push({
          message: { role: "" },
          key: `${entry.id}:0`,
          kind: entry.kind,
          notice: false,
          compaction: false,
          first: true,
          data: undefined,
          replaced,
        });
    }
    if (replaced && retried.has(entry.id)) {
      replaced.push(entry);
      continue;
    }
    const notice = entry.kind === "eevee.notice" || entry.kind === TASK_NOTIFICATION_ENTRY_KIND;
    const compaction = entry.kind === "pi.compaction";
    const list = entry.model?.length ? entry.model : [{ role: "" }];
    for (let index = 0; index < list.length; index++) {
      const message = list[index];
      if (!message) continue;
      messages.push({
        message,
        key: `${entry.id}:${index}`,
        markEntryId:
          list.length === 1 &&
          Number.isSafeInteger(entry.id) &&
          entry.id > 0 &&
          !retried.has(entry.id) &&
          !message.isError &&
          !message.errorMessage &&
          (!message.stopReason || message.stopReason === "stop") &&
          ((entry.kind === "pi.user" && message.role === "user") ||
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
          results.set(message.toolCallId, message);
        } else if (message.role === "assistant") {
          for (const call of extractContentToolCalls(message.content)) {
            pairedResults.add(call.id);
          }
        }
      }
    }
  }

  const used = new Set<string>();
  const { items, capturedOpenGroup, endTurnStartedAt, endLastActivityAt } = reduceMessagesSlice(
    messages,
    { results, pairedResults, used },
    undefined,
    true,
  );

  const prefixItems = capturedOpenGroup ? items.slice(0, capturedOpenGroup.itemCount) : items;
  const tailMessages = capturedOpenGroup ? messages.slice(capturedOpenGroup.msgIdx) : [];
  const prefixUsed = capturedOpenGroup ? capturedOpenGroup.used : used;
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
    pairedResults,
    prefixUsed,
    tailTurnStartedAt: capturedOpenGroup ? capturedOpenGroup.turnStartedAt : endTurnStartedAt,
    tailLastActivityAt: capturedOpenGroup ? capturedOpenGroup.lastActivityAt : endLastActivityAt,
    prefixUnpairedCallIds,
    prefixCodemodeIds,
    prefixUnpairedResultIds,
  };
}

const NO_TAIL: readonly TranscriptItem[] = [];

export function splitLiveTranscript(
  settled: SettledTranscript,
  live?: Live,
): { prefix: readonly TranscriptItem[]; tail: readonly TranscriptItem[] } {
  if (
    !live ||
    (!live.busy &&
      !live.partialText &&
      !live.partialThinking &&
      !live.partialToolCalls.length &&
      !live.activeTools.length &&
      !live.nestedTools?.length)
  ) {
    return { prefix: settled.finalItems, tail: NO_TAIL };
  }

  const touchesPrefix =
    (settled.prefixUnpairedCallIds.size > 0 &&
      live.activeTools.some((slot) => settled.prefixUnpairedCallIds.has(slot.callId))) ||
    (settled.prefixCodemodeIds.size > 0 &&
      (live.nestedTools?.some((slot) => settled.prefixCodemodeIds.has(slot.parentCallId)) ??
        false)) ||
    (settled.prefixUnpairedResultIds.size > 0 &&
      live.partialToolCalls.some((call) => settled.prefixUnpairedResultIds.has(call.id)));

  if (touchesPrefix) {
    return {
      prefix: NO_TAIL,
      tail: reduceMessagesSlice(
        settled.messages,
        {
          results: settled.results,
          pairedResults: settled.pairedResults,
          used: new Set(),
        },
        live,
        false,
      ).items,
    };
  }

  const { items: tailItems } = reduceMessagesSlice(
    settled.tailMessages,
    {
      results: settled.results,
      pairedResults: settled.pairedResults,
      used: new Set(settled.prefixUsed),
      turnStartedAt: settled.tailTurnStartedAt,
      lastActivityAt: settled.tailLastActivityAt,
    },
    live,
    false,
  );
  return { prefix: settled.prefixItems, tail: tailItems };
}

export function reduceTranscript(entries: readonly EntryRecordPayload[], live?: Live) {
  const { prefix, tail } = splitLiveTranscript(reduceSettledTranscript(entries), live);
  return tail.length ? [...prefix, ...tail] : prefix;
}

type TurnOrigin = "user" | "background" | "unknown";

export type Turn = {
  origin: TurnOrigin;
  sources: readonly TicketSource[];
  started: boolean;
};

export function startTurn(origin: TurnOrigin = "user"): Turn {
  return { origin, sources: [], started: false };
}

function nextTurn(turn: Turn, item: TranscriptItem): Turn {
  switch (item.kind) {
    case "user":
      return startTurn();
    case "gap":
      return startTurn("unknown");
    case "notice": {
      const waiting = turn.started ? [] : turn.sources;
      const added = item.sources?.filter(
        ({ ticketId }, index, all) =>
          !waiting.some((source) => source.ticketId === ticketId) &&
          all.findIndex((source) => source.ticketId === ticketId) === index,
      );
      return { origin: "background", sources: [...waiting, ...(added ?? [])], started: false };
    }
    case "worked":
      return { ...turn, started: true };
    case "assistant":
      return item.text.trim() ? { ...turn, sources: [], started: true } : turn;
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
  let turn = initial;
  const result: TranscriptItem[] = [];
  const attributed = (reply: Prose, { sources }: Turn): Prose =>
    sources.length ? { ...reply, sources } : reply;
  for (const item of items) {
    const before = turn;
    turn = nextTurn(turn, item);
    const { origin } = turn;
    if (item.kind === "notice") {
      if (reveal === item.key) result.push(item);
      continue;
    }
    if (item.kind === "worked") {
      if (origin === "user" || reveal?.startsWith("tool:")) {
        const steps = item.steps.filter(
          (step) =>
            (reveal !== undefined && toolAnchor(step) === reveal) ||
            (origin === "user" &&
              (isThoughtStep(step) || step.name !== "end_turn" || step.status === "failed")),
        );
        if (steps.some((step) => isToolStep(step)))
          result.push({ ...item, steps, autoOpen: false, liveThinking: undefined });
      }
      if (item.liveThinking)
        result.push(attributed(streamingThought(item.liveThinking, item.live), before));
      continue;
    }
    if (origin !== "user" && item.kind === "assistant" && !item.text.trim() && !item.streaming)
      continue;
    result.push(
      item.kind === "assistant" && (item.text.trim() || item.streaming)
        ? attributed(item, before)
        : item,
    );
  }
  return result;
}

function isConversationMessage(item: TranscriptItem) {
  if (item.kind === "assistant") return !!item.text.trim() || !!item.streaming;
  return item.kind === "user" || item.kind === "question" || item.kind === "error";
}

export function readableCount(items: readonly TranscriptItem[], chat: boolean) {
  return items.filter((item) =>
    chat ? isConversationMessage(item) : item.kind !== "date" && item.kind !== "gap",
  ).length;
}

function usageTokens(
  usage:
    | {
        readonly totalTokens?: number;
        readonly input?: number;
        readonly output?: number;
        readonly cacheRead?: number;
        readonly cacheWrite?: number;
      }
    | undefined,
): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) return usage.totalTokens;
  const parts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].filter(
    (value): value is number => typeof value === "number" && value > 0,
  );
  return parts.length ? parts.reduce((sum, value) => sum + value, 0) : undefined;
}

export function workedOpen(item: Worked, userChoice?: boolean, revealingMatch = false): boolean {
  return revealingMatch || (userChoice ?? item.autoOpen);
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
