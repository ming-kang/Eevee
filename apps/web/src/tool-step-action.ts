import type { ToolStep } from "./transcript.ts";
import { toolAction } from "./transcript-tools.ts";
import { toolRecordTarget } from "./work-summary.ts";

export type OpenRecord = (entryId: number, toolCallId: string, name: string) => void;

export function toolStepAction(step: ToolStep, openRecord?: OpenRecord) {
  const target = openRecord && toolRecordTarget(step);
  if (target)
    return {
      kind: "record",
      record: () => openRecord(target.entryId, target.toolCallId, step.name),
    } as const;
  const { args, output } = step;
  const expandable = Boolean(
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
  return { kind: expandable ? "inline" : "none" } as const;
}
