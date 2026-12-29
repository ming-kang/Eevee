import { guidePath, parseEeveeRef, TicketId, WorkerId } from "@eevee/protocol";
import { historyHeading } from "./history-heading.ts";
import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import { formatRunError } from "./run-feedback.ts";
import { backgroundTask, editPreview, previewText, stepContent } from "./tool-evidence.ts";
import { recordedChanges, ticketEditNoop } from "./tool-evidence-edit.ts";
import { resultText } from "./tool-results.ts";
import {
  isThoughtStep,
  isToolStep,
  type Prose,
  type ToolStep,
  toolAnchor,
  type Worked,
  type WorkedStep,
} from "./transcript.ts";
import { entryIdFromKey } from "./transcript-history.ts";
import {
  asRecord,
  isShell,
  readRange,
  toolAction,
  toolInProgress,
  toolSummary,
} from "./transcript-tools.ts";

import { BREAK } from "./visible-text.ts";

export { recordedChanges as stepChanges, stepContent };

type Activity = { label: LocaleKey; single?: LocaleKey; subject?: string };

function counted(single: LocaleKey, label: LocaleKey, subject?: string): Activity {
  return { label, single, subject };
}

function text(args: ToolStep["args"], key: string) {
  const value = args?.[key];
  return typeof value === "string" && value ? value : undefined;
}

function stepActivity(step: ToolStep): Activity {
  const { key, name, args, status, details } = step;
  if (status !== "done") return counted("Called 1 tool", "Called {count} tools");
  const action = text(args, "action");
  const path = text(args, "path");
  const ticketId = text(args, "ticketId");
  switch (name) {
    case "read":
      if (path?.startsWith("eevee:")) {
        if (guidePath(path) !== undefined) return { label: "Read the GenUI guide" };
        switch (parseEeveeRef(path)?.kind) {
          case "ticket":
            return { label: "Checked tickets" };
          case "worker":
            return { label: "Checked Workers" };
          case "message":
            return { label: "Read history" };
        }
      }
      return counted("Read 1 file", "Read {count} files", path);
    case "edit":
    case "write":
      return counted("Edited 1 file", "Edited {count} files", path);
    case "powershell":
    case "bash":
      if (asRecord(details).backgrounded === true) return { label: "Sent to background" };
      return counted("Ran 1 command", "Ran {count} commands");
    case "grep":
    case "find":
    case "ls":
      return { label: "Searched files" };
    case "tool_search":
      return { label: "Searched tools" };
    case "ticket":
      switch (action) {
        case "open":
          return ticketId
            ? counted("Reopened 1 ticket", "Reopened {count} tickets", ticketId)
            : counted("Created 1 ticket", "Created {count} tickets");
        case "edit":
          if (ticketEditNoop(step)) return { label: "Checked tickets" };
          return counted("Updated 1 ticket", "Updated {count} tickets", ticketId);
        case "close":
          return counted("Closed 1 ticket", "Closed {count} tickets", ticketId);
        default:
          return { label: "Checked tickets" };
      }
    case "worker": {
      const id = text(args, "workerId") ?? key;
      if (action === "start") return counted("Started 1 Worker", "Started {count} Workers");
      if (action === "send") return counted("Messaged 1 Worker", "Messaged {count} Workers", id);
      if (action === "close") return { label: "Requested Worker closure" };
      return { label: "Checked Workers" };
    }
    case "message_router":
      return { label: "Messaged Router" };
    case "tasks":
      return action === "kill" ? { label: "Requested task stop" } : { label: "Checked tasks" };
    case "history":
      if (action === "mark") return { label: "Marked message" };
      if (action === "unmark") return { label: "Removed message mark" };
      return { label: "Checked history" };
    case "ask_user":
      return { label: "Asked you" };
    case "codemode":
      return { label: "Ran code" };
    default:
      return counted("Called 1 tool", "Called {count} tools");
  }
}

