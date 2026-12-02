import {
  parseGrepToolDetails,
  parseMemorySearchToolDetails,
  parseMemoryZoomToolDetails,
  parseTicketToolDetails,
} from "@eevee/protocol";
import { shortPath } from "../format.ts";
import { type LocaleKey, t } from "../i18n.ts";
import { isRecord } from "../object.ts";
import { ticketRecordFromDetails, todoEntriesFromStep } from "./tool-parsers.ts";
import type { ActivityKind, NestedToolCallView, ToolStep } from "./types.ts";

export type ToolCategory =
  | "read"
  | "search"
  | "list"
  | "edit"
  | "shell"
  | "codemode"
  | "tasks"
  | "ticket"
  | "inbox"
  | "memory"
  | "mcp"
  | "generic";

export type ToolBucket = "shell" | "edit" | "dispatch" | "step";

export type ToolViewKind =
  | "read"
  | "grep"
  | "list"
  | "codemode"
  | "ticket"
  | "tasks"
  | "memory"
  | "generic";

export type ToolHeadline = {
  readonly category: ToolCategory;
  readonly verb: string;
  readonly target?: string;
  readonly targetTooltip?: string;
  readonly secondary?: string;
  readonly namespace?: string;
  readonly meta?: {
    readonly text: string;
    readonly tone?: "neutral" | "info" | "positive" | "warning" | "danger";
  };
};

export type ToolPresenter = {
  readonly activityKind: ActivityKind;
  readonly category: ToolCategory;
  readonly view: ToolViewKind;
  readonly bucket: (args: Record<string, unknown>) => ToolBucket;
  readonly formatLabel?: (args: Record<string, unknown>) => string | undefined;
  readonly describe: (step: ToolStep) => ToolHeadline;
};

const DETAIL_LABEL_KEYS = [
  "path",
  "file_path",
  "command",
  "query",
  "pattern",
  "target",
  "name",
  "title",
  "prompt",
  "message",
  "ticketId",
  "taskId",
];

