import {
  type ToolStep,
  toolAction,
  toolInProgress,
  toolSummary,
  type WorkedStep,
} from "./transcript.ts";

type Activity = {
  category: string;
  done: string;
  noun?: readonly [one: string, many: string];
  subject?: string;
};

const FILE = ["file", "files"] as const;
const COMMAND = ["command", "commands"] as const;
const TICKET = ["ticket", "tickets"] as const;
const TOOL = ["tool", "tools"] as const;
const TASK = ["task", "tasks"] as const;

function text(args: ToolStep["args"], key: string) {
  const value = args?.[key];
  return typeof value === "string" && value ? value : undefined;
}

function stepActivity(step: Pick<ToolStep, "key" | "name" | "args">): Activity {
  const args = step.args;
  const path = text(args, "path") ?? text(args, "file_path");
  const action = text(args, "action");
  switch (step.name) {
    case "read":
      return { category: "read", done: "Read", noun: FILE, subject: path };
    case "edit":
    case "write":
      return { category: "edit", done: "Edited", noun: FILE, subject: path };
    case "bash":
      return { category: "bash", done: "Ran", noun: COMMAND, subject: step.key };
    case "grep":
    case "find":
    case "ls":
    case "tool_search":
      return { category: "search", done: "Searched files" };
    case "note":
    case "today":
      return action === "edit"
        ? { category: "today-edit", done: "Updated Today" }
        : { category: "today-read", done: "Checked Today" };
    case "ticket": {
      const ticketId = text(args, "ticketId");
      if (action === "send" && !ticketId)
        return { category: "router-message", done: "Messaged Router" };
      if (action === "update" && !ticketId && text(args, "title"))
        return {
          category: "ticket-create",
          done: "Created",
          noun: TICKET,
          subject: step.key,
        };
      if (action === "update")
        return {
          category: "ticket-update",
          done: "Updated",
          noun: TICKET,
          subject: ticketId ?? "current",
        };
      if (action === "send")
        return {
          category: "ticket-send",
          done: "Messaged",
          noun: TICKET,
          subject: ticketId ?? step.key,
        };
      return { category: "ticket-read", done: "Checked tickets" };
    }
    case "tasks":
      return action === "kill"
        ? {
            category: "task-kill",
            done: "Stopped",
            noun: TASK,
            subject: text(args, "taskId") ?? step.key,
          }
        : { category: "task-read", done: "Checked tasks" };
    case "memory":
      return { category: "memory", done: "Checked memory" };
    case "ask_user":
      return { category: "ask", done: "Asked you" };
    case "codemode":
      return { category: "code", done: "Ran code" };
  }
  return { category: "tool", done: "Called", noun: TOOL, subject: step.key };
}

function capitalize(value: string, first: boolean) {
  const head = value.charAt(0);
  return (first ? head.toUpperCase() : head.toLowerCase()) + value.slice(1);
}

export function summarizeWork(steps: readonly WorkedStep[], limit = 3): string {
  const groups = new Map<string, { activity: Activity; subjects: Set<string>; count: number }>();
  for (const step of steps) {
    if (step.kind === "thought") continue;
    const activity = stepActivity(step);
    const group = groups.get(activity.category) ?? {
      activity,
      subjects: new Set<string>(),
      count: 0,
    };
    group.count++;
    if (activity.subject !== undefined) group.subjects.add(activity.subject);
    groups.set(activity.category, group);
  }
  const phrases = [...groups.values()].map(({ activity, subjects, count }) => {
    if (!activity.noun) return activity.done;
    const total = subjects.size || count;
    return `${activity.done} ${total} ${total === 1 ? activity.noun[0] : activity.noun[1]}`;
  });
  const shown = phrases.slice(0, limit).map((phrase, index) => capitalize(phrase, index === 0));
  const hidden = phrases.length - shown.length;
  return hidden > 0 ? `${shown.join(", ")} +${hidden}` : shown.join(", ");
}

export function failedSteps(steps: readonly WorkedStep[]): number {
  return steps.filter((step) => step.kind !== "thought" && step.status === "failed").length;
}

export function stepHeading(step: ToolStep): { label: string; detail: string; mono: boolean } {
  const inProgress = toolInProgress(step.status);
  const path = text(step.args, "path");
  if (step.name === "bash") {
    return {
      label: inProgress ? "Running" : "Ran",
      detail: text(step.args, "command") ?? "",
      mono: true,
    };
  }
  const label = toolAction(step.name, step);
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