export function summarizeWork(
  steps: readonly WorkedStep[],
  limit = 3,
  locale: Locale = "en",
): string {
  const groups = new Map<LocaleKey, { single?: LocaleKey; subjects: Set<string> }>();
  for (const step of steps) {
    if (isThoughtStep(step)) continue;
    const { label, single, subject } = stepActivity(step);
    const group = groups.get(label) ?? { single, subjects: new Set<string>() };
    group.subjects.add(subject ?? step.key);
    groups.set(label, group);
  }
  const shown = [...groups].slice(0, limit).map(([label, { single, subjects }], index) => {
    const count = subjects.size;
    const phrase = translate(locale, count === 1 && single ? single : label, { count });
    return index > 0 && locale === "en" ? phrase.charAt(0).toLowerCase() + phrase.slice(1) : phrase;
  });
  const hidden = groups.size - shown.length;
  const summary = shown.join(locale === "zh-CN" ? "，" : ", ");
  return hidden > 0 ? `${summary} +${hidden}` : summary;
}

export function failedSteps(steps: readonly WorkedStep[]): number {
  return steps.filter((step) => isToolStep(step) && step.status === "failed").length;
}

export function toolRecordTarget(step: ToolStep) {
  if (step.args === undefined || !step.key) return;
  const anchor = toolAnchor(step);
  if (!anchor) return;
  const entryId = entryIdFromKey(anchor);
  if (entryId !== undefined) return { entryId, toolCallId: step.key, anchor };
}

export function hasToolMatch(step: ToolStep, matchKey?: string): boolean {
  if (!matchKey) return false;
  return (step.children ?? []).some(
    (child) => child.key === matchKey || hasToolMatch(child, matchKey),
  );
}

export function isWorkerDelegation(item: Pick<Prose, "kind" | "from" | "references">): boolean {
  if (item.kind !== "notice" || item.from !== "router") return false;
  const first = item.references?.[0];
  return first?.kind === "ticket" && TicketId.is(first.detail);
}

export function defaultWorkedOpen(item: Pick<Worked, "live" | "autoOpen" | "steps">): boolean {
  if (item.live) return true;
  if (!item.autoOpen) return false;
  if (item.steps.some((step) => isToolStep(step) && step.status === "waiting")) return true;
  const lastTool = item.steps.findLast(isToolStep);
  return lastTool?.status === "failed" || lastTool?.status === "unpaired";
}

export function workedGroupOpen(
  item: Pick<Worked, "live" | "autoOpen" | "steps">,
  userChoice?: boolean,
  revealingMatch = false,
): boolean {
  if (revealingMatch) return true;
  return userChoice ?? defaultWorkedOpen(item);
}

export function chatWorkOpen(item: Worked, tools: boolean, thoughts: boolean, matchKey?: string) {
  const matchesThought =
    matchKey !== undefined &&
    (matchKey === "thought:streaming" ||
      item.steps.some((step) => isThoughtStep(step) && step.key === matchKey));
  return {
    tools: tools || (matchKey !== undefined && !matchesThought),
    thoughts: thoughts || matchesThought,
  };
}

export type DispatchedWorker = {
  readonly key: string;
  readonly workerId: WorkerId;
  readonly ticketId: TicketId;
  readonly title?: string;
};

export function dispatchedWorkers(steps: readonly WorkedStep[]): DispatchedWorker[] {
  const seen = new Set<WorkerId>();
  const dispatched: DispatchedWorker[] = [];
  for (const step of steps) {
    if (!isToolStep(step) || step.name !== "worker" || step.args?.action !== "start") continue;
    if (step.status !== "done" || typeof step.details !== "object" || step.details === null)
      continue;
    const { workerId, ticketId } = step.details as { workerId?: unknown; ticketId?: unknown };
    if (!WorkerId.is(workerId) || !TicketId.is(ticketId) || seen.has(workerId)) continue;
    seen.add(workerId);
    const title = text(step.args, "title");
    dispatched.push({ key: step.key, workerId, ticketId, ...(title && { title }) });
  }
  return dispatched;
}

