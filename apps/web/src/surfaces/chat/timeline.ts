import {
  type CompactionSummary,
  type EntryRecord,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  extractPublicSummary,
  GENUI_CHECK_ENTRY_KIND,
  isCompactionEntry,
  type LinkOrigin,
  type LiveState,
  parseCompaction,
  parseNoticeData,
  parseRouterMessageData,
  parseTaskNotification,
  type QuestionId,
  REPLY_RECOVERY_ENTRY_KIND,
  ROUTER_MESSAGE_ENTRY_KIND,
  type RouterInputData,
  type RunOutcome,
  routerInputData,
  TASK_NOTIFICATION_ENTRY_KIND,
  type TaskNotification,
  TicketId,
  type ToolSlot,
  type TranscriptItem,
  WorkerId,
} from "@eevee/protocol";
import { prepareSemanticRows, rebuildToolCalls, reconcileProcessRows } from "./grouping.ts";
import { type Paste, splitPastedSegments } from "./messages.ts";

export type Gap = Extract<TranscriptItem, { kind: "gap" }>;
type Message = NonNullable<EntryRecord["model"]>[number];
type Base = { key: string; entryId?: number; at?: number; generation?: LinkOrigin };

export function messageOrigin(row: {
  entryId?: number;
  answerEntryId?: number;
  generation?: LinkOrigin;
}) {
  const entryId = row.answerEntryId ?? row.entryId;
  return entryId === undefined ? row.generation : { entryId };
}
export type UserRow = Base & {
  kind: "user";
  bodyText: string;
  items: Paste[];
  input?: RouterInputData;
  content: unknown;
  markable?: boolean;
};
export type NoticeRow = Base & {
  kind: "notice";
  source: "worker" | "ticket" | "answered" | "router" | "system";
  text: string;
  ticketId?: TicketId;
  workerId?: WorkerId;
  title?: string;
  status?: RunOutcome;
  questionId?: QuestionId;
  answerEntryId?: number;
  answers?: readonly string[];
  hasAskCard?: boolean;
  askResultId?: number;
  redundantAnswered?: boolean;
  internal?: boolean;
};
export type ToolStep = Base & {
  kind: "tool";
  callId: string;
  name: string;
  args?: Record<string, unknown>;
  status: ToolSlot["status"] | "failed" | "unpaired";
  durationMs?: number;
  exitCode?: number;
  resultId?: number;
  dispatchNote?: DispatchStep;
  output?: unknown;
  details?: unknown;
  diagnostics?: unknown;
  nested?: unknown;
};
export type DispatchStep = Base & {
  kind: "dispatch";
  workerId: WorkerId;
  ticketId: TicketId;
  text: string;
};
export type TaskItem = Base & { task: TaskNotification };
export type TaskStep = TaskItem & { kind: "task" };
export type Step =
  | ToolStep
  | NoticeRow
  | TaskStep
  | (Base & { kind: "thinking"; text: string; publicSummary?: string; streaming?: boolean })
  | DispatchStep;
export type ProcessCategory = "work" | "decision";
export type ProcessRow = Base & {
  kind: "process";
  category?: ProcessCategory;
  steps: Step[];
  answers?: readonly string[];
};
export type FailureRow = Base & {
  kind: "failure";
  attempts: (Base & { text: string })[];
  state: "past" | "retrying" | "failed";
  reason?: NonNullable<LiveState["runFailure"]>["reason"];
};
export type ReplyRow = Base & {
  kind: "assistant";
  text: string;
  streaming: boolean;
  markable?: boolean;
  report?: boolean;
  interim?: boolean;
  completion?: "aborted" | "length" | "empty";
  model?: string;
  durationMs?: number;
  tokens?: number;
};
export type ChatRow =
  | UserRow
  | NoticeRow
  | ProcessRow
  | FailureRow
  | ReplyRow
  | (Base & { kind: "compaction"; summary: CompactionSummary })
  | (Base & { kind: "date"; at: number })
  | (Base & { kind: "earlier" })
  | (Base & { kind: "gap"; gap: Gap });

type Position = { row: number; step: number };
type History = {
  rows: ChatRow[];
  calls: Map<string, Position>;
  missingReports: Set<number>;
  reports?: ReadonlyMap<number, string | null>;
  lastDay?: string;
  lastGeneration?: string;
};

function dateBoundary(state: History, base: Base) {
  if (base.at === undefined) return;
  const day = new Date(base.at).toDateString();
  if (state.lastDay === day) return;
  state.lastDay = day;
  state.rows.push({ kind: "date", key: `date:${base.key}`, at: base.at });
}

