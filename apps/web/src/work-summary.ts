import { guidePath } from "@eevee/protocol";
import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import { isThoughtStep, isToolStep, type ToolStep, type WorkedStep } from "./transcript.ts";
import {
  asRecord,
  diffStats,
  toolAction,
  toolDiff,
  toolInProgress,
  toolSummary,
} from "./transcript-tools.ts";

type Activity = { label: LocaleKey; single?: LocaleKey; subject?: string };

function counted(single: LocaleKey, label: LocaleKey, subject?: string): Activity {
  return { label, single, subject };
}

function text(args: ToolStep["args"], key: string) {
  const value = args?.[key];
  return typeof value === "string" && value ? value : undefined;
}

function stepActivity({ key, name, args }: ToolStep): Activity {
  const action = text(args, "action");
  const path = text(args, "path");
  const ticketId = text(args, "ticketId");
  switch (name) {
    case "read":
      if (path && guidePath(path) !== undefined) return { label: "Read the GenUI guide" };
      return counted("Read 1 file", "Read {count} files", path);
    case "edit":
    case "write":
      return counted("Edited 1 file", "Edited {count} files", path);
    case "bash":
      return counted("Ran 1 command", "Ran {count} commands");
    case "grep":
    case "find":
    case "ls":
    case "tool_search":
      return { label: "Searched files" };
    case "ticket":
      switch (action) {
        case "create":
          return counted("Created 1 ticket", "Created {count} tickets");
        case "edit":
          return counted("Updated 1 ticket", "Updated {count} tickets", ticketId);
        case "reopen":
          return counted("Reopened 1 ticket", "Reopened {count} tickets", ticketId);
        case "accept":
          return counted("Accepted 1 ticket", "Accepted {count} tickets", ticketId);
        case "stop":
          return counted("Stopped 1 ticket", "Stopped {count} tickets", ticketId);
        case "progress":
          return { label: "Reported progress" };
        case "outcome":
          return { label: "Set Worker outcome" };
        default:
          return { label: "Checked tickets" };
      }
    case "worker": {
      const id = text(args, "workerId") ?? key;
      if (action === "start") return counted("Started 1 Worker", "Started {count} Workers");
      if (action === "send") return counted("Messaged 1 Worker", "Messaged {count} Workers", id);
      if (action === "stop") return counted("Stopped 1 Worker", "Stopped {count} Workers", id);
      return { label: "Checked Workers" };
    }
    case "report": {
      const subject = text(args, "workerId") ?? key;
      if (action === "approve")
        return counted("Approved 1 report", "Approved {count} reports", subject);
      if (action === "reject")
        return counted("Rejected 1 report", "Rejected {count} reports", subject);
      if (action === "describe")
        return counted("Described 1 report", "Described {count} reports", subject);
      return { label: "Checked reports" };
    }
    case "ask_router":
      return { label: "Asked Router" };
    case "tasks":
      return action === "kill"
        ? counted("Stopped 1 task", "Stopped {count} tasks", text(args, "taskId"))
        : { label: "Checked tasks" };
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

const stepStatuses: Partial<Record<ToolStep["status"], LocaleKey>> = {
  sleeping: "Sleeping",
  waiting: "Waiting",
  failed: "Failed",
  unpaired: "No result",
};

export function stepStatus(
  { status, name, details }: Pick<ToolStep, "status" | "name" | "details">,
  locale: Locale = "en",
): string | undefined {
  const code = name === "bash" ? asRecord(details).exitCode : undefined;
  if (typeof code === "number" && code !== 0) {
    return translate(locale, "Exit code {code}", { code });
  }
  const label = stepStatuses[status];
  return label && translate(locale, label);
}

export function stepContent(step: ToolStep, locale: Locale = "en") {
  const known = toolAction(step.name, step, locale) !== undefined;
  const { label, detail, mono } = stepHeading(step, locale);
  return {
    label,
    detail: known ? detail : "",
    mono,
    command: step.name === "bash" ? (text(step.args, "command") ?? "") : "",
    code: step.runsCode ? (text(step.args, "code") ?? "") : "",
    given: known ? "" : toolSummary(step),
    diff: step.name === "edit" || step.name === "write" ? toolDiff(step) : "",
  };
}

export function stepChanges(step: ToolStep): { added: number; removed: number } {
  const diff = step.name === "edit" || step.name === "write" ? toolDiff(step) : "";
  if (diff) return diffStats(diff);
  const content = step.name === "write" ? text(step.args, "content") : undefined;
  return { added: content ? content.replace(/\n$/, "").split("\n").length : 0, removed: 0 };
}

export const lastLine = (output: string) => output.trimEnd().split("\n").at(-1)?.trim() ?? "";

export function stepHeading(
  step: ToolStep,
  locale: Locale = "en",
): { label: string; detail: string; mono: boolean } {
  const inProgress = toolInProgress(step.status);
  const path = text(step.args, "path");
  if (step.runsCode) {
    const count = step.children?.length ?? 0;
    return {
      label: [
        translate(locale, inProgress ? "Running code" : "Ran code"),
        translate(locale, "{count} tool calls", { count }),
      ].join(" · "),
      detail: "",
      mono: false,
    };
  }
  if (step.name === "bash") {
    return {
      label: translate(locale, inProgress ? "Running" : "Ran"),
      detail: text(step.args, "command") ?? "",
      mono: true,
    };
  }
  const label = toolAction(step.name, step, locale);
  if (label === undefined) return { label: step.name, detail: "", mono: false };
  if (step.name === "read" && path && guidePath(path) !== undefined)
    return { label, detail: "", mono: false };
  if (path && (step.name === "read" || step.name === "edit" || step.name === "write")) {
    const folder = path.replace(/[\\/]*[^\\/]*$/, "");
    const offset = step.args?.offset;
    const limit = step.args?.limit;
    const start = typeof offset === "number" ? offset : 1;
    const range =
      step.name !== "read"
        ? ""
        : typeof limit === "number"
          ? translate(locale, "lines {start}–{end}", { start, end: start + limit - 1 })
          : typeof offset === "number"
            ? translate(locale, "from line {start}", { start })
            : "";
    return { label, detail: [folder, range].filter(Boolean).join(" · "), mono: false };
  }
  if (step.name === "grep" && text(step.args, "pattern")) {
    const scope = [text(step.args, "path"), text(step.args, "glob")];
    return { label, detail: scope.filter(Boolean).join(" · "), mono: false };
  }
  return { label, detail: toolSummary(step), mono: false };
}