const stepStatuses: Partial<Record<ToolStep["status"], LocaleKey>> = {
  sleeping: "Sleeping",
  waiting: "Waiting",
  failed: "Failed",
  unpaired: "No result",
};

const EXIT_LINE =
  /^(?:(?:command|process) )?exit(?:ed)?(?: with)?(?: code)?\s*[:=]?\s*(-?\d+)\.?$/i;

function reportsExit(line: string, code: unknown) {
  return typeof code === "number" && Number(EXIT_LINE.exec(line.trim())?.[1]) === code;
}

export function stepStatus(
  { status, name, details }: Pick<ToolStep, "status" | "name" | "details">,
  locale: Locale = "en",
  visibleOutput?: string,
): string | undefined {
  if (status === "unpaired") return translate(locale, "No result");
  const shell = isShell(name) ? asRecord(details) : {};
  if (shell.timedOut === true) return translate(locale, "Timed out");
  if (shell.aborted === true) return translate(locale, "Cancelled");
  const code = shell.exitCode;
  if (typeof code === "number" && code !== 0) {
    if (visibleOutput?.split("\n").some((line) => reportsExit(line, code))) return undefined;
    return translate(locale, "Exit code {code}", { code });
  }
  const label = stepStatuses[status];
  return label && translate(locale, label);
}

const searchPreviews = new WeakMap<ToolStep, { locale: Locale; value: string }>();

export function stepSearchText(step: ToolStep, locale: Locale = "en"): string {
  const cached = searchPreviews.get(step);
  if (cached?.locale === locale) return cached.value;
  const { label, detail } = stepHeading(step, locale);
  const { command, code, input, edit, output, results } = stepContent(step, locale);
  const shown = previewText(output, isShell(step.name)).text;
  const notes = toolNotes(step, shown);
  const value = [
    label,
    command ? previewText(command).text : detail,
    input && previewText(input.text).text,
    edit &&
      editPreview(edit.lines)
        .shown.map((line) => line.text)
        .join("\n"),
    shown,
    results && resultText(results, locale),
    previewText(code).text,
    backgroundTask(step),
    ...notes.errors,
    ...notes.warnings,
  ]
    .filter(Boolean)
    .join(BREAK);
  searchPreviews.set(step, { locale, value });
  return value;
}

export const lastLine = (output: string) => output.trimEnd().split("\n").at(-1)?.trim() ?? "";

export function failureOutcome(
  step: Pick<ToolStep, "name" | "status" | "output" | "details">,
  locale: Locale = "en",
): { status?: string; line: string } {
  const status = stepStatus(step, locale);
  const code = isShell(step.name) ? asRecord(step.details).exitCode : undefined;
  for (const part of formatRunError(step.output).message.split("\n")) {
    const line = part.trim();
    if (line && line !== status && !line.startsWith("at ") && !reportsExit(line, code))
      return { status, line };
  }
  return { status, line: "" };
}

const partialCodes = new Set([
  "truncated",
  "nested_output_truncated",
  "entry_limit",
  "result_limit",
  "listing_truncated",
  "lines_truncated",
  "match_limit",
]);

export function toolNotes(
  step: Pick<ToolStep, "output" | "details" | "diagnostics">,
  visibleOutput = step.output,
): {
  errors: string[];
  warnings: string[];
  partial: boolean;
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const details = asRecord(step.details);
  let partial =
    details.truncated === true ||
    asRecord(details.truncation).truncated === true ||
    details.linesTruncated === true ||
    typeof details.matchLimitReached === "number";
  const exitCode = details.exitCode;
  for (const diagnostic of step.diagnostics ?? []) {
    const message = diagnostic.message.trim();
    if (!message) continue;
    if (diagnostic.code && partialCodes.has(diagnostic.code)) {
      partial = true;
      if (diagnostic.severity !== "error") continue;
    }
    if (diagnostic.severity === "info") continue;
    if (
      typeof exitCode === "number" &&
      (diagnostic.code === "exit_code" || reportsExit(message, exitCode))
    )
      continue;
    if (visibleOutput.includes(message)) continue;
    if (diagnostic.severity === "error") {
      if (!errors.includes(message)) errors.push(message);
    } else if (!warnings.includes(message)) {
      warnings.push(message);
    }
  }
  return { errors, warnings, partial };
}

