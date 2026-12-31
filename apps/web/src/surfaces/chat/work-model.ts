import { type AgentRef, extractContentText, type ProjectId } from "@eevee/protocol";
import type { Locale } from "../../i18n.ts";
import { codeModeModel } from "../../tool-inspector/codemode.ts";
import type { ToolInspectorRequest } from "../../tool-inspector/ToolInspectorDialog.tsx";
import type { ToolLineState } from "../../ui/ToolLine.tsx";
import { stripThinkingBlocks } from "../history/lookup.ts";
import { labels } from "./labels.ts";
import type { DispatchStep, NoticeRow, Step, TaskStep, ToolStep } from "./timeline.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function activeTool(step: ToolStep) {
  return (
    step.status === "running" ||
    step.status === "pending" ||
    step.status === "sleeping" ||
    step.status === "waiting"
  );
}

export function stepAborted(step: ToolStep) {
  return (
    step.status === "failed" &&
    (/\bwas aborted\b/i.test(extractContentText(step.output)) ||
      (isObject(step.details) && step.details.aborted === true))
  );
}

export function toolItemState(step: ToolStep): ToolLineState {
  if (stepAborted(step)) return "cancelled";
  if (step.status === "running") return "running";
  if (activeTool(step) || step.status === "unpaired") return "waiting";
  if (step.exitCode !== undefined && step.exitCode !== 0) return "warning";
  if (step.status === "failed") return "failed";
  if (step.name === "worker" && isObject(step.details) && step.details.closed === false)
    return "warning";
  return "done";
}

export function taskLineState(task: TaskStep["task"]): ToolLineState {
  if (task.status === "cancelled" || task.status === "interrupted") return "cancelled";
  if (task.exitCode) return "warning";
  if (task.status === "timed_out") return "warning";
  if (task.status === "failed" || task.error) return "failed";
  return "done";
}

export function toolLineContent(step: ToolStep, exitLabel: string): string {
  const args = step.args ?? {};
  let base = "";
  if (typeof args.command === "string") base = args.command;
  else if (step.name === "open" && typeof args.ref === "string") base = args.ref;
  else if (typeof args.pattern === "string") {
    base = typeof args.path === "string" ? `${args.pattern} · ${args.path}` : args.pattern;
  } else if (typeof args.path === "string") base = args.path;
  else if (step.name === "ticket") {
    base = [args.action, args.ticketId ?? args.query].filter(Boolean).join(" ");
  } else if (step.name === "ask_user" && Array.isArray(args.questions)) {
    const questions = args.questions
      .map((item) => (isObject(item) && typeof item.question === "string" ? item.question : ""))
      .filter(Boolean);
    base =
      questions.slice(0, 2).join(" / ") ||
      (typeof args.questionId === "string" ? args.questionId : "");
  } else {
    const fallback = args.title ?? args.query ?? args.questionId ?? args.taskId ?? args.ticketId;
    if (typeof fallback === "string") base = fallback;
  }
  if (step.exitCode !== undefined && step.exitCode !== 0) {
    base += `${base ? " · " : ""}${exitLabel} ${step.exitCode}`;
  }
  return base;
}

function isHiddenReceipt(step: Step): boolean {
  if (step.kind !== "tool") return false;
  if (step.name === "end_turn") return true;
  return step.name === "message_router" && step.status === "done";
}

function isWorkNotice(step: Step) {
  return step.kind === "notice" && (step.source === "worker" || step.source === "ticket");
}

export function isStandaloneWorkNotice(step: Step): step is NoticeRow {
  return step.kind === "notice" && !isWorkNotice(step);
}

function pairedDispatchSet(steps: readonly Step[]): Set<Step> {
  const set = new Set<Step>();
  for (const step of steps) {
    if (step.kind === "tool" && step.dispatchNote) set.add(step.dispatchNote);
  }
  return set;
}

function explicitWorkerId(step: ToolStep): string | undefined {
  if (isObject(step.details) && typeof step.details.workerId === "string")
    return step.details.workerId;
  if (typeof step.args?.workerId === "string") return step.args.workerId;
  return undefined;
}

export function workerIds(step: ToolStep): { workerId?: string; ticketId?: string } {
  const args = step.args ?? {};
  const details = isObject(step.details) ? step.details : undefined;
  let workerId = explicitWorkerId(step);
  let ticketId =
    typeof details?.ticketId === "string"
      ? details.ticketId
      : typeof args.ticketId === "string"
        ? args.ticketId
        : undefined;
  const note = step.dispatchNote;
  if (note) {
    if (!workerId && ticketId && note.ticketId === ticketId) workerId = note.workerId;
    if (!ticketId && workerId && note.workerId === workerId) ticketId = note.ticketId;
  }
  return {
    ...(workerId ? { workerId } : {}),
    ...(ticketId ? { ticketId } : {}),
  };
}

