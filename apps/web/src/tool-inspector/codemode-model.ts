import { sanitizeOutput } from "@eevee/protocol";
import { toolName } from "../lib/tool-name.ts";
import type { ToolStep } from "../surfaces/chat/timeline.ts";

export const CODE_MODE_PREVIEW_LIMIT = 6;

export type CodeModeChildStatus =
  "ok" | "error" | "cancelled" | "running" | "waiting" | "unfinished";

export type CodeModeScriptState = "running" | "waiting" | "done" | "failed" | "cancelled";

export type CodeModeStepInput = Pick<
  ToolStep,
  | "callId"
  | "status"
  | "args"
  | "output"
  | "details"
  | "diagnostics"
  | "nested"
  | "resultId"
  | "durationMs"
>;

export type CodeModeChild = {
  readonly childId: string;
  readonly index: number;
  readonly rawName: string;
  readonly type: string;
  readonly status: CodeModeChildStatus;
  readonly target: string;
  readonly argsState: "full" | "cut" | "missing";
  readonly parsedArgs?: Record<string, unknown>;
  readonly error?: string;
  readonly durationMs?: number;
};

export type CodeModeModel = {
  readonly sourceKind: "live" | "settled" | "record" | "unavailable";
  readonly childrenKnown: boolean;
  readonly children: readonly CodeModeChild[];
  readonly totalCount: number;
  readonly errors: number;
  readonly cancelled: number;
  readonly unfinished: number;
  readonly scriptState: CodeModeScriptState;
  readonly code: string;
  readonly codeKnown: boolean;
};

export type CodeModePreviewPlan = {
  readonly visible: readonly CodeModeChild[];
  readonly hiddenCount: number;
  readonly issuesCount: number;
  readonly shownIssuesCount: number;
  readonly hiddenIssuesCount: number;
  readonly firstIssueId?: string;
  readonly firstHiddenIssueId?: string;
};

export type CodeModeInspectorTab = "children" | "code" | "output";