export function stepHeading(
  step: ToolStep,
  locale: Locale = "en",
): { label: string; detail: string; mono: boolean } {
  const inProgress = toolInProgress(step.status);
  const path = text(step.args, "path");
  const uncertain = step.status === "failed" || step.status === "unpaired";
  if (step.runsCode) {
    const count = step.children?.length ?? 0;
    return {
      label: [
        uncertain ? step.name : translate(locale, inProgress ? "Running code" : "Ran code"),
        translate(locale, "{count} tool calls", { count }),
      ].join(" · "),
      detail: "",
      mono: false,
    };
  }
  if (isShell(step.name)) {
    const outcome = asRecord(step.details).backgrounded === true ? "Sent to background" : "Ran";
    return {
      label: translate(locale, uncertain ? "Command" : inProgress ? "Running" : outcome),
      detail: text(step.args, "command") ?? text(asRecord(step.details), "command") ?? "",
      mono: true,
    };
  }
  const label = toolAction(step.name, step, locale);
  if (label === undefined) return { label: step.name, detail: "", mono: false };
  if (step.name === "history" && (step.args?.action === "browse" || step.args?.action === "search"))
    return historyHeading(step, label, locale);
  if (uncertain) {
    const action = text(step.args, "action");
    const title =
      step.name === "ticket" && action === "edit"
        ? translate(locale, "Edit ticket")
        : [step.name, action].filter(Boolean).join(" ");
    const detail =
      path ??
      text(step.args, "workerId") ??
      text(step.args, "ticketId") ??
      text(step.args, "pattern") ??
      text(step.args, "taskId") ??
      "";
    return { label: title, detail, mono: false };
  }
  if (ticketEditNoop(step)) {
    return { label: translate(locale, "Ticket"), detail: toolSummary(step), mono: false };
  }
  if (step.name === "ticket" && step.args?.action === "open" && step.status === "done") {
    const { ticketId, title } = asRecord(step.details);
    if (TicketId.is(ticketId))
      return { label, detail: [ticketId, title].filter(Boolean).join(" · "), mono: false };
  }
  if (step.name === "message_router" || (step.name === "worker" && step.args?.action === "send")) {
    return { label, detail: text(step.args, "workerId") ?? "", mono: false };
  }
  if (step.name === "worker" && step.args?.action === "start" && step.status === "done") {
    const { workerId, ticketId } = asRecord(step.details);
    if (WorkerId.is(workerId) && TicketId.is(ticketId))
      return {
        label,
        detail: [workerId, ticketId, text(step.args, "title")].filter(Boolean).join(" · "),
        mono: false,
      };
  }
  if (step.name === "read" && path && guidePath(path) !== undefined)
    return { label, detail: "", mono: false };
  if (path && (step.name === "read" || step.name === "edit" || step.name === "write")) {
    const folder = path.startsWith("eevee:") ? path : path.replace(/[\\/]*[^\\/]*$/, "");
    const range = step.name === "read" ? readRange(step, locale) : "";
    return { label, detail: [folder, range].filter(Boolean).join(" · "), mono: false };
  }
  if (step.name === "grep" && text(step.args, "pattern")) {
    const scope = [text(step.args, "path"), text(step.args, "glob")];
    return { label, detail: scope.filter(Boolean).join(" · "), mono: false };
  }
  return { label, detail: toolSummary(step), mono: false };
}