export function pairDispatches(run: readonly Step[]): Step[] {
  const steps = run.slice();
  const assignedTool = new Set<number>();
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s?.kind === "tool" && s.name === "worker" && s.dispatchNote) assignedTool.add(i);
  }
  for (let i = 0; i < steps.length; i++) {
    const d = steps[i];
    if (d?.kind !== "dispatch") continue;
    let chosen = -1;
    let fallback = -1;
    for (let j = 0; j < i; j++) {
      const t = steps[j];
      if (
        t?.kind !== "tool" ||
        t.name !== "worker" ||
        t.args?.action === "close" ||
        t.status === "failed" ||
        assignedTool.has(j)
      )
        continue;
      if (explicitWorkerId(t) !== d.workerId) continue;
      if (fallback < 0) fallback = j;
      const sentText = t.args?.action === "start" ? t.args?.prompt : t.args?.message;
      if (typeof sentText === "string" && sentText === d.text) {
        chosen = j;
        break;
      }
    }
    if (chosen < 0) chosen = fallback;
    if (chosen >= 0) {
      steps[chosen] = { ...(steps[chosen] as ToolStep), dispatchNote: d };
      assignedTool.add(chosen);
    }
  }
  return steps;
}

export function visibleWorkSteps(steps: readonly Step[]): Step[] {
  const paired = pairedDispatchSet(steps);
  return steps.filter((step) => {
    if (step.kind === "thinking") return Boolean(step.streaming);
    if (step.kind === "dispatch") return !paired.has(step);
    if (isHiddenReceipt(step)) return false;
    return true;
  });
}

export function hasVisibleWorkSteps(steps: readonly Step[]): boolean {
  return visibleWorkSteps(steps).length > 0;
}

export type WorkAnchor = { entryId?: number; resultId?: number; key: string };

export function hiddenAnchorSteps(steps: readonly Step[]): WorkAnchor[] {
  const visible = new Set(visibleWorkSteps(steps));
  const seen = new Set<string>();
  return steps.flatMap((step) => {
    if (visible.has(step) || step.kind === "thinking") return [];
    if (step.kind === "dispatch") {
      const pairedByTool = steps.some(
        (s) =>
          s.kind === "tool" &&
          s.dispatchNote?.entryId !== undefined &&
          s.dispatchNote.entryId === step.entryId,
      );
      if (pairedByTool) return [];
    }
    const anchorKey = `a:${step.key}`;
    if (seen.has(anchorKey)) return [];
    seen.add(anchorKey);
    return [
      {
        key: anchorKey,
        ...(step.entryId !== undefined ? { entryId: step.entryId } : {}),
        ...(step.kind === "tool" && step.resultId !== undefined ? { resultId: step.resultId } : {}),
      },
    ];
  });
}

export function stepMatchesReveal(step: Step, reveal?: number) {
  if (reveal === undefined) return false;
  if (step.entryId === reveal) return true;
  if (step.kind === "tool") {
    if (step.resultId === reveal) return true;
    return step.dispatchNote?.entryId === reveal;
  }
  return false;
}

function stepIssues(step: Step): { issues: number; cancelled: number } {
  if (step.kind === "tool") {
    const st = toolItemState(step);
    if (step.name === "codemode") {
      const model = codeModeModel(step);
      const parentExtra = st === "failed" && model.errors === 0 ? 1 : 0;
      return {
        issues: model.errors + parentExtra,
        cancelled: (st === "cancelled" ? 1 : 0) + model.cancelled,
      };
    }
    return {
      issues: st === "warning" || st === "failed" ? 1 : 0,
      cancelled: st === "cancelled" ? 1 : 0,
    };
  }
  if (step.kind === "task") {
    const st = taskLineState(step.task);
    return {
      issues: st === "warning" || st === "failed" ? 1 : 0,
      cancelled: st === "cancelled" ? 1 : 0,
    };
  }
  if (step.kind === "notice") {
    return {
      issues: step.status === "failed" ? 1 : 0,
      cancelled: step.status === "stopped" ? 1 : 0,
    };
  }
  return { issues: 0, cancelled: 0 };
}

export type WorkSummary = {
  state: "running" | "waiting" | "done" | "warning" | "cancelled";
  summary: string;
  total: number;
  issues: number;
  cancelled: number;
};

