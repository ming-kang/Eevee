import { BackgroundTaskId, type ShellToolDetails } from "@eevee/protocol";
import { createContext } from "react";
import type { Problem } from "./error-messages.ts";
import type { ToolStep } from "./transcript.ts";
import { toolInProgress } from "./transcript-tools.ts";

export const ShellHandoffContext = createContext<
  ((taskId: BackgroundTaskId) => Promise<void>) | undefined
>(undefined);

export function shellHandoffTaskId(
  step: Pick<ToolStep, "name" | "status" | "args" | "details">,
  live: boolean,
): BackgroundTaskId | undefined {
  if (!live || step.status === "preparing" || !toolInProgress(step.status)) return undefined;
  if (step.name !== "bash" && step.name !== "powershell") return undefined;
  if (step.args?.async === true) return undefined;
  const details = step.details as Partial<ShellToolDetails> | undefined;
  return details?.kind === "shell" &&
    details.shell === step.name &&
    typeof details.command === "string" &&
    details.backgrounded === false &&
    BackgroundTaskId.is(details.taskId)
    ? details.taskId
    : undefined;
}

export function shellHandoffProblem(problem: Problem): Problem {
  if (problem.code !== "task_not_running" && problem.code !== "task_not_found") return problem;
  return { ...problem, text: "The command has already finished or moved to the background." };
}
