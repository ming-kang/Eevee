import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import {
  type ToolStep,
  toolAction,
  toolInProgress,
  toolSummary,
  type WorkedStep,
} from "./transcript.ts";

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
  const path = text(args, "path") ?? text(args, "file_path");
  const ticketId = text(args, "ticketId");
  switch (name) {
    case "read":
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
    case "today":
      if (action === "add") return { label: "Added to Today" };
      if (action === "remove") return { label: "Removed from Today" };
      return { label: action === "edit" ? "Updated Today" : "Checked Today" };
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
      const id = typeof args?.id === "number" ? String(args.id) : key;
      if (action === "start") return counted("Started 1 Worker", "Started {count} Workers");
      if (action === "send") return counted("Messaged 1 Worker", "Messaged {count} Workers", id);
      if (action === "stop") return counted("Stopped 1 Worker", "Stopped {count} Workers", id);
      return { label: "Checked Workers" };
    }
    case "report": {
      const id = text(args, "reportId");
      const subject = id ? `${ticketId ?? ""}/${id}` : key;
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
    case "memory":
      return { label: "Checked memory" };
    case "history":
      return { label: "Checked Worker history" };
    case "ask_user":
      if (args?.kind === "review") return { label: "Requested review" };
      if (args?.kind === "failure") return { label: "Reported failure" };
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
    if (step.kind === "thought") continue;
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
  return steps.filter((step) => step.kind !== "thought" && step.status === "failed").length;
}

export function stepHeading(
  step: ToolStep,
  locale: Locale = "en",
): { label: string; detail: string; mono: boolean } {
  const inProgress = toolInProgress(step.status);
  const path = text(step.args, "path");
  if (step.name === "bash") {
    return {
      label: translate(locale, inProgress ? "Running" : "Ran"),
      detail: text(step.args, "command") ?? "",
      mono: true,
    };
  }
  const label = toolAction(step.name, step, locale);
  if (label === undefined) return { label: step.name, detail: "", mono: false };
  if (path && (step.name === "read" || step.name === "edit" || step.name === "write")) {
    const folder = path.replace(/[\\/]*[^\\/]*$/, "");
    const offset = step.args?.offset;
    const limit = step.args?.limit;
    const start = typeof offset === "number" ? offset : 1;
    const range =
      step.name !== "read"
        ? ""
        : typeof limit === "number"
          ? `lines ${start}–${start + limit - 1}`
          : typeof offset === "number"
            ? `from line ${start}`
            : "";
    return { label, detail: [folder, range].filter(Boolean).join(" · "), mono: false };
  }
  return { label, detail: toolSummary(step), mono: false };
}