export function workSummary(steps: readonly Step[], locale: Locale): WorkSummary {
  const t = labels[locale];
  const visible = visibleWorkSteps(steps);
  let ops = 0;
  let workerOps = 0;
  let tasks = 0;
  let updates = 0;
  let hasRunning = false;
  let hasLiveThinking = false;
  let hasWaiting = false;
  let issues = 0;
  let cancelled = 0;

  for (const step of visible) {
    if (step.kind === "thinking") {
      hasRunning = true;
      hasLiveThinking = true;
      continue;
    }
    if (step.kind === "tool") {
      if (step.name === "worker") workerOps += 1;
      else ops += 1;
      const st = toolItemState(step);
      if (st === "running") hasRunning = true;
      else if (st === "waiting") hasWaiting = true;
    } else if (step.kind === "dispatch") {
      workerOps += 1;
    } else if (step.kind === "task") {
      tasks += 1;
    } else if (step.kind === "notice") {
      updates += 1;
    }
    const agg = stepIssues(step);
    issues += agg.issues;
    cancelled += agg.cancelled;
  }

  const parts: string[] = [];
  if (ops) parts.push(t.tools(ops));
  if (workerOps) parts.push(t.collabWorkers(workerOps));
  if (tasks) parts.push(t.workTasks(tasks));
  if (updates) parts.push(t.workUpdates(updates));
  if (hasRunning) parts.push(hasLiveThinking ? t.thinkingActive : t.statuses.running);
  if (cancelled) parts.push(t.workInterrupted(cancelled));
  if (issues) parts.push(t.workIssues(issues));

  const total = ops + workerOps + tasks + updates;
  const summary = parts.length ? parts.join(" · ") : t.thinkingActive;
  const state: WorkSummary["state"] = hasRunning
    ? "running"
    : hasWaiting
      ? "waiting"
      : issues > 0
        ? "warning"
        : cancelled > 0
          ? "cancelled"
          : "done";
  return { state, summary, total, issues, cancelled };
}

export function toolInspectorRequest(
  step: ToolStep,
  context: { projectId: ProjectId; owner: AgentRef; conversationId: number },
  childId?: string,
): ToolInspectorRequest {
  const resultOnly = step.resultId !== undefined && step.entryId === step.resultId;
  const base: ToolInspectorRequest = {
    owner: context.owner,
    conversationId: context.conversationId,
    toolCallId: step.callId,
    ...(step.entryId !== undefined && !resultOnly ? { callEntryId: step.entryId } : {}),
    ...(step.resultId !== undefined ? { resultEntryId: step.resultId } : {}),
    toolName: step.name,
  };
  return childId !== undefined ? { ...base, childId } : base;
}

export type PreviewText = {
  text: string;
  truncated: boolean;
  totalLines: number;
  totalChars: number;
};

export const OUTPUT_PREVIEW_LIMITS = { maxChars: 1200, maxLines: 24 } as const;

export function previewText(text: string, maxChars: number, maxLines: number): PreviewText {
  const lines = text.split("\n");
  const totalLines = lines.length;
  const totalChars = text.length;
  const lineCut = lines.slice(0, maxLines).join("\n");
  const truncated = totalLines > maxLines || lineCut.length > maxChars;
  const sliced = truncated ? lineCut.slice(0, maxChars).trimEnd() : lineCut;
  return { text: sliced, truncated, totalLines, totalChars };
}

export function outputPreview(
  output: unknown,
  limits: { maxChars: number; maxLines: number } = OUTPUT_PREVIEW_LIMITS,
): PreviewText {
  const text = extractContentText(stripThinkingBlocks(output));
  return previewText(text, limits.maxChars, limits.maxLines);
}

export type WorkerLineView = {
  state: ToolLineState;
  type: string;
  content: string;
  mono: boolean;
};