function appendStep(state: History, step: Step) {
  const last = state.rows.at(-1);
  let group: ProcessRow;
  if (last?.kind === "process") group = last;
  else {
    group = {
      kind: "process",
      key: `process:${step.key}`,
      ...(step.entryId !== undefined ? { entryId: step.entryId } : {}),
      ...(step.at !== undefined ? { at: step.at } : {}),
      steps: [],
    };
    state.rows.push(group);
  }
  if (step.kind === "tool" && step.resultId === undefined)
    state.calls.set(step.callId, { row: state.rows.length - 1, step: group.steps.length });
  group.steps.push(step);
}

function appendError(state: History, base: Base, text: string) {
  const last = state.rows.at(-1);
  const error: FailureRow =
    last?.kind === "failure"
      ? last
      : {
          ...base,
          key: `failure:${base.key}`,
          kind: "failure",
          attempts: [],
          state: "past",
        };
  if (last !== error) state.rows.push(error);
  error.attempts.push({ ...base, text });
  return error;
}

function exitCode(details: unknown) {
  return details &&
    typeof details === "object" &&
    "exitCode" in details &&
    typeof details.exitCode === "number"
    ? details.exitCode
    : undefined;
}

function toolAt(state: History, callId: string) {
  const pos = state.calls.get(callId);
  if (!pos) return;
  const group = state.rows[pos.row];
  const step = group?.kind === "process" ? group.steps[pos.step] : undefined;
  return step?.kind === "tool" ? step : undefined;
}

function addResult(
  state: History,
  base: Base,
  message: Extract<Message, { role: "toolResult" }>,
  data: unknown,
) {
  const callId = message.toolCallId || base.key;
  const matched = toolAt(state, callId);
  const result: Partial<ToolStep> = {
    resultId: base.entryId,
    status: message.isError ? "failed" : "done",
    exitCode: exitCode(message.details),
    durationMs: message.durationMs,
    output: message.content,
    details: message.details,
    ...(message.nestedCalls !== undefined ? { nested: message.nestedCalls } : {}),
    diagnostics:
      data && typeof data === "object" && "diagnostics" in data ? data.diagnostics : undefined,
  };
  if (matched) {
    Object.assign(matched, result);
    state.calls.delete(callId);
  } else {
    dateBoundary(state, base);
    appendStep(state, {
      ...base,
      kind: "tool",
      callId,
      name: message.toolName,
      status: "done",
      ...result,
    });
  }
  const id = base.entryId;
  if (!id || (matched?.name ?? message.toolName) !== "message_router") return;
  const local = matched?.args?.message;
  const text =
    !message.isError && typeof local === "string" && local.trim()
      ? local.trim()
      : state.reports?.get(id);
  if (text === undefined) state.missingReports.add(id);
  if (text)
    state.rows.push({
      ...base,
      key: `report:${id}`,
      kind: "assistant",
      report: true,
      streaming: false,
      text,
    });
}

function generationKey(base: Base, taskId?: number) {
  return taskId !== undefined && base.at !== undefined
    ? `generation:${taskId}:${base.at}`
    : base.key;
}

function addAssistant(
  state: History,
  base: Base,
  content: unknown,
  message?: Extract<Message, { role: "assistant" }>,
) {
  const streaming = !message;
  const text = extractContentText(content).trim();
  const thinking = extractContentThinking(content).trim();
  const calls = extractContentToolCalls(content);
  const stop = message?.stopReason;
  const completion =
    stop === "length" || stop === "aborted"
      ? stop
      : stop === "stop" && !text && !calls.length && !thinking
        ? "empty"
        : undefined;
  if (!text && !thinking && !calls.length && !completion) return;
  dateBoundary(state, base);
  if (thinking)
    appendStep(state, {
      ...base,
      key: `thought:${base.key}`,
      kind: "thinking",
      text: thinking,
      publicSummary:
        stop === "aborted" || stop === "error" ? undefined : extractPublicSummary(content),
      streaming: streaming && !text && !calls.length,
    });
  if (text || completion)
    state.rows.push({
      ...base,
      kind: "assistant",
      text,
      streaming,
      markable:
        Boolean(text) &&
        !!message &&
        !message.errorMessage &&
        stop !== "aborted" &&
        stop !== "error",
      interim: calls.length > 0,
      completion,
      model: message?.model,
      durationMs: message?.durationMs,
      tokens: message?.usage?.totalTokens,
    });
  for (const call of calls) {
    if (!call.id || state.calls.has(call.id)) continue;
    appendStep(state, {
      ...base,
      key: `tool:${base.key}:${call.id}`,
      kind: "tool",
      name: call.name,
      args: call.arguments,
      callId: call.id,
      status: streaming ? "pending" : "unpaired",
    });
  }
}

