import type { TicketId } from "@eevee/protocol";
import { t } from "../i18n.ts";
import { isRecord } from "../object.ts";
import { type ExtractedToolCall, formatToolLabel } from "./content.ts";
import type {
  ActivityCount,
  ActivityKind,
  DiffLine,
  DispatchAction,
  DisplayItem,
  NestedToolCallView,
  ToolDiagnosticItem,
  ToolStep,
  UserImagePart,
} from "./types.ts";

export { formatToolLabel } from "./content.ts";

export type ToolResultRecord = {
  readonly text: string;
  readonly isError: boolean;
  readonly images?: readonly UserImagePart[];
  readonly details?: unknown;
  readonly diagnostics?: readonly ToolDiagnosticItem[];
  readonly durationMs?: number;
  readonly at?: number;
};

const DISPATCH_TOOLS = new Set(["ticket", "ask_user", "request_review", "inbox"]);
const TICKET_ID_PATTERN = /^ticket-[a-z0-9]{6}$/;
const TICKET_ID_IN_TEXT_PATTERN = /\b(ticket-[a-z0-9]{6})\b/;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isDispatchCall(call: ExtractedToolCall): boolean {
  if (!DISPATCH_TOOLS.has(call.name)) return false;
  if (call.name === "ticket") {
    const action = nonEmptyString(call.arguments.action);
    if (action === "todos") return false;
    if (action === "read" && nonEmptyString(call.arguments.ticketId) === undefined) return false;
  }
  return true;
}

export function toolActivity(name: string): ActivityKind {
  const n = name.toLowerCase();
  if (n === "read" || n === "ls" || n === "find" || n === "grep") return "read";
  if (n === "edit" || n === "write") return "edit";
  if (n === "bash" || n === "powershell") return "commands";
  if (n === "zoom" || n === "search") return "memory";
  if (n === "tool_search") return "search";
  if (n === "codemode") return "scripts";
  return "tools";
}

