import { guidePath, type ParsedConversationLive } from "@eevee/protocol";
import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import type { ToolStep } from "./transcript.ts";

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape sequences contain control characters.
const ansi = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-_])/g;
export const cleanOutput = (text: string) =>
  text
    .replace(ansi, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^<\/?harness>(?:\n|$)/gm, "")
    .trimEnd();

export function nestedSteps(
  parent: string,
  details: unknown,
  live: ParsedConversationLive["nestedTools"] | undefined,
): ToolStep[] {
  const record = asRecord(details);
  const children = new Map<string, ToolStep>();
  for (const raw of Array.isArray(record.calls) ? record.calls : []) {
    const { id, name, args, status, error, subject } = asRecord(raw);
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
    const parameters = asRecord(parsed);
    const { path } = asRecord(subject);
    if (
      typeof path === "string" &&
      path &&
      (name === "read" || name === "edit" || name === "write")
    ) {
      parameters.path = path;
    }
    children.set(callId, {
      key: callId,
      name,
      args: parameters,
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

function argumentValue(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

function summarizeArguments(args: ToolStep["args"]): string {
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
      const { oldText, newText } = edit;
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

type ToolActionLabel = LocaleKey | { doing: LocaleKey; done: LocaleKey };

const manageActions = {
  ticket: {
    list: { doing: "Listing tickets", done: "Listed tickets" },
    create: { doing: "Creating ticket", done: "Created ticket" },
    read: { doing: "Reading ticket", done: "Read ticket" },
    edit: { doing: "Editing ticket", done: "Edited ticket" },
    reopen: { doing: "Reopening ticket", done: "Reopened ticket" },
    accept: { doing: "Accepting ticket", done: "Accepted ticket" },
    stop: { doing: "Stopping ticket", done: "Stopped ticket" },
    progress: { doing: "Reporting progress", done: "Reported progress" },
    outcome: { doing: "Setting outcome", done: "Set outcome" },
  },
  worker: {
    start: { doing: "Starting Worker", done: "Started Worker" },
    send: { doing: "Sending to Worker", done: "Sent to Worker" },
    stop: { doing: "Stopping Worker", done: "Stopped Worker" },
    read: { doing: "Reading Worker", done: "Read Worker" },
  },
  report: {
    list: { doing: "Listing reports", done: "Listed reports" },
    read: { doing: "Reading report", done: "Read report" },
    save: { doing: "Saving report", done: "Saved report" },
    describe: { doing: "Updating report description", done: "Updated report description" },
  },
  history: {
    browse: { doing: "Browsing history", done: "Browsed history" },
    search: { doing: "Searching history", done: "Searched history" },
    read: { doing: "Reading history", done: "Read history" },
    mark: { doing: "Marking message", done: "Marked message" },
    unmark: { doing: "Removing message mark", done: "Removed message mark" },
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
    case "ticket": {
      const workers = Array.isArray(args.reportWorkers)
        ? args.reportWorkers.filter((id) => typeof id === "string").join(", ")
        : undefined;
      return join(
        actionOperand("ticket"),
        text("delivery")?.replace(/^eevee:/, "") ?? text("ticketId"),
        text("title") ?? text("text") ?? text("value") ?? text("section"),
        workers || text("conclusion"),
      );
    }
    case "worker":
      return join(
        actionOperand("worker"),
        text("workerId"),
        text("ticketId"),
        text("title") ?? text("message"),
      );
    case "report":
      return join(
        actionOperand("report"),
        text("ticketId"),
        text("reply") ?? text("workerId"),
        text("description"),
      );
    case "ask_router":
      return join(text("question"));
    case "ask_user": {
      const first = Array.isArray(args.questions) ? args.questions[0] : undefined;
      const firstQuestion = asRecord(first).question;
      const question = typeof firstQuestion === "string" ? firstQuestion : undefined;
      return join(text("ticketId"), question);
    }
    case "history": {
      if (args.action === "browse") return join(text("date"), text("ticketId"), text("source"));
      const bound = (key: "from" | "to") => {
        if (typeof args[key] === "number") return args[key];
        return args.action === "search" ? text(key) : undefined;
      };
      const from = bound("from");
      const to = bound("to");
      const span =
        from !== undefined || to !== undefined ? `${from ?? ""}..${to ?? ""}` : undefined;
      if (args.action === "read") return join(text("workerId"), text("range") ?? span);
      if (args.action === "search")
        return join(text("workerId"), text("query"), text("ticketId"), text("source"), span);
      return join(actionOperand("history"));
    }
    case "tasks":
      return join(actionOperand("tasks"), text("taskId") ?? text("status"), text("filter"));
    case "tool_search":
      return join(text("query") ?? text("pattern"));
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
  ticket: "Manage tickets",
  worker: "Manage Workers",
  report: "Manage reports",
  ask_router: { doing: "Asking Router", done: "Asked Router" },
  tasks: "Manage background tasks",
  history: "Check history",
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

function shortOperand(value: string, max = 32): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

const fileActions = {
  read: { doing: "Reading {name}", done: "Read {name}" },
  edit: { doing: "Editing {name}", done: "Edited {name}" },
  write: { doing: "Creating {name}", done: "Created {name}" },
} satisfies Record<string, ToolActionLabel>;

function toolOperandVerb(
  name: string,
  step: Pick<ToolStep, "args" | "details"> & { status?: ToolStep["status"] },
  inProgress: boolean,
  locale: Locale = "en",
): string | undefined {
  const args = step.args ?? {};
  const text = (key: string) => (typeof args[key] === "string" ? args[key] : undefined);
  const path = text("path");
  if (name === "read" && path && guidePath(path) !== undefined)
    return translate(locale, inProgress ? "Reading the GenUI guide" : "Read the GenUI guide");
  const base = path?.split(/[\\/]/).pop();
  if (base && (name === "read" || name === "edit" || name === "write")) {
    const { doing, done } = fileActions[name];
    return translate(locale, inProgress ? doing : done, { name: shortOperand(base) });
  }
  if (name === "grep") {
    const pattern = text("pattern");
    if (pattern)
      return translate(locale, inProgress ? "Searching {name}" : "Searched {name}", {
        name: shortOperand(pattern),
      });
  }
  if (name.startsWith("mcp__")) {
    const [server, ...rest] = name.slice(5).split("__");
    const tool = rest.join("__");
    if (server && tool)
      return translate(
        locale,
        inProgress ? "Calling {tool} on {server}" : "Called {tool} on {server}",
        { tool, server },
      );
  }
  return undefined;
}

export function toolAction(
  name: string,
  step?: Pick<ToolStep, "args" | "details"> & { status?: ToolStep["status"] },
  locale: Locale = "en",
) {
  const inProgress = toolInProgress(step?.status);
  const actionLabel = (label: ToolActionLabel) =>
    translate(locale, typeof label === "string" ? label : inProgress ? label.doing : label.done);
  if (name === "ask_user") return actionLabel({ doing: "Asking you", done: "Asked you" });
  const manage = manageActions[name as keyof typeof manageActions];
  if (manage) {
    const action = asRecord(step?.args).action;
    if (typeof action === "string" && Object.hasOwn(manage, action))
      return actionLabel(manage[action as keyof typeof manage]);
  }
  if (step) {
    const operand = toolOperandVerb(name, step, inProgress, locale);
    if (operand) return operand;
  }
  const label: ToolActionLabel | undefined = Object.hasOwn(toolActions, name)
    ? toolActions[name as keyof typeof toolActions]
    : name.startsWith("mcp__")
      ? { doing: "Calling MCP tool", done: "Called MCP tool" }
      : undefined;
  return label === undefined ? undefined : actionLabel(label);
}