export function plainSummary(text: string | undefined, maxChars = 56): string {
  const plain = String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*(?:#{1,6}|>)\s+/gm, " ")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s*[-*+]\s+/gm, " ")
    .replace(/^\s*\d+\.\s+/gm, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(plain);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : plain;
}

export function workerMessageText(step: ToolStep): string {
  const args = step.args ?? {};
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
  const dispatchText = step.dispatchNote?.text;
  if (args.action === "start") {
    if (nonEmpty(args.prompt)) return args.prompt;
    if (nonEmpty(dispatchText)) return dispatchText;
    return nonEmpty(args.title) ? args.title : "";
  }
  if (args.action === "send") {
    return nonEmpty(args.message) ? args.message : (dispatchText ?? "");
  }
  return "";
}

export function summaryCoversBodyText(
  text: string,
  headerText: string,
  headerClipped: boolean,
): boolean {
  if (headerClipped || text !== text.trim()) return false;
  if (!text || !headerText.includes(text)) return false;
  if (/[\r\n\t]/.test(text) || /\s{2,}/.test(text)) return false;
  if (/(?:https?:\/\/|eevee:)/i.test(text)) return false;
  return plainSummary(text, Number.MAX_SAFE_INTEGER) === text;
}

export function toolInputDetail(
  step: ToolStep,
  { headerText, headerClipped }: { headerText: string; headerClipped: boolean },
): string | undefined {
  const args = step.args;
  if (!args) return undefined;
  const parts: string[] = [];
  if (
    typeof args.command === "string" &&
    args.command.trim() &&
    !summaryCoversBodyText(args.command, headerText, headerClipped)
  ) {
    parts.push(args.command);
  }
  if (
    (step.name === "bash" || step.name === "powershell") &&
    typeof args.timeout === "number" &&
    Number.isFinite(args.timeout)
  ) {
    parts.push(`timeout: ${args.timeout}`);
  }
  if (step.name === "open" && args.as === "path") parts.push("as: path");
  if (step.name === "read" || step.name === "open") {
    const range: string[] = [];
    if (typeof args.offset === "number" && Number.isFinite(args.offset))
      range.push(`offset: ${args.offset}`);
    if (typeof args.limit === "number" && Number.isFinite(args.limit))
      range.push(`limit: ${args.limit}`);
    if (range.length) parts.push(range.join(", "));
  }
  if (parts.length) return parts.join("\n");
  if (step.name === "write" && typeof args.content === "string" && args.content.trim())
    return args.content;
  return undefined;
}

export function closeWorkerTasks(
  details: unknown,
): { id: string; status: string; command: string }[] {
  if (!isObject(details) || !Array.isArray(details.tasks)) return [];
  return details.tasks.flatMap((task) => {
    if (!isObject(task) || typeof task.id !== "string") return [];
    return [
      {
        id: task.id,
        status: typeof task.status === "string" ? task.status : "",
        command: typeof task.command === "string" ? task.command : "",
      },
    ];
  });
}

export function workerToolLine(step: ToolStep, locale: Locale): WorkerLineView {
  const t = labels[locale];
  const args = step.args ?? {};
  const details = isObject(step.details) ? step.details : undefined;
  const state = toolItemState(step);
  const { workerId, ticketId } = workerIds(step);
  const subject = workerId ?? (ticketId ? `#${ticketId}` : "");
  const errSummary = plainSummary(extractContentText(step.output), 40);

  if (args.action === "start") {
    const summary =
      state === "failed" && errSummary
        ? `${t.failed} · ${errSummary}`
        : plainSummary(workerMessageText(step), 56);
    return {
      state,
      type: "Start Worker",
      content: [subject, summary].filter(Boolean).join(" · ") || t.collabWorker,
      mono: false,
    };
  }
  if (args.action === "close") {
    let summary = t.workerClosedShort;
    if (details?.closed === false) summary = t.workerCloseBusy;
    else if (state === "failed") summary = errSummary ? `${t.failed} · ${errSummary}` : t.failed;
    else if (state === "running") summary = t.statuses.running;
    else if (state === "waiting") summary = t.statuses.waiting;
    else if (state === "cancelled") summary = t.stopped;
    return {
      state,
      type: "Close Worker",
      content: [subject, summary].filter(Boolean).join(" · ") || t.collabWorker,
      mono: false,
    };
  }
  const summary =
    state === "failed" && errSummary
      ? `${t.failed} · ${errSummary}`
      : plainSummary(workerMessageText(step), 56);
  return {
    state,
    type: args.action === "send" || args.action === undefined ? "Router → Worker" : "Worker",
    content: [subject, summary].filter(Boolean).join(" · ") || t.collabWorker,
    mono: false,
  };
}

export function noticeWorkLine(row: NoticeRow, locale: Locale): WorkerLineView {
  const t = labels[locale];
  const text = row.text || row.title || "";
  if (row.source === "worker") {
    const subject = row.workerId ?? t.worker;
    const state: ToolLineState =
      row.status === "failed" ? "failed" : row.status === "stopped" ? "cancelled" : "done";
    const summary = plainSummary(text, 54);
    let content = [subject, summary].filter(Boolean).join(" · ");
    if (state === "failed")
      content = [subject, summary ? `${t.failed} · ${summary}` : t.failed]
        .filter(Boolean)
        .join(" · ");
    if (state === "cancelled")
      content = [subject, `${t.stopped}${summary ? ` · ${summary}` : ""}`]
        .filter(Boolean)
        .join(" · ");
    return { state, type: "Worker → Router", content: content || t.worker, mono: false };
  }
  return {
    state: "done",
    type: "Ticket",
    content: [row.ticketId, plainSummary(text, 56)].filter(Boolean).join(" · ") || t.ticket,
    mono: false,
  };
}

export function dispatchWorkLine(step: DispatchStep): WorkerLineView {
  return {
    state: "done",
    type: "Router → Worker",
    content: `${step.workerId} · ${plainSummary(step.text, 56)}`,
    mono: false,
  };
}

export type { DispatchStep, NoticeRow };
