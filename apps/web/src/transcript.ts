import {
  type EntryRecordPayload,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  type ParsedConversationLive,
  parseFilePart,
} from "@eevee/protocol";
import { type InboxNotice, inboxNoticeOf } from "./inbox-notice.ts";
import { isConversationBlobUrl } from "./preview.ts";
import { settledTps } from "./tps.ts";

export type ToolStep = {
  kind?: "tool";
  key: string;
  name: string;
  args?: Record<string, unknown>;
  runsCode?: boolean;
  output: string;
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
  kind: "thought";
  key: string;
  thinking?: string;
  text?: string;
  at?: number;
};

export type WorkedStep = ToolStep | ThoughtStep;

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

export type Prose = {
  kind: "user" | "assistant" | "notice" | "error";
  key: string;
  text: string;
  at?: number;
  images?: TranscriptUserImages;
  references?: UserReference[];
  streaming?: boolean;
  model?: string;
  durationMs?: number;
  ticketId?: string;
  reports?: TicketReportMeta[];
  inbox?: InboxNotice;
  taskId?: string;
  from?: "router";
  thinking?: string;
  thinkingActive?: boolean;
  interim?: boolean;
  speed?: number;
  tokens?: number;
  completion?: "length" | "aborted" | "empty";
};

export type TicketReportMeta = {
  ticketId: string;
  status?: string;
  title?: string;
  editedPaths?: string[];
};

function reportMeta(value: unknown): TicketReportMeta | undefined {
  const { ticketId, status, title, editedPaths } = asRecord(value);
  if (typeof ticketId !== "string" || !ticketId) return undefined;
  return {
    ticketId,
    ...(typeof status === "string" ? { status } : {}),
    ...(typeof title === "string" && title ? { title } : {}),
    ...(Array.isArray(editedPaths)
      ? { editedPaths: editedPaths.filter((path): path is string => typeof path === "string") }
      : {}),
  };
}

function ticketReportsOf(data: unknown): TicketReportMeta[] {
  const record = asRecord(data);
  const list =
    record.type === "ticket_report"
      ? [record]
      : record.type === "ticket_reports" && Array.isArray(record.reports)
        ? record.reports
        : [];
  return list.flatMap((report) => reportMeta(report) ?? []);
}

type UserReference = { kind: "file" | "ticket"; label: string; detail?: string };

export function parseUserReferences(source: string) {
  const references = new Map<string, UserReference>();
  function add(reference: UserReference) {
    references.set(userReferenceKey(reference), reference);
  }
  const fileLabels = new Set<string>();
  let text = source.replace(
    /^(?:<file [^\n>]*>[\s\S]*?<\/file>|<ticket [^\n>]*>[\s\S]*?<\/ticket>)[ \t]*(?=\r?$)/gm,
    (envelope) => {
      const file = parseFilePart(envelope);
      if (file) {
        add({ kind: "file", label: file.name, detail: file.path });
        fileLabels.add(file.name);
        if (file.path) fileLabels.add(file.path);
        return "";
      }
      const attributes = /^<ticket ([^\n>]+)>/.exec(envelope)?.[1];
      if (!attributes) return envelope;
      const id = /(?:^|\s)id="([^"]+)"/.exec(attributes)?.[1];
      if (!id) return envelope;
      const label = /(?:^|\s)title="([^"]*)"/
        .exec(attributes)?.[1]
        ?.replace(
          /&(amp|quot|lt|gt);/g,
          (entity) => ({ "&amp;": "&", "&quot;": '"', "&lt;": "<", "&gt;": ">" })[entity] ?? entity,
        );
      add({ kind: "ticket", label: label || id, detail: id });
      return "";
    },
  );
  if (!references.size) return { text: source, references: [] };
  text = text.replace(/(^|[ \t])@"([^"\r\n]+)"[ \t]*/gm, (mention, space, label) =>
    fileLabels.has(label) ? space : mention,
  );
  return { text: text.trim(), references: [...references.values()] };
}

export function userReferenceKey({ kind, label, detail }: UserReference) {
  return JSON.stringify([kind, label, detail]);
}

