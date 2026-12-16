import { type Locale, type LocaleKey, translate } from "./i18n-core.ts";
import type { ToolStep } from "./transcript.ts";

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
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
      const oldText = edit.oldText ?? edit.old_text;
      const newText = edit.newText ?? edit.new_text;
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
  today: {
    read: { doing: "Reading Today", done: "Read Today" },
    search: { doing: "Searching Today", done: "Searched Today" },
    add: { doing: "Adding to Today", done: "Added to Today" },
    edit: { doing: "Editing Today", done: "Edited Today" },
    remove: { doing: "Removing from Today", done: "Removed from Today" },
  },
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
    approve: { doing: "Approving report", done: "Approved report" },
    reject: { doing: "Rejecting report", done: "Rejected report" },
    describe: { doing: "Updating report description", done: "Updated report description" },
  },
  history: {
    search: { doing: "Searching Worker history", done: "Searched Worker history" },
    read: { doing: "Reading Worker history", done: "Read Worker history" },
  },
  memory: {
    search: { doing: "Searching memory", done: "Searched memory" },
    read: { doing: "Reading memory", done: "Read memory" },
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
  const identifier = (key: string) => {
    const value = args[key];
    return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
  };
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
    case "today":
      return join(
        actionOperand("today"),
        text("date"),
        text("nodeId"),
        text("query") ?? text("text"),
      );
    case "ticket":
      return join(
        actionOperand("ticket"),
        text("ticketId"),
        text("title") ?? text("text") ?? text("value") ?? text("section"),
        Array.isArray(args.reports)
          ? args.reports.filter((id) => typeof id === "string").join(", ")
          : undefined,
      );
    case "worker":
      return join(
        actionOperand("worker"),
        identifier("id"),
        text("ticketId"),
        text("title") ?? text("message"),
      );
    case "report":
      return join(actionOperand("report"), text("ticketId"), text("reportId"), text("description"));
    case "ask_router":
      return join(text("question"));
    case "ask_user": {
      const first = Array.isArray(args.questions) ? args.questions[0] : undefined;
      const firstQuestion = asRecord(first).question;
      const question = typeof firstQuestion === "string" ? firstQuestion : undefined;
      return join(
        text("ticketId"),
        text("reportId"),
        question ?? text("summary") ?? text("message"),
      );
    }
    case "history":
      return join(actionOperand("history"), text("reportId"), text("query"));
    case "memory":
      return join(actionOperand("memory"), text("query") ?? text("range"), text("ticketId"));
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
  today: "Manage Today",
  ticket: "Manage tickets",
  worker: "Manage Workers",
  report: "Manage reports",
  ask_router: { doing: "Asking Router", done: "Asked Router" },
  tasks: "Manage background tasks",
  memory: "Recall memory",
  history: "Check Worker history",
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

const askUserKinds = {
  question: { doing: "Asking you", done: "Asked you" },
  review: { doing: "Requesting your review", done: "Requested your review" },
  failure: { doing: "Reporting failure", done: "Reported failure" },
} satisfies Record<string, ToolActionLabel>;

function shortOperand(value: string, max = 32): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function toolOperandVerb(
  name: string,
  step: Pick<ToolStep, "args" | "details"> & { status?: ToolStep["status"] },
  inProgress: boolean,
): string | undefined {
  const args = step.args ?? {};
  const text = (key: string) => (typeof args[key] === "string" ? args[key] : undefined);
  const path = text("path");
  const base = path?.split(/[\\/]/).pop();
  if (base && (name === "read" || name === "edit" || name === "write")) {
    const verbs =
      name === "read"
        ? ["Reading", "Read"]
        : name === "edit"
          ? ["Editing", "Edited"]
          : ["Creating", "Created"];
    return `${inProgress ? verbs[0] : verbs[1]} ${shortOperand(base)}`;
  }
  if (name === "grep") {
    const pattern = text("pattern");
    if (pattern) return `${inProgress ? "Searching" : "Searched"} ${shortOperand(pattern)}`;
  }
  if (name.startsWith("mcp__")) {
    const [server, ...rest] = name.slice(5).split("__");
    const tool = rest.join("__");
    if (server && tool) return `${inProgress ? "Calling" : "Called"} ${tool} on ${server}`;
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
  if (name === "ask_user") {
    const kind = asRecord(step?.args).kind;
    const label =
      typeof kind === "string" && Object.hasOwn(askUserKinds, kind)
        ? askUserKinds[kind as keyof typeof askUserKinds]
        : askUserKinds.question;
    return actionLabel(label);
  }
  const manage = manageActions[name as keyof typeof manageActions];
  if (manage) {
    const action = asRecord(step?.args).action;
    if (typeof action === "string" && Object.hasOwn(manage, action))
      return actionLabel(manage[action as keyof typeof manage]);
  }
  if (step) {
    const operand = toolOperandVerb(name, step, inProgress);
    if (operand) return operand;
  }
  const label: ToolActionLabel | undefined = Object.hasOwn(toolActions, name)
    ? toolActions[name as keyof typeof toolActions]
    : name.startsWith("mcp__")
      ? { doing: "Calling MCP tool", done: "Called MCP tool" }
      : undefined;
  return label === undefined ? undefined : actionLabel(label);
}