export function activitySummary(counts: readonly ActivityCount[]): string {
  const sorted = [...counts].sort((a, b) => b.count - a.count);
  const parts = sorted.slice(0, 3).map((c) => {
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
  });
  return parts.join(" · ");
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
  switch (call.name) {
    case "ask_user": {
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
    case "request_review":
      return t(
        running
          ? "transcript.dispatch.requestReview.run"
          : "transcript.dispatch.requestReview.done",
      );
    default:
      return call.name;
  }
}

function isStepLive(status: ToolStep["status"]): boolean {
  return (
    status === "pending" || status === "running" || status === "sleeping" || status === "waiting"
  );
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
    live: steps.some((s) => isStepLive(s.status)),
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

const TICKET_QUOTED_TITLE_RE = /\bticket-[a-z0-9]{6}\s+\("([^"\n]+)"/;
const TICKET_HEADING_TITLE_RE = /^#\s+Ticket\s+ticket-[a-z0-9]{6}\s*:\s*([^\n]+)$/m;

function extractTitleFromTicketResult(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const quoted = text.match(TICKET_QUOTED_TITLE_RE)?.[1]?.trim();
  if (quoted) return quoted;
  const heading = text.match(TICKET_HEADING_TITLE_RE)?.[1]?.trim();
  return heading || undefined;
}

function clipSingleLine(text: string, max = 96): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function resolveDispatchTarget(
  call: ExtractedToolCall,
  result: ToolResultRecord | undefined,
  ticketId: TicketId | undefined,
): string | undefined {
  if (call.name === "ask_user") {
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
  const candidate =
    nonEmptyString(call.arguments.title) ??
    extractTitleFromTicketResult(result?.text) ??
    nonEmptyString(call.arguments.summary) ??
    nonEmptyString(call.arguments.ticketId);
  if (!candidate) return undefined;
  if (ticketId && candidate === ticketId) return undefined;
  return candidate;
}

function extractDispatchPromptText(call: ExtractedToolCall): string | undefined {
  if (call.name === "ask_user") {
    const questions = Array.isArray(call.arguments.questions)
      ? call.arguments.questions
      : undefined;
    if (questions && questions.length > 0) {
      const lines: string[] = [];
      for (const q of questions) {
        if (!isRecord(q)) continue;
        const text = nonEmptyString(q.question);
        if (!text) continue;
        lines.push(`- ${text}`);
        if (Array.isArray(q.options) && q.options.length > 0) {
          const opts = q.options
            .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
            .map((o) => `\`${o.trim()}\``);
          if (opts.length > 0) lines.push(`  ${opts.join(" · ")}`);
        }
      }
      if (lines.length > 0) return lines.join("\n");
    }
    const summary = nonEmptyString(call.arguments.summary);
    if (summary) return summary;
    const message = nonEmptyString(call.arguments.message);
    const detail = nonEmptyString(call.arguments.detail);
    if (message && detail) return `${message}\n\n${detail}`;
    return message ?? detail;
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

function resolveDispatchTicketId(
  call: ExtractedToolCall,
  result: ToolResultRecord | undefined,
): TicketId | undefined {
  const explicit = nonEmptyString(call.arguments.ticketId);
  if (explicit && TICKET_ID_PATTERN.test(explicit)) return explicit as TicketId;
  const fromResult = result?.text.match(TICKET_ID_IN_TEXT_PATTERN)?.[1];
  return fromResult ? (fromResult as TicketId) : undefined;
}

function buildDispatchAction(
  call: ExtractedToolCall,
  status: ToolStep["status"],
  result: ToolResultRecord | undefined,
): DispatchAction {
  const ticketId = resolveDispatchTicketId(call, result);
  const target = resolveDispatchTarget(call, result, ticketId);
  const promptText = extractDispatchPromptText(call);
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
    ...(promptText ? { promptText } : {}),
    ...(result?.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    ...(result?.diagnostics && result.diagnostics.length > 0
      ? { diagnostics: result.diagnostics }
      : {}),
    status: running ? "run" : status === "error" ? "err" : "ok",
  };
}

const EXIT_CODE_RE = /exited with code (-?\d+)/i;
const FULL_OUTPUT_RE = /^Full output:\s*(.+)$/i;
const BG_TASK_ID_RE = /(?:Started|Queued|moved to) background task ([A-Za-z0-9_-]+)/i;

function extractShellMetadata(
  output: string,
  diagnostics: readonly ToolDiagnosticItem[] | undefined,
): {
  readonly exitCode?: number;
  readonly backgroundTaskId?: string;
  readonly fullOutputPath?: string;
} {
  let exitCode: number | undefined;
  let fullOutputPath: string | undefined;
  for (const diag of diagnostics ?? []) {
    if (diag.code === "exit_code" || EXIT_CODE_RE.test(diag.message)) {
      const m = diag.message.match(EXIT_CODE_RE);
      if (m?.[1] !== undefined) {
        const parsed = Number.parseInt(m[1], 10);
        if (Number.isFinite(parsed)) exitCode = parsed;
      }
    }
    if (diag.code === "full_output") {
      const m = diag.message.match(FULL_OUTPUT_RE);
      if (m?.[1]) fullOutputPath = m[1].trim();
    }
  }
  const bgMatch = output.match(BG_TASK_ID_RE);
  const backgroundTaskId = bgMatch?.[1];
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(backgroundTaskId !== undefined ? { backgroundTaskId } : {}),
    ...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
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
    const idVal =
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
      id: idVal,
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

    if (call.name === "bash" || call.name === "powershell") {
      if (genericSteps.length > 0) {
        items.push(makeToolsItem(keyPrefix, call.id, genericSteps, at));
        genericSteps = [];
      }
      if (dispatchActions.length > 0) {
        items.push(makeDispatchItem(keyPrefix, call.id, dispatchActions, at));
        dispatchActions = [];
      }
      const command =
        typeof call.arguments.command === "string" ? call.arguments.command : call.name;
      const output = result?.text ?? slot?.streamingOutput ?? "";
      const shellMeta = extractShellMetadata(output, diagnostics);
      items.push({
        kind: "bash",
        key: `${keyPrefix}:bash:${call.id}`,
        shell: call.name === "powershell" ? "powershell" : "bash",
        command,
        status: status === "done" ? "ok" : status === "error" ? "err" : "run",
        output,
        ...shellMeta,
        ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(at ? { at } : {}),
      });
      continue;
    }

    if (call.name === "edit" || call.name === "write") {
      if (genericSteps.length > 0) {
        items.push(makeToolsItem(keyPrefix, call.id, genericSteps, at));
        genericSteps = [];
      }
      if (dispatchActions.length > 0) {
        items.push(makeDispatchItem(keyPrefix, call.id, dispatchActions, at));
        dispatchActions = [];
      }
      const path = typeof call.arguments.path === "string" ? call.arguments.path : call.name;
      const { diff, added, removed } = buildEditDiff(call.name, call.arguments);
      const patchDetails = call.name === "edit" ? extractEditPatchDetails(details) : {};
      const writeContent =
        call.name === "write" && typeof call.arguments.content === "string"
          ? call.arguments.content
          : undefined;
      items.push({
        kind: "edit",
        key: `${keyPrefix}:edit:${call.id}`,
        action: call.name,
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

    if (isDispatchCall(call)) {
      if (genericSteps.length > 0) {
        items.push(makeToolsItem(keyPrefix, call.id, genericSteps, at));
        genericSteps = [];
      }
      dispatchActions.push(buildDispatchAction(call, status, result));
      continue;
    }

    if (dispatchActions.length > 0) {
      items.push(makeDispatchItem(keyPrefix, call.id, dispatchActions, at));
      dispatchActions = [];
    }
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

  if (genericSteps.length > 0) items.push(makeToolsItem(keyPrefix, "end", genericSteps, at));
  if (dispatchActions.length > 0) {
    items.push(makeDispatchItem(keyPrefix, "end", dispatchActions, at));
  }
  return items;
}
