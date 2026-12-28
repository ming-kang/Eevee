import { BackgroundTaskId, TicketId, WorkerId } from "@eevee/protocol";
import type { Locale, LocaleKey } from "./i18n-core.ts";
import { type EditLine, editEvidence } from "./tool-evidence-edit.ts";
import { toolResults } from "./tool-results.ts";
import type { ToolStep } from "./transcript.ts";
import { asRecord, isShell, summarizeArguments, toolAction } from "./transcript-tools.ts";

const MAX_LINES = 10;
const MAX_CHARS = 2_048;

export function previewText(source: string, tail = false) {
  const part = tail ? source.slice(-MAX_CHARS) : source.slice(0, MAX_CHARS);
  const lines = part.split("\n");
  const shown = tail ? lines.slice(-MAX_LINES) : lines.slice(0, MAX_LINES);
  const text = shown.join("\n").toWellFormed();
  return { text, shortened: text.length !== source.length };
}

export function editPreview(lines: EditLine[]) {
  const first = lines.findIndex((line) => line.kind === "add" || line.kind === "del");
  const start = Math.max(0, Math.min(first - 3, lines.length - MAX_LINES));
  let shortened = false;
  const shown = lines.slice(start, start + MAX_LINES).map((line) => {
    if (line.text.length <= 512) return line;
    shortened = true;
    return { ...line, text: `${line.text.slice(0, 512).toWellFormed()}…` };
  });
  return { shown, shortened, remaining: lines.length - shown.length };
}

export function nestedPreview(calls: readonly ToolStep[], count: number, matchKey?: string) {
  const failures: ToolStep[] = [];
  const others: ToolStep[] = [];
  for (const call of calls) (call.status === "failed" ? failures : others).push(call);
  const limit = count || Math.min(failures.length, 3);
  return failures.concat(others).filter((call, index) => index < limit || call.key === matchKey);
}

export function backgroundTask(step: ToolStep) {
  if (step.name === "tasks" && BackgroundTaskId.is(step.args?.taskId)) return step.args.taskId;
  const details = asRecord(step.details);
  if (isShell(step.name) && details.backgrounded === true && BackgroundTaskId.is(details.taskId))
    return details.taskId;
}

function inputPreview(
  step: ToolStep,
): { text: string; label?: LocaleKey; replacesReceipt?: boolean } | undefined {
  const { name, args, status } = step;
  if (!args) return;
  if (name === "write" && typeof args.content === "string") {
    return {
      text: args.content,
      label: status === "done" ? "Written content" : "Requested content",
      replacesReceipt: true,
    };
  }
  if (name === "ticket" && args.action === "open" && typeof args.content === "string")
    return { text: args.content, replacesReceipt: TicketId.is(asRecord(step.details).ticketId) };
  if (name === "ticket" && Array.isArray(args.guidance)) {
    const lines = args.guidance.flatMap((item) => {
      const { workerId, message } = asRecord(item);
      return typeof workerId === "string" && typeof message === "string" && message.trim()
        ? [`${workerId}: ${message}`]
        : [];
    });
    if (lines.length) return { text: lines.join("\n") };
  }
  if (name === "worker" && args.action === "start" && typeof args.prompt === "string") {
    return { text: args.prompt, replacesReceipt: WorkerId.is(asRecord(step.details).workerId) };
  }
  if (
    (name === "message_router" || (name === "worker" && args.action === "send")) &&
    typeof args.message === "string"
  ) {
    return { text: args.message, replacesReceipt: true };
  }
  if (name.startsWith("mcp__") || toolAction(name, step) === undefined) {
    const text = summarizeArguments(args);
    if (text) return { text, label: "Arguments" };
  }
}

export function stepContent(step: ToolStep, locale: Locale = "en") {
  const { name, args, status } = step;
  const shell = isShell(name);
  const command = shell && typeof args?.command === "string" ? args.command : "";
  const code = step.runsCode && typeof args?.code === "string" ? args.code : "";
  const edit = editEvidence(step);
  const input = inputPreview(step);
  const receipt =
    status === "done" &&
    ((edit && !edit.requested) ||
      input?.replacesReceipt ||
      (shell && args?.async === true && backgroundTask(step)));
  const results = toolResults(step, locale);
  const output = receipt || results ? "" : step.output;
  return { command, code, input, edit, output, results };
}
