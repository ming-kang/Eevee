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
  ToolDiagnosticItem,
  ToolStep,
} from "./types.ts";

export { formatToolLabel } from "./content.ts";

export type ToolResultRecord = {
  readonly text: string;
  readonly isError: boolean;
  readonly diagnostics?: readonly ToolDiagnosticItem[];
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
    case "ask_user":
      return t(running ? "transcript.dispatch.askUser.run" : "transcript.dispatch.askUser.done");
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

function resolveDispatchTarget(call: ExtractedToolCall): string | undefined {
  return (
    nonEmptyString(call.arguments.ticketId) ??
    nonEmptyString(call.arguments.title) ??
    nonEmptyString(call.arguments.summary)
  );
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
  const target = resolveDispatchTarget(call);
  const ticketId = resolveDispatchTicketId(call, result);
  const running = isStepLive(status);
  return {
    id: call.id,
    tool: call.name,
    verb: dispatchVerb(call, running),
    ...(target ? { target } : {}),
    ...(ticketId ? { ticketId } : {}),
    ...(result?.text ? { detail: result.text.slice(0, 260) } : {}),
    status: running ? "run" : status === "error" ? "err" : "ok",
  };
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
    const durationMs =
      at !== undefined && result?.at !== undefined && result.at > at ? result.at - at : undefined;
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
      items.push({
        kind: "bash",
        key: `${keyPrefix}:bash:${call.id}`,
        command,
        status: status === "done" ? "ok" : status === "error" ? "err" : "run",
        output: result?.text ?? slot?.streamingOutput ?? "",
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
      items.push({
        kind: "edit",
        key: `${keyPrefix}:edit:${call.id}`,
        action: call.name,
        path,
        status: status === "done" ? "ok" : status === "error" ? "err" : "run",
        diff,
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
    genericSteps.push({
      id: call.id,
      name: call.name,
      label: call.label ?? formatToolLabel(call.name, call.arguments),
      arguments: call.arguments,
      status,
      ...(result ? { outputText: result.text, isError: result.isError } : {}),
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