export type CodeModeChildSource =
  | { readonly kind: "live"; readonly items: readonly Record<string, unknown>[] }
  | { readonly kind: "settled"; readonly items: readonly Record<string, unknown>[] }
  | { readonly kind: "record"; readonly items: readonly Record<string, unknown>[] }
  | { readonly kind: "unknown" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function cleanShort(value: string, max = 120): string {
  const oneLine = sanitizeOutput(value).replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function computeTarget(
  rawName: string,
  args: Record<string, unknown> | undefined,
  subject: Record<string, unknown> | undefined,
): string {
  if (rawName === "open") {
    const ref =
      (args ? nonEmptyString(args.ref) : undefined) ??
      (isRecord(subject) ? nonEmptyString(subject.ref) : undefined);
    return ref ? cleanShort(ref) : "";
  }
  const path =
    (isRecord(subject) ? nonEmptyString(subject.path) : undefined) ??
    (args ? nonEmptyString(args.path) : undefined);
  const command = args ? nonEmptyString(args.command) : undefined;
  if ((rawName === "bash" || rawName === "powershell") && command) return cleanShort(command);
  const pattern = args ? nonEmptyString(args.pattern) : undefined;
  if (pattern) return cleanShort(path ? `${pattern} · ${path}` : pattern);
  if (path) return cleanShort(path);
  const query = args ? nonEmptyString(args.query) : undefined;
  if (query) return cleanShort(query);
  return "";
}

function parseObjectArgs(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function codeModeChildSource(step: CodeModeStepInput): CodeModeChildSource {
  const hasSettledResult =
    step.resultId !== undefined || step.status === "done" || step.status === "failed";
  if (!hasSettledResult) {
    if (!Array.isArray(step.nested)) return { kind: "unknown" };
    const items = step.nested
      .filter(isRecord)
      .filter((slot) => slot.parentCallId === undefined || slot.parentCallId === step.callId);
    return { kind: "live", items };
  }
  const detailsCalls =
    isRecord(step.details) && Array.isArray(step.details.calls)
      ? step.details.calls.filter(isRecord)
      : undefined;
  if (detailsCalls) return { kind: "settled", items: detailsCalls };
  if (isRecord(step.nested) && Array.isArray(step.nested.calls)) {
    const items = step.nested.calls.filter(isRecord);
    const complete = step.nested.complete !== false;
    if (!complete && items.length === 0) return { kind: "unknown" };
    return { kind: "record", items };
  }
  return { kind: "unknown" };
}

export function sourceChildStatus(
  item: Record<string, unknown>,
  kind: "live" | "settled" | "record",
): CodeModeChildStatus {
  if (kind === "live") {
    switch (item.status) {
      case "done":
        if (isRecord(item.summary) && typeof item.summary.isError === "boolean") {
          return item.summary.isError ? "error" : "ok";
        }
        return "unfinished";
      case "running":
        return "running";
      case "pending":
      case "sleeping":
      case "waiting":
        return "waiting";
      default:
        return "unfinished";
    }
  }
  if (kind === "settled") {
    return item.status === "ok" ||
      item.status === "error" ||
      item.status === "cancelled" ||
      item.status === "running"
      ? item.status
      : "unfinished";
  }
  return item.status === "ok" || item.status === "error" ? item.status : "unfinished";
}

export function codeModeScriptState(step: CodeModeStepInput): CodeModeScriptState {
  if (step.status === "running" || step.status === "pending") return "running";
  if (step.status === "sleeping" || step.status === "waiting") return "waiting";
  if (step.resultId === undefined && step.status !== "done" && step.status !== "failed") {
    return "running";
  }
  if (
    Array.isArray(step.diagnostics) &&
    step.diagnostics.some((item) => isRecord(item) && item.code === "aborted")
  ) {
    return "cancelled";
  }
  if (step.status === "failed") {
    if (typeof step.output === "string") {
      return step.output.includes("Tool codemode was aborted") ? "cancelled" : "failed";
    }
    if (Array.isArray(step.output)) {
      for (const block of step.output) {
        if (
          isRecord(block) &&
          block.type === "text" &&
          typeof block.text === "string" &&
          block.text.includes("Tool codemode was aborted")
        ) {
          return "cancelled";
        }
      }
    }
    return "failed";
  }
  return "done";
}

function fromChildSourceItem(
  item: Record<string, unknown>,
  kind: "live" | "settled" | "record",
  index: number,
  parentCallId: string,
): CodeModeChild {
  const rawName = nonEmptyString(item.name) ?? "Tool";
  let childId: string;
  let parsedArgs: Record<string, unknown> | undefined;
  let argsState: CodeModeChild["argsState"];
  let durationMs: number | undefined;
  let rawError: unknown;

  if (kind === "live") {
    childId = nonEmptyString(item.callId) ?? `${parentCallId}/c${index + 1}`;
    parsedArgs = isRecord(item.arguments) ? item.arguments : undefined;
    argsState = parsedArgs ? "full" : "missing";
    const summary = isRecord(item.summary) ? item.summary : undefined;
    rawError = summary?.error;
    durationMs = typeof summary?.durationMs === "number" ? summary.durationMs : undefined;
  } else if (kind === "settled") {
    const idPart = typeof item.id === "number" || typeof item.id === "string" ? item.id : index + 1;
    childId = `${parentCallId}/c${idPart}`;
    const argsText = typeof item.args === "string" ? item.args : undefined;
    parsedArgs = parseObjectArgs(argsText);
    argsState = parsedArgs ? "full" : argsText !== undefined ? "cut" : "missing";
    rawError = item.error;
    durationMs = typeof item.durationMs === "number" ? item.durationMs : undefined;
  } else {
    childId = nonEmptyString(item.id) ?? `${parentCallId}/r${index + 1}`;
    parsedArgs = isRecord(item.arguments) ? item.arguments : undefined;
    argsState = parsedArgs ? "full" : "missing";
    rawError = item.error;
    durationMs = typeof item.durationMs === "number" ? item.durationMs : undefined;
  }

  const subject = isRecord(item.subject) ? item.subject : undefined;
  const errorString = nonEmptyString(rawError);
  const error = errorString !== undefined ? cleanShort(errorString, 1000) : undefined;
  return {
    childId,
    index,
    rawName,
    type: toolName(rawName),
    status: sourceChildStatus(item, kind),
    target: computeTarget(rawName, parsedArgs, subject),
    argsState,
    ...(parsedArgs !== undefined ? { parsedArgs } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

export function codeModeModel(step: CodeModeStepInput): CodeModeModel {
  const source = codeModeChildSource(step);
  const children =
    source.kind === "unknown"
      ? []
      : source.items.map((item, index) =>
          fromChildSourceItem(item, source.kind, index, step.callId),
        );
  let errors = 0;
  let cancelled = 0;
  let unfinished = 0;
  for (const child of children) {
    if (child.status === "error") errors += 1;
    else if (child.status === "cancelled") cancelled += 1;
    else if (child.status === "unfinished") unfinished += 1;
  }
  const code = typeof step.args?.code === "string" ? step.args.code : "";
  return {
    sourceKind: source.kind === "unknown" ? "unavailable" : source.kind,
    childrenKnown: source.kind !== "unknown",
    children,
    totalCount: children.length,
    errors,
    cancelled,
    unfinished,
    scriptState: codeModeScriptState(step),
    code,
    codeKnown: typeof step.args?.code === "string",
  };
}

function isIssueStatus(status: CodeModeChildStatus): boolean {
  return status === "error" || status === "cancelled" || status === "unfinished";
}

export function filterCodeModeChildren(
  model: CodeModeModel,
  onlyIssues: boolean,
): readonly CodeModeChild[] {
  return onlyIssues
    ? model.children.filter((child) => isIssueStatus(child.status))
    : model.children;
}

export function previewPlan(
  model: CodeModeModel,
  limit: number = CODE_MODE_PREVIEW_LIMIT,
): CodeModePreviewPlan {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : CODE_MODE_PREVIEW_LIMIT;
  const visible = model.children.slice(0, max);
  const firstIssue = model.children.find((child) => isIssueStatus(child.status));
  const firstHiddenIssue = model.children.slice(max).find((child) => isIssueStatus(child.status));
  const shownIssuesCount = visible.filter((child) => isIssueStatus(child.status)).length;
  const issuesCount = model.errors + model.cancelled + model.unfinished;
  return {
    visible,
    hiddenCount: Math.max(0, model.totalCount - visible.length),
    issuesCount,
    shownIssuesCount,
    hiddenIssuesCount: Math.max(0, issuesCount - shownIssuesCount),
    ...(firstIssue ? { firstIssueId: firstIssue.childId } : {}),
    ...(firstHiddenIssue ? { firstHiddenIssueId: firstHiddenIssue.childId } : {}),
  };
}

export function previewRowsClickable(model: CodeModeModel): boolean {
  return model.sourceKind !== "live";
}

export function initialCodeModeTab(
  model: CodeModeModel,
  childId: string | undefined,
  hasScriptOutput: boolean,
): CodeModeInspectorTab {
  if (childId || !model.childrenKnown || model.totalCount > 0) return "children";
  return hasScriptOutput ? "output" : "code";
}