type Compaction = { kind: "compaction"; key: string; text: string; delta?: number };
type DateAnchor = { kind: "date"; key: string; date: string; weekday?: string };
type TranscriptUserImages = { mimeType: string; index: number; data?: string; blobUrl?: string }[];

export type TranscriptItem = Worked | Prose | Compaction | DateAnchor;
type Live = Pick<
  ParsedConversationLive,
  "busy" | "partialText" | "partialToolCalls" | "activeTools"
> &
  Partial<Pick<ParsedConversationLive, "partialThinking" | "nestedTools">>;

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences contain control characters.
const ansi = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-_])/g;
export const cleanOutput = (text: string) =>
  text.replace(ansi, "").replace(/\r\n?/g, "\n").trimEnd();

function nestedSteps(parent: string, details: unknown, live: Live["nestedTools"]): ToolStep[] {
  const record = asRecord(details);
  const children = new Map<string, ToolStep>();
  for (const raw of Array.isArray(record.nestedTools) ? record.nestedTools : []) {
    const { callId, name, arguments: args, isError, error } = asRecord(raw);
    if (typeof callId !== "string" || typeof name !== "string") continue;
    children.set(callId, {
      key: callId,
      name,
      args: asRecord(args),
      status: isError === false ? "done" : "failed",
      output: typeof error === "string" ? cleanOutput(error) : "",
    });
  }
  for (const raw of Array.isArray(record.calls) ? record.calls : []) {
    const { id, name, args, status, error } = asRecord(raw);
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
    children.set(callId, {
      key: callId,
      name,
      args: asRecord(parsed),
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
  message: EntryRecordPayload["model"] extends (infer M)[] | undefined ? M : never;
  key: string;
  kind: string;
  notice: boolean;
  compaction: boolean;
  first: boolean;
  data: unknown;
};

const isResultRole = (role: string) => role === "toolResult" || role === "tool";

type LoopState = {
  results: Map<string, FlatMessage["message"]>;
  pairedResults: Set<string>;
  used: Set<string>;
  priorUsed?: ReadonlySet<string>;
  turnStartedAt?: number;
  lastActivityAt?: number;
};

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
        (step) =>
          step.kind !== "thought" && (step.status === "failed" || step.status === "waiting"),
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
    at?: number,
    preparing = false,
  ) {
    if (state.priorUsed?.has(id) || state.used.has(id)) return;
    state.used.add(id);
    const result = state.results.get(id);
    const slot = active?.get(id);
    appendStep(
      {
        key: id,
        name,
        args,
        status: result
          ? result.isError
            ? "failed"
            : "done"
          : (slot?.status ?? (preparing ? "preparing" : "unpaired")),
        output: cleanOutput(result ? extractContentText(result.content) : (slot?.output ?? "")),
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
        text: text.replace(/^[\s\S]*?<summary>\s*|\s*<\/summary>\s*$/g, "").trim(),
        delta:
          typeof tokensBefore === "number" && typeof tokensAfter === "number"
            ? tokensBefore - tokensAfter
            : undefined,
      });
    } else if (kind === "eevee.router-message") {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      if (text.trim()) {
        items.push({
          kind: "notice",
          key,
          text,
          from: "router",
          ...(at !== undefined ? { at } : {}),
        });
      }
    } else if (notice) {
      if (text.trim()) {
        const { type, taskId } = asRecord(data);
        const reports = ticketReportsOf(data);
        const single = type === "ticket_report" ? reports[0] : undefined;
        const inbox = inboxNoticeOf(data);
        items.push({
          kind: "notice",
          key,
          text,
          ...(at !== undefined ? { at } : {}),
          ...(single ? { ticketId: single.ticketId } : {}),
          ...(reports.length ? { reports } : {}),
          ...(inbox ? { inbox } : {}),
          ...(kind === "eevee.task-notification" && typeof taskId === "string" && taskId
            ? { taskId }
            : {}),
        });
      }
    } else if (message.role === "user") {
      finishGroup(false);
      turnStartedAt = at;
      lastActivityAt = at;
      const images = Array.isArray(message.content)
        ? message.content.flatMap((part, index): TranscriptUserImages => {
            const { type, mimeType, data, blobUrl } = asRecord(part);
            if (type !== "image" || typeof mimeType !== "string") return [];
            if (typeof data === "string") return [{ mimeType, data, index }];
            return typeof blobUrl === "string" && isConversationBlobUrl(blobUrl)
              ? [{ mimeType, blobUrl, index }]
              : [];
          })
        : [];
      const user = parseUserReferences(text);
      if (user.text.trim() || user.references.length || images.length)
        items.push({
          kind: "user",
          key,
          text: user.text,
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
            kind: "thought",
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
          model,
          durationMs,
          ...(completion ? { completion } : {}),
          ...(at !== undefined ? { at } : {}),
          ...(thinking ? { thinking } : {}),
          ...(speed === undefined ? {} : { speed }),
          ...(tokens === undefined ? {} : { tokens }),
        });
      }
      for (const call of calls) addCall(call.id, call.name, call.arguments, at);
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
        appendStep({
          key: message.toolCallId ?? key,
          name: message.toolName ?? "Tool",
          output: cleanOutput(text),
          details: message.details,
          ...(message.toolName === "codemode" && message.toolCallId
            ? {
                runsCode:
                  Array.isArray(asRecord(message.details).nestedTools) ||
                  Array.isArray(asRecord(message.details).calls),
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
      items.push({
        kind: "assistant",
        key: "streaming",
        text: "",
        streaming: true,
        thinking: partialThinking,
        thinkingActive: live.busy && !live.partialToolCalls.length && !live.activeTools.length,
      });
  }
  for (const call of live?.partialToolCalls ?? [])
    addCall(call.id, call.name, call.arguments, undefined, true);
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

export type SettledTranscript = {
  messages: readonly FlatMessage[];
  finalItems: readonly TranscriptItem[];
  prefixItems: readonly TranscriptItem[];
  tailMessages: readonly FlatMessage[];
  results: Map<string, FlatMessage["message"]>;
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

export function reduceSettledTranscript(entries: readonly EntryRecordPayload[]): SettledTranscript {
  const messages: FlatMessage[] = [];
  const results = new Map<string, FlatMessage["message"]>();
  const pairedResults = new Set<string>();
  let reportEchoes: Set<string> | undefined;
  const reportHeading = /^Worker [^\n]+ finished:\r?\n\s*/;

  for (const entry of entries) {
    const notice = entry.kind === "eevee.notice" || entry.kind === "eevee.task-notification";
    const compaction = entry.kind === "pi.compaction";
    const reportType = notice ? asRecord(entry.data).type : undefined;
    const list = entry.model?.length ? entry.model : [{ role: "" }];
    for (let index = 0; index < list.length; index++) {
      const message = list[index];
      if (!message) continue;
      if (reportType === "worker_report" || reportType === "worker_reports") {
        const text = extractContentText(message.content).trim();
        if (reportHeading.test(text)) {
          if (reportEchoes?.has(text)) continue;
          const parts =
            reportType === "worker_reports"
              ? text.split(/\r?\n\r?\n---\r?\n\r?\n(?=Worker [^\n]+ finished:)/)
              : [text];
          const reports = parts.map((part) => part.replace(reportHeading, ""));
          reportEchoes = new Set([text, ...parts, ...reports, reports.join("\n\n---\n\n")]);
        }
      } else if (reportEchoes) {
        const canEcho =
          notice ||
          entry.kind === "eevee.router-message" ||
          (message.role === "assistant" &&
            !message.errorMessage &&
            message.stopReason !== "aborted" &&
            message.stopReason !== "length" &&
            !extractContentToolCalls(message.content).length);
        const text = extractContentText(message.content).trim();
        if (text && canEcho && reportEchoes.has(text)) continue;
        if (text || message.role === "user" || message.role === "assistant")
          reportEchoes = undefined;
      }
      messages.push({
        message,
        key: `${entry.id}:${index}`,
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
      if (step.kind === "thought") continue;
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
      used: new Set(),
      priorUsed: settled.prefixUsed,
      turnStartedAt: settled.tailTurnStartedAt,
      lastActivityAt: settled.tailLastActivityAt,
    },
    live,
    false,
  );
  return { prefix: settled.prefixItems, tail: tailItems };
}

export function applyLiveTranscript(
  settled: SettledTranscript,
  live?: Live,
): readonly TranscriptItem[] {
  const { prefix, tail } = splitLiveTranscript(settled, live);
  return tail.length ? [...prefix, ...tail] : prefix;
}

export function reduceTranscript(
  entries: readonly EntryRecordPayload[],
  live?: Live,
): TranscriptItem[] {
  const settled = reduceSettledTranscript(entries);
  const result = applyLiveTranscript(settled, live);
  return result === settled.finalItems ? [...result] : (result as TranscriptItem[]);
}

function argumentValue(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

export function summarizeArguments(args: ToolStep["args"]): string {
  return Object.entries(args ?? {})
    .map(([key, value]) => `${key}: ${argumentValue(value)}`)
    .join("\n");
}

export function toolDiff(step: ToolStep): string {
  const { patch, diff } = asRecord(step.details);
  if (typeof patch === "string" && patch.trim()) return patch.trimEnd();
  if (typeof diff === "string" && diff.trim()) return diff;
  const args = step.args ?? {};
  const edits = Array.isArray(args.edits) ? args.edits.map(asRecord) : [args];
  return edits
    .map((edit) => {
      const oldText = edit.oldText ?? edit.old_text;
      const newText = edit.newText ?? edit.new_text;
      if (typeof oldText !== "string" || typeof newText !== "string") return "";
      return [
        "@@",
        ...(oldText ? oldText.split("\n").map((line) => `-${line}`) : []),
        ...(newText ? newText.split("\n").map((line) => `+${line}`) : []),
      ].join("\n");
    })
    .filter(Boolean)
    .join("\n");
}

export function diffStats(source: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of source.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("++")) added++;
    else if (line.startsWith("-") && !line.startsWith("--")) removed++;
  }
  return { added, removed };
}

type ToolActionLabel = string | { doing: string; done: string };

const manageActions = {
  note: {
    read: { doing: "Reading notes", done: "Read notes" },
    search: { doing: "Searching notes", done: "Searched notes" },
    edit: { doing: "Editing notes", done: "Edited notes" },
  },
  ticket: {
    list: { doing: "Listing tickets", done: "Listed tickets" },
    read: { doing: "Reading ticket", done: "Read ticket" },
    update: { doing: "Updating ticket", done: "Updated ticket" },
    send: { doing: "Sending to ticket", done: "Sent to ticket" },
  },
  tasks: {
    list: { doing: "Listing tasks", done: "Listed tasks" },
    read: { doing: "Reading task output", done: "Read task output" },
    kill: { doing: "Killing task", done: "Killed task" },
  },
} satisfies Record<string, Record<string, ToolActionLabel>>;

export function toolSummary(step: ToolStep): string {
  const args = step.args ?? {};
  if (step.name === "bash" && typeof args.command === "string") return args.command;
  if (step.name === "read" || step.name === "edit") {
    if (typeof args.path !== "string") return "";
    if (step.name === "edit") return args.path;
    const start = typeof args.offset === "number" ? args.offset : 1;
    const count =
      typeof args.limit === "number"
        ? args.limit
        : step.output
          ? step.output.split("\n").length
          : undefined;
    return count !== undefined
      ? `${args.path} · lines ${start}–${start + count - 1}`
      : args.offset !== undefined
        ? `${args.path} · from line ${start}`
        : args.path;
  }
  const text = (key: string) => (typeof args[key] === "string" ? args[key] : undefined);
  const join = (...parts: (string | undefined)[]) =>
    parts.filter(Boolean).join(" · ").replace(/\s+/g, " ").trim();
  const actionOperand = (tool: keyof typeof manageActions) => {
    const action = text("action");
    return action && !Object.hasOwn(manageActions[tool], action) ? action : undefined;
  };
  switch (step.name) {
    case "write":
      return join(text("path"));
    case "grep":
      return join(text("pattern"), text("path"), text("glob"));
    case "find":
      return join(text("pattern"), text("path"));
    case "ls":
      return join(text("path") ?? ".");
    case "note":
      return join(
        actionOperand("note"),
        text("date") ?? text("nodeId"),
        text("query") ?? text("text"),
      );
    case "ticket":
      return join(actionOperand("ticket"), text("ticketId"), text("title") ?? text("message"));
    case "tasks":
      return join(actionOperand("tasks"), text("taskId") ?? text("status"), text("filter"));
    case "tool_search":
      return join(text("query") ?? text("pattern"));
    case "memory":
    case "search":
    case "zoom":
      return (text("action") ?? step.name) === "search"
        ? join(text("query"))
        : typeof args.id === "number"
          ? `${args.id}+${typeof args.n === "number" ? args.n : 1}`
          : "";
    case "codemode":
      return Array.isArray(args.inspect)
        ? join(...args.inspect.filter((name) => typeof name === "string"))
        : "";
  }
  if (step.name.startsWith("mcp__")) {
    const [, server, ...tool] = step.name.split("__");
    return join(
      [server, tool.join(" ").replaceAll("_", " ")].filter(Boolean).join(" / "),
      text("query") ??
        text("path") ??
        text("url") ??
        text("title") ??
        text("name") ??
        text("value"),
    );
  }
  return summarizeArguments(step.args);
}

const toolActions = {
  read: { doing: "Reading file", done: "Read file" },
  edit: { doing: "Editing file", done: "Edited file" },
  bash: { doing: "Running shell command", done: "Ran shell command" },
  write: { doing: "Creating file", done: "Created file" },
  grep: { doing: "Searching file contents", done: "Searched file contents" },
  find: { doing: "Finding files", done: "Found files" },
  ls: { doing: "Listing directory", done: "Listed directory" },
  note: "Manage notes",
  ticket: "Manage tickets",
  tasks: "Manage background tasks",
  tool_search: { doing: "Searching tools", done: "Searched tools" },
  codemode: { doing: "Inspecting tools", done: "Inspected tools" },
} satisfies Record<string, ToolActionLabel>;

export function toolInProgress(status?: ToolStep["status"]) {
  return (
    status === "preparing" ||
    status === "pending" ||
    status === "running" ||
    status === "sleeping" ||
    status === "waiting"
  );
}

function actionLabel(label: ToolActionLabel, inProgress: boolean) {
  return typeof label === "string" ? label : inProgress ? label.doing : label.done;
}

function shortOperand(value: string, max = 32): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function toolOperandVerb(
  name: string,
  step: Pick<ToolStep, "args" | "details"> & { status?: ToolStep["status"] },
  inProgress: boolean,
): string | undefined {
  const args = step.args ?? {};
  const text = (key: string) => (typeof args[key] === "string" ? args[key] : undefined);
  const path = text("path");
  const base = path?.split(/[\\/]/).pop();
  if (base && (name === "read" || name === "edit" || name === "write")) {
    const verbs =
      name === "read"
        ? ["Reading", "Read"]
        : name === "edit"
          ? ["Editing", "Edited"]
          : ["Creating", "Created"];
    return `${inProgress ? verbs[0] : verbs[1]} ${shortOperand(base)}`;
  }
  if (name === "grep") {
    const pattern = text("pattern");
    if (pattern) return `${inProgress ? "Searching" : "Searched"} ${shortOperand(pattern)}`;
  }
  if (name.startsWith("mcp__")) {
    const [server, ...rest] = name.slice(5).split("__");
    const tool = rest.join("__");
    if (server && tool) return `${inProgress ? "Calling" : "Called"} ${tool} on ${server}`;
  }
  return undefined;
}

export function toolAction(
  name: string,
  step?: Pick<ToolStep, "args" | "details"> & { status?: ToolStep["status"] },
) {
  const inProgress = toolInProgress(step?.status);
  if (name === "memory" || name === "search" || name === "zoom") {
    const kind = asRecord(step?.details).kind;
    const action = asRecord(step?.args).action ?? name;
    if (kind === "memory_search" || action === "search")
      return inProgress ? "Searching memory" : "Searched memory";
    if (kind === "memory_zoom" || action === "zoom")
      return inProgress ? "Opening memory" : "Opened memory";
    return inProgress ? "Recalling memory" : "Recalled memory";
  }
  const manage = manageActions[name as keyof typeof manageActions];
  if (manage) {
    const action = asRecord(step?.args).action;
    if (typeof action === "string" && Object.hasOwn(manage, action))
      return actionLabel(manage[action as keyof typeof manage], inProgress);
  }
  if (step) {
    const operand = toolOperandVerb(name, step, inProgress);
    if (operand) return operand;
  }
  const label = Object.hasOwn(toolActions, name)
    ? toolActions[name as keyof typeof toolActions]
    : name.startsWith("mcp__")
      ? { doing: "Calling MCP tool", done: "Called MCP tool" }
      : undefined;
  return label === undefined ? undefined : actionLabel(label, inProgress);
}

export type FindMatch = { key: string; groupKey?: string; occurrence: number };

export function findMatches(items: readonly TranscriptItem[], query: string): FindMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: FindMatch[] = [];
  function collect(haystack: string, key: string, groupKey?: string) {
    const text = haystack.toLowerCase();
    for (
      let index = text.indexOf(needle), occurrence = 0;
      index !== -1;
      index = text.indexOf(needle, index + needle.length), occurrence++
    ) {
      matches.push({ key, groupKey, occurrence });
    }
  }
  for (const item of items) {
    if (item.kind === "date") continue;
    if (item.kind !== "worked") collect(item.text, item.key);
    else {
      for (const step of item.steps) {
        if (step.kind === "thought") {
          collect([step.text ?? "", step.thinking ?? ""].join("\n"), step.key, item.key);
          continue;
        }
        for (const part of [step, ...(step.children ?? [])]) {
          const action = toolAction(part.name, part);
          const operand =
            action !== undefined &&
            toolOperandVerb(part.name, part, toolInProgress(part.status)) !== undefined;
          collect(
            [
              part.name,
              action,
              operand ? undefined : toolSummary(part),
              toolDiff(part),
              part.output,
            ].join("\n"),
            part.key,
            item.key,
          );
        }
      }
    }
  }
  return matches;
}

export function usageTokens(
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

export function isGroupedMessage(
  previous: TranscriptItem | undefined,
  current: TranscriptItem | undefined,
): boolean {
  if (!previous || !current) return false;
  if (
    (previous.kind !== "user" && previous.kind !== "assistant") ||
    previous.kind !== current.kind
  ) {
    return false;
  }
  if (previous.at !== undefined && current.at !== undefined) {
    const gap = current.at - previous.at;
    return gap >= 0 && gap <= GROUP_WINDOW_MS;
  }
  return true;
}

function normalizeForQuoteMatch(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function findQuotedTarget(
  items: readonly TranscriptItem[],
  quote: string,
  beforeKey: string,
): string | undefined {
  const needle = normalizeForQuoteMatch(quote);
  if (!needle) return undefined;
  const end = items.findIndex((item) => item.key === beforeKey);
  const start = end === -1 ? items.length - 1 : end - 1;
  for (let index = start; index >= 0; index--) {
    const item = items[index];
    if (!item || (item.kind !== "user" && item.kind !== "assistant" && item.kind !== "notice")) {
      continue;
    }
    if (normalizeForQuoteMatch(item.text).includes(needle)) return item.key;
  }
  return undefined;
}

export function buildQuotedTargets(
  items: readonly TranscriptItem[],
  extractQuote: (text: string) => string | undefined,
): ReadonlyMap<string, string> {
  const targets = new Map<string, string>();
  const normalized: { key: string; text: string }[] = [];
  for (const item of items) {
    if (item.kind !== "user" && item.kind !== "assistant" && item.kind !== "notice") {
      continue;
    }
    if (item.kind === "user" && item.text) {
      const quote = extractQuote(item.text);
      if (quote) {
        const needle = normalizeForQuoteMatch(quote);
        if (needle) {
          for (let i = normalized.length - 1; i >= 0; i--) {
            const candidate = normalized[i];
            if (candidate?.text.includes(needle)) {
              targets.set(item.key, candidate.key);
              break;
            }
          }
        }
      }
    }
    normalized.push({ key: item.key, text: normalizeForQuoteMatch(item.text) });
  }
  return targets;
}
