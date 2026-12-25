import type { TaskStreamEvent } from "@eevee/protocol/client";
import { isOutputFinished } from "./worker-tasks-core.ts";

export const TASK_LOG_STREAM_BYTES = 48 * 1024;
export const TASK_LOG_RETAIN_CHARS = 512 * 1024;

export type TaskLogState = {
  readonly text: string;
  readonly cut: boolean;
  readonly totalBytes: number;
  readonly done: boolean;
  readonly failed: boolean;
};

export const INITIAL_TASK_LOG_STATE: TaskLogState = {
  text: "",
  cut: false,
  totalBytes: 0,
  done: false,
  failed: false,
};

export function reduceTaskLogState(
  state: TaskLogState,
  event: TaskStreamEvent,
  limit = TASK_LOG_RETAIN_CHARS,
): TaskLogState {
  switch (event.type) {
    case "snapshot": {
      const text = event.output.text.slice(-limit);
      return {
        text,
        cut: event.output.fromByte > 0 || text.length < event.output.text.length,
        totalBytes: event.output.totalBytes,
        done: false,
        failed: false,
      };
    }
    case "chunk": {
      const combined = state.text + event.text;
      return {
        text: combined.slice(-limit),
        cut: state.cut || combined.length > limit,
        totalBytes: Math.max(state.totalBytes, event.totalBytes),
        done: false,
        failed: false,
      };
    }
    case "end":
      return {
        ...state,
        done: isOutputFinished(event),
        failed: event.reason === "failed",
      };
    default:
      return state;
  }
}
