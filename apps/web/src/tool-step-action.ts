import type { ToolStep } from "./transcript.ts";
import { toolAction } from "./transcript-tools.ts";
import { toolRecordTarget } from "./work-summary.ts";

export type OpenRecord = (entryId: number, toolCallId: string) => void;

export function toolStepAction(step: ToolStep, chat: boolean, openRecord?: OpenRecord) {
  const target = openRecord && toolRecordTarget(step);
  const record = target && (() => openRecord(target.entryId, target.toolCallId));
  if (chat && record) return { kind: "record", record } as const;
  const { args, output } = step;
  const expandable = Boolean(
    record ||
      output ||
      step.images?.length ||
      step.diagnostics?.length ||
      step.children?.length ||
      step.details ||
      args?.command ||
      args?.code ||
      args?.edits ||
      args?.guidance ||
      args?.content !== undefined ||
      args?.message ||
      args?.prompt ||
      (args && (step.name.startsWith("mcp__") || !toolAction(step.name, step))),
  );
  return { kind: expandable ? "inline" : "none", record } as const;
}