function noticeRows(entry: EntryRecord, base: Base): NoticeRow[] {
  const notice = entry.kind === "eevee.notice" ? parseNoticeData(entry.data) : undefined;
  const row = { ...base, kind: "notice" as const };
  if (notice?.type === "ticket_message" || notice?.type === "worker_replies") {
    const rows: NoticeRow[] = [];
    if (notice.type === "ticket_message")
      rows.push({
        ...row,
        source: "worker",
        workerId: notice.workerId,
        ticketId: notice.ticketId,
        text: notice.body,
      });
    for (const reply of notice.replies ?? []) {
      rows.push({
        ...row,
        key: `${base.key}:${reply.workerId}:${reply.answerEntryId ?? rows.length}`,
        source: "worker",
        workerId: reply.workerId,
        ticketId: reply.ticketId,
        title: reply.workerTitle ?? reply.title,
        status: reply.status,
        answerEntryId: reply.answerEntryId,
        text: reply.body,
      });
    }
    return rows;
  }
  if (notice?.type === "ticket_update")
    return [{ ...row, source: "ticket", text: notice.body, ticketId: notice.ticketId }];
  if (notice?.type === "question_answered")
    return [
      {
        ...row,
        source: "answered",
        questionId: notice.questionId,
        ...(notice.ticketId ? { ticketId: notice.ticketId } : {}),
        answers: notice.answers,
        text: notice.questions.map((q, i) => `${q}\n\n${notice.answers[i] ?? ""}`).join("\n\n"),
      },
    ];
  const routed =
    entry.kind === ROUTER_MESSAGE_ENTRY_KIND ? parseRouterMessageData(entry.data) : undefined;
  const text = routed?.text ?? extractContentText(entry.model?.[0]?.content);
  return text.trim() || routed?.assignment
    ? [
        {
          ...row,
          text,
          title: routed?.assignment?.title,
          internal: entry.kind === GENUI_CHECK_ENTRY_KIND,
          source: routed ? "router" : "system",
          ticketId: routed?.assignment?.ticketId,
        },
      ]
    : [];
}

function addTask(state: History, base: Base, task: TaskNotification) {
  dateBoundary(state, base);
  appendStep(state, { ...base, kind: "task", task });
}

function addEntry(state: History, entry: EntryRecord) {
  if (entry.kind === REPLY_RECOVERY_ENTRY_KIND) return;
  const first = entry.model?.[0];
  const base = { key: String(entry.id), entryId: entry.id, at: first?.timestamp };
  if (entry.kind === "eevee.router-dispatch") {
    const data = entry.data;
    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      TicketId.is(data.ticketId) &&
      WorkerId.is(data.workerId) &&
      typeof data.text === "string"
    ) {
      const ref = { ...base, at: typeof data.at === "number" ? data.at : base.at };
      dateBoundary(state, ref);
      appendStep(state, {
        ...ref,
        kind: "dispatch",
        ticketId: data.ticketId,
        workerId: data.workerId,
        text: data.text,
      });
    }
    return;
  }
  const input = routerInputData(entry);
  if (input) {
    dateBoundary(state, base);
    state.rows.push({
      ...base,
      kind: "user",
      input,
      markable: true,
      content: first?.content,
      ...splitPastedSegments(input.text, input.pastes),
    });
    return;
  }
  if (isCompactionEntry(entry)) {
    dateBoundary(state, base);
    state.rows.push({
      ...base,
      kind: "compaction",
      summary: parseCompaction(extractContentText(first?.content)),
    });
    return;
  }
  const task = entry.kind === TASK_NOTIFICATION_ENTRY_KIND && parseTaskNotification(entry.data);
  if (task) return addTask(state, base, task);
  if (
    entry.kind === "eevee.notice" ||
    entry.kind === TASK_NOTIFICATION_ENTRY_KIND ||
    entry.kind === ROUTER_MESSAGE_ENTRY_KIND ||
    entry.kind === GENUI_CHECK_ENTRY_KIND
  ) {
    const notices = noticeRows(entry, base);
    if (notices.length) dateBoundary(state, base);
    for (const notice of notices) {
      if (notice.source === "worker" || notice.source === "ticket") appendStep(state, notice);
      else state.rows.push(notice);
    }
    return;
  }
  for (const [i, message] of (entry.model ?? []).entries()) {
    const ref = { ...base, key: `${entry.id}:${i}`, at: message.timestamp };
    if (message.role === "toolResult") addResult(state, ref, message, entry.data);
    if (message.role === "user" && entry.kind === "pi.user") {
      dateBoundary(state, ref);
      state.rows.push({
        ...ref,
        kind: "user",
        markable: true,
        content: message.content,
        items: [],
        bodyText: extractContentText(message.content),
      });
    }
    if (message.role === "assistant") {
      const generation = generationKey(ref, entry.byTaskId);
      if (generation !== state.lastGeneration) ref.key = generation;
      state.lastGeneration = generation;
      addAssistant(state, ref, message.content, message);
      if (message.errorMessage || message.stopReason === "error") {
        dateBoundary(state, ref);
        appendError(state, ref, message.errorMessage ?? "");
      }
    }
  }
}

