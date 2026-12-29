import type { ToolDiagnostic } from "@eevee/protocol";
import type { TranscriptImages } from "./transcript.ts";

export type ToolStep = {
  key: string;
  entryKey?: string;
  name: string;
  args?: Record<string, unknown>;
  runsCode?: boolean;
  output: string;
  images?: TranscriptImages;
  details?: unknown;
  children?: ToolStep[];
  status:
    | "preparing"
    | "pending"
    | "running"
    | "sleeping"
    | "waiting"
    | "done"
    | "failed"
    | "unpaired";
  at?: number;
  durationMs?: number;
  diagnostics?: readonly ToolDiagnostic[];
};

export type ThoughtStep = {
  key: string;
  thinking: string;
  narration?: true;
  entryKey?: string;
  at?: number;
};

export type WorkedStep = ToolStep | ThoughtStep;

export function isThoughtStep(step: WorkedStep): step is ThoughtStep {
  return "thinking" in step;
}

export function isToolStep(step: WorkedStep): step is ToolStep {
  return !isThoughtStep(step);
}

export function toolAnchor(step?: WorkedStep) {
  if (step && isToolStep(step) && step.entryKey) return `tool:${step.entryKey}:${step.key}`;
  return;
}

export const replyThoughtKey = (key: string) => `reply-thought:${key}`;
