import {
  type AskUserToolDetails,
  parseAskUserToolDetails,
  parseShellToolDetails,
  parseTicketToolDetails,
  TICKET_ID_RE,
  type TicketId,
} from "@eevee/protocol";
import { t } from "../i18n.ts";
import { isRecord } from "../object.ts";
import type { ExtractedToolCall } from "./content.ts";
import { ticketRecordFromDetails } from "./tool-parsers.ts";
import {
  formatToolLabel,
  isStepLive,
  resolveToolPresenter,
  toolActivity,
} from "./tool-presenters.ts";
import type {
  ActivityCount,
  DiffLine,
  DispatchAction,
  DisplayItem,
  NestedToolCallView,
  ToolDiagnosticItem,
  ToolStep,
  UserImagePart,
} from "./types.ts";

export { formatToolLabel, toolActivity };

export type ToolResultRecord = {
  readonly text: string;
  readonly isError: boolean;
  readonly images?: readonly UserImagePart[];
  readonly details?: unknown;
  readonly diagnostics?: readonly ToolDiagnosticItem[];
  readonly durationMs?: number;
  readonly at?: number;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function clipSingleLine(text: string, max = 96): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function activitySummary(counts: readonly ActivityCount[]): string {
  const sorted = [...counts].sort((a, b) => b.count - a.count);
  return sorted
    .slice(0, 3)
    .map((c) => {
      switch (c.kind) {
        case "read":
          return t("transcript.activity.read", { count: c.count });
        case "edit":
          return t("transcript.activity.edit", { count: c.count });
        case "commands":
          return t("transcript.activity.commands", { count: c.count });
        case "memory":
          return t("transcript.activity.memory", { count: c.count });
        case "search":
          return t("transcript.activity.search", { count: c.count });
        case "scripts":
          return t("transcript.activity.scripts", { count: c.count });
        default:
          return t("transcript.activity.tools", { count: c.count });
      }
    })
    .join(" · ");
}

function buildEditDiff(
  action: "edit" | "write",
  args: Record<string, unknown>,
): { diff: DiffLine[]; added: number; removed: number } {
  const diff: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let nextLine = 1;
  if (action === "write") {
    const content = typeof args.content === "string" ? args.content : "";
    const lines = content ? content.split(/\r?\n/) : [];
    added = lines.length;
    for (const line of lines.slice(0, 120)) diff.push({ id: nextLine++, k: "add", text: line });
    return { diff, added, removed };
  }
  const edits = Array.isArray(args.edits)
    ? args.edits
    : typeof args.oldText === "string" || typeof args.newText === "string"
      ? [{ oldText: args.oldText, newText: args.newText }]
      : [];
  for (const edit of edits) {
    if (!isRecord(edit)) continue;
    const oldLines =
      typeof edit.oldText === "string" && edit.oldText.length > 0
        ? edit.oldText.split(/\r?\n/)
        : [];
    const newLines =
      typeof edit.newText === "string" && edit.newText.length > 0
        ? edit.newText.split(/\r?\n/)
        : [];
    removed += oldLines.length;
    added += newLines.length;
    for (const l of oldLines.slice(0, 60)) diff.push({ id: nextLine++, k: "del", text: l });
    for (const l of newLines.slice(0, 60)) diff.push({ id: nextLine++, k: "add", text: l });
  }
  return { diff, added, removed };
}

function dispatchVerb(call: ExtractedToolCall, running: boolean): string {
  const action = nonEmptyString(call.arguments.action);
  if (call.name === "ticket") {
    switch (action) {
      case "create":
        return t(
          running
            ? "transcript.dispatch.createTicket.run"
            : "transcript.dispatch.createTicket.done",
        );
      case "edit":
      case "update":
        return t(
          running
            ? "transcript.dispatch.updateTicket.run"
            : "transcript.dispatch.updateTicket.done",
        );
      case "start":
        return t(
          running ? "transcript.dispatch.startTicket.run" : "transcript.dispatch.startTicket.done",
        );
      case "send":
        return t(
          running ? "transcript.dispatch.sendTicket.run" : "transcript.dispatch.sendTicket.done",
        );
      case "pause":
        return t(
          running ? "transcript.dispatch.pauseTicket.run" : "transcript.dispatch.pauseTicket.done",
        );
      case "accept":
        return t(
          running
            ? "transcript.dispatch.acceptTicket.run"
            : "transcript.dispatch.acceptTicket.done",
        );
      case "cancel":
      case "close":
        return t(
          running ? "transcript.dispatch.closeTicket.run" : "transcript.dispatch.closeTicket.done",
        );
      case "delete":
        return t(
          running
            ? "transcript.dispatch.deleteTicket.run"
            : "transcript.dispatch.deleteTicket.done",
        );
      case "read":
      case "inspect":
        return t(
          running ? "transcript.dispatch.readTicket.run" : "transcript.dispatch.readTicket.done",
        );
      case "list":
        return t(
          running ? "transcript.dispatch.listTickets.run" : "transcript.dispatch.listTickets.done",
        );
      default:
        return call.name;
    }
  }
  if (call.name === "ask_user") {
    const kind = nonEmptyString(call.arguments.kind);
    if (kind === "review") {
      return t(
        running
          ? "transcript.dispatch.requestReview.run"
          : "transcript.dispatch.requestReview.done",
      );
    }
    if (kind === "failure") {
      return t(
        running
          ? "transcript.dispatch.reportFailure.run"
          : "transcript.dispatch.reportFailure.done",
      );
    }
    return t(running ? "transcript.dispatch.askUser.run" : "transcript.dispatch.askUser.done");
  }
  if (call.name === "request_review") {
    return t(
      running ? "transcript.dispatch.requestReview.run" : "transcript.dispatch.requestReview.done",
    );
  }
  return call.name;
}

function makeToolsItem(
  keyPrefix: string,
  suffix: string,
  steps: readonly ToolStep[],
  at: number | undefined,
): DisplayItem {
  return {
    kind: "tools",
    key: `${keyPrefix}:tools:${suffix}`,
    steps,
    live: steps.some((s) => isStepLive(s)),
    ...(at ? { at } : {}),
  };
}

function makeDispatchItem(
  keyPrefix: string,
  suffix: string,
  actions: readonly DispatchAction[],
  at: number | undefined,
): DisplayItem {
  return {
    kind: "dispatch",
    key: `${keyPrefix}:dispatch:${suffix}`,
    actions,
    live: actions.some((a) => a.status === "run"),
    ...(at ? { at } : {}),
  };
}

function formatQuestionPrompt(
  questions: readonly { readonly question: string; readonly options?: readonly string[] }[],
): string | undefined {
  const lines: string[] = [];
  for (const q of questions) {
    const text = q.question.trim();
    if (!text) continue;
    lines.push(`- ${text}`);
    if (q.options && q.options.length > 0) {
      const opts = q.options.map((o) => `\`${o.trim()}\``).filter((o) => o.length > 2);
      if (opts.length > 0) lines.push(`  ${opts.join(" · ")}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function resolveDispatchTicketId(call: ExtractedToolCall, details: unknown): TicketId | undefined {
  const explicit = nonEmptyString(call.arguments.ticketId);
  if (explicit && TICKET_ID_RE.test(explicit)) return explicit as TicketId;

  const ticketDetails = parseTicketToolDetails(details);
  const fromTicket =
    ticketRecordFromDetails(ticketDetails)?.id ??
    ticketDetails?.ticketId ??
    ticketDetails?.deletedTicketId;
  if (fromTicket) return fromTicket;

  return parseAskUserToolDetails(details)?.item.ticketId;
}

function resolveDispatchTarget(
  call: ExtractedToolCall,
  details: unknown,
  ticketId: TicketId | undefined,
): string | undefined {
  if (call.name === "ask_user") {
    const askDetails = parseAskUserToolDetails(details);
    if (askDetails) {
      const { payload } = askDetails.item;
      if (payload.kind === "question") {
        if (payload.items.length === 1 && payload.items[0]) {
          return clipSingleLine(payload.items[0].question);
        }
        return t("transcript.dispatch.questionCount", { count: payload.items.length });
      }
      return clipSingleLine(payload.kind === "review" ? payload.summary : payload.message);
    }
    const questions = Array.isArray(call.arguments.questions)
      ? call.arguments.questions
      : undefined;
    if (questions && questions.length > 0) {
      const first = isRecord(questions[0]) ? nonEmptyString(questions[0].question) : undefined;
      if (questions.length === 1 && first) return clipSingleLine(first);
      return t("transcript.dispatch.questionCount", { count: questions.length });
    }
    const raw =
      nonEmptyString(call.arguments.summary) ??
      nonEmptyString(call.arguments.message) ??
      nonEmptyString(call.arguments.ticketId);
    const fallback = raw ? clipSingleLine(raw) : undefined;
    return fallback && fallback !== ticketId ? fallback : undefined;
  }

  const ticketTitle = ticketRecordFromDetails(parseTicketToolDetails(details))?.title;
  const candidate =
    nonEmptyString(call.arguments.title) ??
    ticketTitle ??
    nonEmptyString(call.arguments.summary) ??
    nonEmptyString(call.arguments.ticketId);
  if (!candidate || (ticketId && candidate === ticketId)) return undefined;
  return candidate;
}

function extractDispatchPromptText(
  call: ExtractedToolCall,
  askDetails: AskUserToolDetails | undefined,
): string | undefined {
  if (call.name === "ask_user") {
    if (askDetails) {
      const { payload } = askDetails.item;
      if (payload.kind === "question") return formatQuestionPrompt(payload.items);
      if (payload.kind === "review") return payload.summary;
      return payload.detail ? `${payload.message}\n\n${payload.detail}` : payload.message;
    }
    const questions = Array.isArray(call.arguments.questions)
      ? call.arguments.questions.filter(isRecord).map((q) => ({
          question: nonEmptyString(q.question) ?? "",
          options: Array.isArray(q.options)
            ? q.options.filter((o): o is string => typeof o === "string")
            : undefined,
        }))
      : undefined;
    const fromQuestions = questions ? formatQuestionPrompt(questions) : undefined;
    if (fromQuestions) return fromQuestions;
    const summary = nonEmptyString(call.arguments.summary);
    if (summary) return summary;
    const message = nonEmptyString(call.arguments.message);
    const detail = nonEmptyString(call.arguments.detail);
    return message && detail ? `${message}\n\n${detail}` : (message ?? detail);
  }
  if (call.name === "ticket") {
    const action = nonEmptyString(call.arguments.action);
    if (action === "start") return nonEmptyString(call.arguments.prompt);
    if (action === "send") return nonEmptyString(call.arguments.message);
    if (action === "accept" || action === "cancel" || action === "close") {
      return nonEmptyString(call.arguments.note);
    }
  }
  return undefined;
}

function buildDispatchAction(
  call: ExtractedToolCall,
  status: ToolStep["status"],
  result: ToolResultRecord | undefined,
  details: unknown,
): DispatchAction {
  const askDetails = parseAskUserToolDetails(details);
  const ticketId = resolveDispatchTicketId(call, details);
  const target = resolveDispatchTarget(call, details, ticketId);
  const promptText = extractDispatchPromptText(call, askDetails);
  const action = nonEmptyString(call.arguments.action);
  const running = isStepLive(status);
  return {
    id: call.id,
    tool: call.name,
    ...(action ? { action } : {}),
    verb: dispatchVerb(call, running),
    ...(target ? { target } : {}),
    ...(ticketId ? { ticketId } : {}),
    ...(result?.text ? { detail: result.text } : {}),
    ...(details !== undefined ? { details } : {}),
    ...(promptText ? { promptText } : {}),
    ...(result?.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    ...(result?.diagnostics && result.diagnostics.length > 0
      ? { diagnostics: result.diagnostics }
      : {}),
    status: running ? "run" : status === "error" ? "err" : "ok",
  };
}

function extractEditPatchDetails(details: unknown): {
  readonly patch?: string;
  readonly firstChangedLine?: number;
} {
  if (!isRecord(details)) return {};
  const patch =
    typeof details.patch === "string" && details.patch.trim().length > 0
      ? details.patch
      : undefined;
  const firstChangedLine =
    typeof details.firstChangedLine === "number" && Number.isFinite(details.firstChangedLine)
      ? details.firstChangedLine
      : undefined;
  return {
    ...(patch !== undefined ? { patch } : {}),
    ...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
  };
}

function extractCodemodeDetailsCalls(details: unknown): readonly NestedToolCallView[] | undefined {
  if (!isRecord(details) || !Array.isArray(details.calls)) return undefined;
  const out: NestedToolCallView[] = [];
  for (const entry of details.calls) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const status =
      entry.status === "ok" ||
      entry.status === "error" ||
      entry.status === "cancelled" ||
      entry.status === "running"
        ? entry.status
        : "ok";
    const id =
      typeof entry.id === "number" || typeof entry.id === "string"
        ? String(entry.id)
        : String(out.length + 1);
    const argsText = typeof entry.args === "string" ? entry.args : undefined;
    let parsedArgs: Record<string, unknown> | undefined;
    if (argsText) {
      try {
        const parsed: unknown = JSON.parse(argsText);
        if (isRecord(parsed)) parsedArgs = parsed;
      } catch {
        // args may be truncated JSON
      }
    }
    out.push({
      id,
      name: entry.name,
      ...(parsedArgs ? { arguments: parsedArgs } : {}),
      ...(argsText ? { argsText } : {}),
      status,
      ...(typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
        ? { durationMs: entry.durationMs }
        : {}),
      ...(typeof entry.error === "string" && entry.error.length > 0 ? { error: entry.error } : {}),
    });
  }
  return out;
}

export function buildToolCallItems(
  scope: number | string,
  calls: readonly (ExtractedToolCall & { readonly label?: string })[],
  resultsByCallId: ReadonlyMap<string, ToolResultRecord>,
  liveToolsById: ReadonlyMap<string, ToolStep>,
  at: number | undefined,
): DisplayItem[] {
  const keyPrefix = typeof scope === "number" ? `e:${scope}` : scope;
  const items: DisplayItem[] = [];
  let genericSteps: ToolStep[] = [];
  let dispatchActions: DispatchAction[] = [];

  const flushGeneric = (suffix: string) => {
    if (genericSteps.length === 0) return;
    items.push(makeToolsItem(keyPrefix, suffix, genericSteps, at));
    genericSteps = [];
  };
  const flushDispatch = (suffix: string) => {
    if (dispatchActions.length === 0) return;
    items.push(makeDispatchItem(keyPrefix, suffix, dispatchActions, at));
    dispatchActions = [];
  };

  for (const call of calls) {
    const result = resultsByCallId.get(call.id);
    const slot = liveToolsById.get(call.id);
    const diagnostics = result?.diagnostics ?? slot?.diagnostics;
    const details = result?.details ?? slot?.details;
    const durationMs =
      result?.durationMs !== undefined
        ? result.durationMs
        : at !== undefined && result?.at !== undefined && result.at > at
          ? result.at - at
          : undefined;
    const status: ToolStep["status"] = result
      ? result.isError
        ? "error"
        : "done"
      : slot
        ? slot.status
        : "pending";

    const bucket = resolveToolPresenter(call.name, call.namespace).bucket(call.arguments);

    if (bucket === "shell") {
      flushGeneric(call.id);
      flushDispatch(call.id);
      const shellDetails = parseShellToolDetails(details);
      const command =
        shellDetails?.command ??
        (typeof call.arguments.command === "string" ? call.arguments.command : call.name);
      const output = result?.text ?? slot?.streamingOutput ?? "";
      items.push({
        kind: "bash",
        key: `${keyPrefix}:bash:${call.id}`,
        shell: shellDetails?.shell ?? (call.name === "powershell" ? "powershell" : "bash"),
        command,
        status: status === "done" ? "ok" : status === "error" ? "err" : "run",
        output,
        ...(shellDetails?.exitCode !== undefined ? { exitCode: shellDetails.exitCode } : {}),
        ...(shellDetails?.taskId !== undefined ? { backgroundTaskId: shellDetails.taskId } : {}),
        ...(shellDetails?.spillPath !== undefined
          ? { fullOutputPath: shellDetails.spillPath }
          : {}),
        ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(at ? { at } : {}),
      });
      continue;
    }

    if (bucket === "edit") {
      flushGeneric(call.id);
      flushDispatch(call.id);
      const action: "edit" | "write" = call.name === "write" ? "write" : "edit";
      const path = typeof call.arguments.path === "string" ? call.arguments.path : call.name;
      const { diff, added, removed } = buildEditDiff(action, call.arguments);
      const patchDetails = action === "edit" ? extractEditPatchDetails(details) : {};
      const writeContent =
        action === "write" && typeof call.arguments.content === "string"
          ? call.arguments.content
          : undefined;
      items.push({
        kind: "edit",
        key: `${keyPrefix}:edit:${call.id}`,
        action,
        path,
        status: status === "done" ? "ok" : status === "error" ? "err" : "run",
        diff,
        ...patchDetails,
        ...(writeContent !== undefined ? { content: writeContent } : {}),
        added,
        removed,
        ...(result?.isError ? { error: result.text } : {}),
        ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(at ? { at } : {}),
      });
      continue;
    }

    if (bucket === "dispatch") {
      flushGeneric(call.id);
      dispatchActions.push(buildDispatchAction(call, status, result, details));
      continue;
    }

    flushDispatch(call.id);
    const detailNestedCalls =
      call.name === "codemode" ? extractCodemodeDetailsCalls(details) : undefined;
    const nestedCalls = detailNestedCalls ?? slot?.nestedCalls;
    genericSteps.push({
      id: call.id,
      name: call.name,
      label: call.label ?? formatToolLabel(call.name, call.arguments),
      ...(call.namespace ? { namespace: call.namespace } : {}),
      arguments: call.arguments,
      ...(call.argumentsError ? { argumentsError: call.argumentsError } : {}),
      status,
      ...(result ? { outputText: result.text, isError: result.isError } : {}),
      ...(result?.images && result.images.length > 0 ? { images: result.images } : {}),
      ...(details !== undefined ? { details } : {}),
      ...(nestedCalls && nestedCalls.length > 0 ? { nestedCalls } : {}),
      ...(slot?.streamingOutput !== undefined ? { streamingOutput: slot.streamingOutput } : {}),
      ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  }

  flushGeneric("end");
  flushDispatch("end");
  return items;
}