export function workerMessageEntry(row: ChatRow) {
  if (row.kind === "notice" && row.source === "router" && row.text.trim()) return row.entryId;
  if (row.kind === "assistant" && (row.markable || row.report)) return row.entryId;
}

export function shouldCompactSender(row: ChatRow, previous?: ChatRow) {
  if (row.kind !== "assistant") return false;
  if (row.interim) return true;
  return previous?.kind === "assistant" && !previous.interim && !!row.report === !!previous.report;
}

export function needsDialogue(rows: readonly ChatRow[]) {
  return (
    rows[0]?.kind === "earlier" &&
    !rows.some(
      (row) =>
        row.kind === "user" ||
        (row.kind === "assistant" && row.text.trim()) ||
        (row.kind === "notice" && row.source === "router") ||
        row.kind === "gap",
    )
  );
}

export function projectHistory(
  items: readonly TranscriptItem[],
  reports?: ReadonlyMap<number, string | null>,
): History {
  const state: History = { rows: [], calls: new Map(), missingReports: new Set(), reports };
  for (const item of items) {
    if (item.kind === "entry") addEntry(state, item.entry);
    else if (item.kind === "earlier") state.rows.push({ kind: "earlier", key: "earlier" });
    else {
      state.calls.clear();
      state.rows.push({ kind: "gap", key: `gap:${item.after}:${item.upTo}`, gap: item });
    }
  }
  const rows = prepareSemanticRows(state.rows);
  return { ...state, rows, calls: rebuildToolCalls(rows) };
}

export function timeline(
  history: History,
  live?: LiveState,
  conversationId?: number,
): readonly ChatRow[] {
  const partial = live?.generation?.message;
  const retry = live?.generation?.retry;
  const failure = live?.run ? undefined : live?.runFailure;
  if (!partial && !live?.tools?.length && !retry && !failure) return history.rows;
  const rows = history.rows.map((row) =>
    row.kind === "process"
      ? { ...row, steps: row.steps.slice() }
      : row.kind === "failure"
        ? { ...row, attempts: row.attempts.slice() }
        : row,
  );
  const state = { ...history, rows, calls: new Map<string, Position>() };
  if (partial) {
    const taskId = live?.run?.taskId;
    const attempt = live?.generation?.attempt;
    const base: Base = { key: "partial", at: partial.timestamp };
    if (conversationId !== undefined && taskId !== undefined && attempt !== undefined)
      base.generation = { conversationId, taskId, attempt };
    base.key = generationKey(base, taskId);
    if (base.key !== history.lastGeneration) addAssistant(state, base, partial.content);
  }
  for (const slot of live?.tools ?? []) {
    const pos = history.calls.get(slot.callId);
    if (pos) state.calls.set(slot.callId, pos);
    const step = toolAt(state, slot.callId);
    if (step?.resultId) continue;
    const next: ToolStep = {
      kind: "tool",
      key: `tool:${slot.callId}`,
      callId: slot.callId,
      name: slot.name,
      ...step,
      status: slot.status,
      output: slot.output,
      details: slot.details,
      diagnostics: slot.diagnostics,
      nested: live?.nestedTools?.filter((child) => child.parentCallId === slot.callId),
      exitCode: exitCode(slot.details),
    };
    const target = state.calls.get(slot.callId);
    const group = target && rows[target.row];
    if (target && group?.kind === "process") group.steps[target.step] = next;
    else appendStep(state, next);
  }
  if (retry || (failure && failure.reason !== "aborted" && failure.reason !== "reset")) {
    const text = retry?.error ?? failure?.detail ?? failure?.reason ?? "";
    const last = rows.at(-1);
    const error =
      last?.kind === "failure" && last.attempts.at(-1)?.text === text
        ? last
        : appendError(
            state,
            { key: `live:${live?.run?.taskId ?? live?.runFailure?.taskId}` },
            text,
          );
    error.state = retry ? "retrying" : "failed";
    if (failure) error.reason = failure.reason;
  }
  return reconcileProcessRows(prepareSemanticRows(rows), history.rows);
}
