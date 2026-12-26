import type { InboxState, LiveState, TaskId } from "@earendil-works/pi-durable";

export function runFailureOf(live: Pick<LiveState, "run" | "runFailure"> | undefined) {
  if (live?.run || !live?.runFailure) return undefined;
  const { reason } = live.runFailure;
  return reason === "aborted" || reason === "reset" ? undefined : live.runFailure;
}

export function pendingQuestionOf(
  live: Pick<LiveState, "run" | "tools"> | undefined,
): { taskId: TaskId; text: string } | undefined {
  const slot = (live?.tools ?? []).find(
    (item) =>
      item.name === "ask_router" &&
      item.taskId !== undefined &&
      (item.status === "sleeping" || item.status === "waiting"),
  );
  if (slot?.taskId === undefined) return undefined;
  const details = slot.details as { question?: unknown } | undefined;
  return {
    taskId: slot.taskId,
    text: typeof details?.question === "string" ? details.question : "",
  };
}

export function isWaitingOnQuestion(live: Pick<LiveState, "run" | "tools"> | undefined): boolean {
  return pendingQuestionOf(live) !== undefined;
}

export function inboxHasPendingInput(inbox: InboxState | undefined): boolean {
  return inbox?.items.some((item) => item.mode !== "write") ?? false;
}
