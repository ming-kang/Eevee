import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Harness, TaskId, ToolTaskResult } from "@earendil-works/pi-durable";
import type { QuestionId, QuestionLocation } from "@eevee/protocol";
import { RouterQuestionDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";

export async function locateQuestion(
  harness: Harness,
  root: Conversation,
  id: QuestionId,
  context: Context,
): Promise<QuestionLocation> {
  const question = await harness.snapshot(RouterQuestionDoc, id, context);
  if (question?.id !== id) throw new ProjectError("question_not_found", `Unknown question ${id}`);
  if (question.askTaskId === undefined) return {};
  const task = await harness.getTask<ToolTaskResult>(
    question.askTaskId as TaskId<ToolTaskResult>,
    context,
  );
  if (task?.conversationId !== root.id || task.state.status !== "terminal") return {};
  const outcome = task.state.outcome;
  if (outcome.status !== "completed") return {};
  const result = outcome.result;
  return result.kind === "model" ? { entryId: result.entryId } : {};
}