function strArg(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function numArg(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function oneLine(text: string, max = 72): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function countNonEmptyLines(text: string | undefined): number {
  if (!text) return 0;
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

function matchCountMeta(
  count: number,
  key: "transcript.tool.meta.matches" | "transcript.tool.meta.files",
) {
  return { text: count > 0 ? t(key, { count }) : t("transcript.tool.meta.noMatches") };
}

export function isStepLive(stepOrStatus: Pick<ToolStep, "status"> | ToolStep["status"]): boolean {
  const status = typeof stepOrStatus === "string" ? stepOrStatus : stepOrStatus.status;
  return (
    status === "pending" || status === "running" || status === "sleeping" || status === "waiting"
  );
}

export function parseMcpToolName(
  name: string,
  explicitNamespace?: string,
): { readonly namespace?: string; readonly toolName: string } {
  if (explicitNamespace?.trim()) return { namespace: explicitNamespace.trim(), toolName: name };
  const idx = name.indexOf("__");
  if (idx > 0 && idx < name.length - 2) {
    return { namespace: name.slice(0, idx), toolName: name.slice(idx + 2) };
  }
  const slash = name.indexOf("/");
  if (slash > 0 && slash < name.length - 1) {
    return { namespace: name.slice(0, slash), toolName: name.slice(slash + 1) };
  }
  return { toolName: name };
}

export function formatLineRange(offset?: number, limit?: number): string | undefined {
  if (offset === undefined && limit === undefined) return undefined;
  const start = offset !== undefined && offset > 0 ? Math.floor(offset) : 1;
  if (limit !== undefined && limit > 0) return `:${start}-${start + Math.floor(limit) - 1}`;
  return offset !== undefined && offset > 0 ? `:${start}+` : undefined;
}

export function summarizeCodemodeCalls(calls: readonly NestedToolCallView[]): string | undefined {
  if (calls.length === 0) return undefined;
  const running = calls.find((c) => c.status === "running");
  if (running) {
    const sub = describeNestedCall(running);
    return sub.target ? `${sub.verb} ${sub.target}` : sub.verb;
  }
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(" · ");
}

export function describeNestedCall(call: NestedToolCallView): {
  readonly verb: string;
  readonly target?: string;
} {
  const headline = describeToolStep({
    id: call.id,
    name: call.name,
    label: call.name,
    arguments: call.arguments ?? {},
    status: call.status === "running" ? "running" : call.status === "error" ? "error" : "done",
  });
  return {
    verb: headline.verb,
    ...(headline.target
      ? { target: headline.target }
      : call.argsText
        ? { target: oneLine(call.argsText, 54) }
        : {}),
  };
}

const STEP_BUCKET = () => "step" as const;
const SHELL_BUCKET = () => "shell" as const;
const EDIT_BUCKET = () => "edit" as const;
const DISPATCH_BUCKET = () => "dispatch" as const;

function describeGenericStep(step: ToolStep, category: ToolCategory = "generic"): ToolHeadline {
  const detail = step.label !== step.name ? oneLine(step.label, 56) : undefined;
  return { category, verb: step.name, ...(detail ? { target: detail } : {}) };
}

function stepPresenter(
  activityKind: ActivityKind,
  category: ToolCategory,
  view: ToolViewKind,
  describe: ToolPresenter["describe"],
  extra?: Partial<Pick<ToolPresenter, "bucket" | "formatLabel">>,
): ToolPresenter {
  return {
    activityKind,
    category,
    view,
    bucket: extra?.bucket ?? STEP_BUCKET,
    ...(extra?.formatLabel ? { formatLabel: extra.formatLabel } : {}),
    describe,
  };
}

function bucketPresenter(
  activityKind: ActivityKind,
  category: ToolCategory,
  bucket: ToolPresenter["bucket"],
  formatLabel?: ToolPresenter["formatLabel"],
): ToolPresenter {
  return stepPresenter(activityKind, category, "generic", (s) => describeGenericStep(s, category), {
    bucket,
    ...(formatLabel ? { formatLabel } : {}),
  });
}

const PATH_LABEL = (args: Record<string, unknown>) =>
  typeof args.path === "string" ? args.path : undefined;
const CMD_LABEL = (args: Record<string, unknown>) =>
  typeof args.command === "string" ? args.command : undefined;

const TASK_VERBS: Readonly<Record<string, readonly [LocaleKey, LocaleKey]>> = {
  read: ["transcript.tool.tasksRead.run", "transcript.tool.tasksRead.done"],
  kill: ["transcript.tool.tasksKill.run", "transcript.tool.tasksKill.done"],
  list: ["transcript.tool.tasksList.run", "transcript.tool.tasksList.done"],
};
const DEFAULT_TASK_VERBS: readonly [LocaleKey, LocaleKey] = [
  "transcript.tool.tasksList.run",
  "transcript.tool.tasksList.done",
];

const TOOL_PRESENTERS: Readonly<Record<string, ToolPresenter>> = {
  read: stepPresenter(
    "read",
    "read",
    "read",
    (step) => {
      const live = isStepLive(step);
      const output = step.outputText ?? step.streamingOutput ?? "";
      const path = strArg(step.arguments, "path") ?? strArg(step.arguments, "file_path");
      const range = formatLineRange(
        numArg(step.arguments, "offset"),
        numArg(step.arguments, "limit"),
      );
      const hasImage = (step.images?.length ?? 0) > 0;
      const lineCount = !live && !hasImage && output ? output.split(/\r?\n/).length : 0;
      const truncated =
        isRecord(step.details) &&
        isRecord(step.details.truncation) &&
        step.details.truncation.truncated === true;
      const meta: ToolHeadline["meta"] =
        live || step.status === "error"
          ? undefined
          : hasImage
            ? { text: t("transcript.tool.meta.image"), tone: "info" }
            : truncated
              ? { text: t("transcript.tool.meta.truncated"), tone: "warning" }
              : lineCount > 0
                ? { text: t("transcript.tool.meta.lines", { count: lineCount }) }
                : undefined;
      return {
        category: "read",
        verb: t(live ? "transcript.tool.read.run" : "transcript.tool.read.done"),
        ...(path ? { target: shortPath(path), targetTooltip: path } : {}),
        ...(range ? { secondary: range } : {}),
        ...(meta ? { meta } : {}),
      };
    },
    {
      formatLabel: (args) =>
        typeof args.path === "string"
          ? `${args.path}${typeof args.offset === "number" ? `:${args.offset}` : ""}`
          : undefined,
    },
  ),
  grep: stepPresenter("read", "search", "grep", (step) => {
    const live = isStepLive(step);
    const pattern = strArg(step.arguments, "pattern") ?? strArg(step.arguments, "query");
    const targetPath = strArg(step.arguments, "path");
    const glob = strArg(step.arguments, "glob");
    const details = !live ? parseGrepToolDetails(step.details) : undefined;
    const totalHits = details ? details.matches.filter((m) => !m.context).length : 0;
    const scope = [targetPath && targetPath !== "." ? shortPath(targetPath) : undefined, glob]
      .filter(Boolean)
      .join(" · ");
    return {
      category: "search",
      verb: t(live ? "transcript.tool.grep.run" : "transcript.tool.grep.done"),
      ...(pattern ? { target: oneLine(pattern, 48) } : {}),
      ...(scope ? { secondary: scope } : {}),
      ...(targetPath ? { targetTooltip: targetPath } : {}),
      ...(!live && step.status !== "error" && details
        ? { meta: matchCountMeta(totalHits, "transcript.tool.meta.matches") }
        : {}),
    };
  }),
  find: stepPresenter("read", "search", "list", (step) => {
    const live = isStepLive(step);
    const output = step.outputText ?? step.streamingOutput ?? "";
    const pattern = strArg(step.arguments, "pattern");
    const dir = strArg(step.arguments, "path");
    const count =
      !live && output && !/no files found/i.test(output) ? countNonEmptyLines(output) : 0;
    return {
      category: "search",
      verb: t(live ? "transcript.tool.find.run" : "transcript.tool.find.done"),
      ...(pattern ? { target: oneLine(pattern, 52) } : {}),
      ...(dir && dir !== "." ? { secondary: shortPath(dir), targetTooltip: dir } : {}),
      ...(!live && step.status !== "error"
        ? { meta: matchCountMeta(count, "transcript.tool.meta.files") }
        : {}),
    };
  }),
  ls: stepPresenter("read", "list", "list", (step) => {
    const live = isStepLive(step);
    const dir = strArg(step.arguments, "path") ?? ".";
    const count = !live ? countNonEmptyLines(step.outputText ?? step.streamingOutput) : 0;
    return {
      category: "list",
      verb: t(live ? "transcript.tool.ls.run" : "transcript.tool.ls.done"),
      target: dir === "." ? "." : shortPath(dir),
      ...(dir !== "." ? { targetTooltip: dir } : {}),
      ...(!live && step.status !== "error" && count > 0
        ? { meta: { text: t("transcript.tool.meta.items", { count }) } }
        : {}),
    };
  }),
  tool_search: stepPresenter("search", "search", "generic", (step) => {
    const query = strArg(step.arguments, "query") ?? strArg(step.arguments, "pattern");
    return {
      category: "search",
      verb: t(
        isStepLive(step) ? "transcript.tool.searchTools.run" : "transcript.tool.searchTools.done",
      ),
      ...(query ? { target: oneLine(query, 56) } : {}),
    };
  }),
  edit: bucketPresenter("edit", "edit", EDIT_BUCKET, PATH_LABEL),
  write: bucketPresenter("edit", "edit", EDIT_BUCKET, PATH_LABEL),
  bash: bucketPresenter("commands", "shell", SHELL_BUCKET, CMD_LABEL),
  powershell: bucketPresenter("commands", "shell", SHELL_BUCKET, CMD_LABEL),
  codemode: stepPresenter("scripts", "codemode", "codemode", (step) => {
    const live = isStepLive(step);
    const calls = step.nestedCalls ?? [];
    const summary = summarizeCodemodeCalls(calls);
    const failed = calls.filter((c) => c.status === "error").length;
    return {
      category: "codemode",
      verb: t(live ? "transcript.tool.codemode.run" : "transcript.tool.codemode.done"),
      ...(summary ? { target: summary } : {}),
      ...(calls.length > 0
        ? {
            meta: {
              text:
                failed > 0
                  ? t("transcript.tool.meta.callsFailed", { count: calls.length, failed })
                  : t("transcript.tool.meta.calls", { count: calls.length }),
              ...(failed > 0 ? { tone: "danger" as const } : {}),
            },
          }
        : {}),
    };
  }),
  tasks: stepPresenter("tools", "tasks", "tasks", (step) => {
    const live = isStepLive(step);
    const action = strArg(step.arguments, "action") ?? "list";
    const taskId = strArg(step.arguments, "taskId");
    const filter = strArg(step.arguments, "filter");
    const [runKey, doneKey] = TASK_VERBS[action] ?? DEFAULT_TASK_VERBS;
    return {
      category: "tasks",
      verb: t(live ? runKey : doneKey),
      ...(taskId ? { target: taskId } : {}),
      ...(filter ? { secondary: oneLine(filter, 36) } : {}),
    };
  }),
  ticket: stepPresenter(
    "tools",
    "ticket",
    "ticket",
    (step) => {
      const live = isStepLive(step);
      const action = strArg(step.arguments, "action") ?? "read";
      if (action === "todos") {
        const todos = todoEntriesFromStep(step);
        const completed = todos.filter((item) => item.status === "completed").length;
        return {
          category: "ticket",
          verb: t(live ? "transcript.tool.todos.run" : "transcript.tool.todos.done"),
          ...(!live && todos.length > 0
            ? {
                meta: {
                  text: `${completed}/${todos.length}`,
                  tone: completed === todos.length ? "positive" : "info",
                },
              }
            : {}),
        };
      }
      const targetId =
        strArg(step.arguments, "ticketId") ??
        ticketRecordFromDetails(parseTicketToolDetails(step.details))?.id;
      return {
        category: "ticket",
        verb: t(live ? "transcript.tool.ticketRead.run" : "transcript.tool.ticketRead.done"),
        ...(targetId ? { target: targetId } : {}),
      };
    },
    {
      bucket: (args) => {
        const action = strArg(args, "action");
        return action === "todos" || (action === "read" && !strArg(args, "ticketId"))
          ? "step"
          : "dispatch";
      },
      formatLabel: (args) => {
        const action = strArg(args, "action");
        if (!action) return undefined;
        if (action === "todos") {
          return Array.isArray(args.todos) ? `ticket todos (${args.todos.length})` : "ticket todos";
        }
        const title = strArg(args, "title");
        const target = strArg(args, "ticketId") ?? (title ? oneLine(title) : undefined);
        return target ? `ticket ${action} ${target}` : `ticket ${action}`;
      },
    },
  ),
  ask_user: bucketPresenter("tools", "inbox", DISPATCH_BUCKET),
  request_review: bucketPresenter("tools", "inbox", DISPATCH_BUCKET),
  inbox: bucketPresenter("tools", "inbox", DISPATCH_BUCKET),
  zoom: stepPresenter("memory", "memory", "memory", (step) => {
    const live = isStepLive(step);
    const zoomDetails = !live ? parseMemoryZoomToolDetails(step.details) : undefined;
    const id = numArg(step.arguments, "id");
    const span =
      zoomDetails?.span ??
      (id !== undefined ? `${id}+${numArg(step.arguments, "n") ?? 1}` : undefined);
    return {
      category: "memory",
      verb: t(live ? "transcript.tool.memoryZoom.run" : "transcript.tool.memoryZoom.done"),
      ...(span ? { target: span } : {}),
    };
  }),
  search: stepPresenter("memory", "memory", "memory", (step) => {
    const live = isStepLive(step);
    const searchDetails = !live ? parseMemorySearchToolDetails(step.details) : undefined;
    const query = searchDetails?.query ?? strArg(step.arguments, "query");
    return {
      category: "memory",
      verb: t(live ? "transcript.tool.memorySearch.run" : "transcript.tool.memorySearch.done"),
      ...(query ? { target: oneLine(query, 48) } : {}),
      ...(!live && step.status !== "error" && searchDetails
        ? { meta: matchCountMeta(searchDetails.hits.length, "transcript.tool.meta.matches") }
        : {}),
    };
  }),
};

const MCP_PRESENTER = stepPresenter("tools", "mcp", "generic", (step) => {
  const parsed = parseMcpToolName(step.name, step.namespace);
  const detail = step.label !== step.name ? oneLine(step.label, 52) : undefined;
  return {
    category: "mcp",
    verb: parsed.toolName,
    ...(parsed.namespace ? { namespace: parsed.namespace } : {}),
    ...(detail ? { target: detail } : {}),
  };
});

const GENERIC_PRESENTER = bucketPresenter("tools", "generic", STEP_BUCKET);

export function resolveToolPresenter(name: string, namespace?: string): ToolPresenter {
  const known = TOOL_PRESENTERS[name.toLowerCase()];
  if (known) return known;
  return namespace || parseMcpToolName(name).namespace ? MCP_PRESENTER : GENERIC_PRESENTER;
}

export function toolActivity(name: string): ActivityKind {
  return resolveToolPresenter(name).activityKind;
}

export function classifyTool(
  name: string,
  _args: Record<string, unknown> = {},
  namespace?: string,
): ToolCategory {
  return resolveToolPresenter(name, namespace).category;
}

export function describeToolStep(step: ToolStep): ToolHeadline {
  return resolveToolPresenter(step.name, step.namespace).describe(step);
}

export function formatToolLabel(name: string, args: Record<string, unknown>): string {
  const formatted = resolveToolPresenter(name).formatLabel?.(args);
  if (formatted) return formatted;
  for (const key of DETAIL_LABEL_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return oneLine(val);
  }
  return name;
}
