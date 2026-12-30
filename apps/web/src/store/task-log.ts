import type { AgentRef, BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import type { EeveeClient, TaskStreamEvent } from "@eevee/protocol/client";
import { agentKey, followStream, SharedStore, StoreCache, type StreamStatus } from "./shared.ts";
import { mergeTaskRecords } from "./task-state.ts";

type LogClient = Pick<EeveeClient, "streamTask">;

export type TaskLogSnapshot = StreamStatus & {
  task?: BackgroundTaskRecord;
  text: string;
  totalBytes: number;
  endByte: number;
  truncated: boolean;
  done: boolean;
};

const maxChars = 256 * 1024;
function tail(text: string) {
  if (text.length <= maxChars) return text;
  const start = text.length - maxChars;
  const code = text.charCodeAt(start);
  return text.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start);
}

class TaskLogStore extends SharedStore<TaskLogSnapshot> {
  #stream?: AbortController;
  #connect: (signal: AbortSignal) => AsyncIterable<TaskStreamEvent>;
  #update?: (task: BackgroundTaskRecord) => void;
  constructor(
    connect: (signal: AbortSignal) => AsyncIterable<TaskStreamEvent>,
    update?: (task: BackgroundTaskRecord) => void,
  ) {
    super(
      {
        connection: "closed",
        text: "",
        endByte: 0,
        totalBytes: 0,
        truncated: false,
        done: false,
      },
      80,
    );
    this.#connect = connect;
    this.#update = update;
  }

  protected start(signal: AbortSignal) {
    if (this.getSnapshot().done) return;
    signal.addEventListener(
      "abort",
      () => {
        this.#stream?.abort();
        this.patch({ connection: "closed" });
      },
      { once: true },
    );
    this.reconnect();
  }

  reconnect = () => {
    if (!this.retained || this.getSnapshot().done) return;
    this.#stream?.abort();
    this.#stream = new AbortController();
    const { signal } = this.#stream;
    this.patch({ connection: "connecting", error: undefined, done: false });
    void followStream(
      signal,
      () => this.#connect(signal),
      (event) => {
        const previous = this.getSnapshot();
        switch (event.type) {
          case "snapshot":
          case "status": {
            const task = mergeTaskRecords(previous.task, event.task);
            this.#update?.(task);
            const output = event.type === "snapshot" ? event.output : undefined;
            this.patch({
              task,
              connection: "open",
              error: undefined,
              ...(output && {
                text: tail(output.text),
                endByte: output.endByte,
                totalBytes: output.totalBytes,
                truncated: output.truncated || output.fromByte > 0 || output.text.length > maxChars,
              }),
            });
            break;
          }
          case "chunk": {
            if (event.endByte <= previous.endByte) return;
            if (event.fromByte !== previous.endByte) throw new Error("Task log stream out of sync");
            const text = previous.text + event.text;
            this.patch({
              text: tail(text),
              endByte: event.endByte,
              totalBytes: event.totalBytes,
              truncated: previous.truncated || text.length > maxChars,
            });
            break;
          }
          case "end":
            if (event.reason === "closed") throw new Error(event.message ?? event.reason);
            if (event.reason === "failed" || event.reason === "aborted") {
              this.patch({ connection: "error", error: new Error(event.message ?? event.reason) });
            } else this.patch({ done: event.reason === "terminal", connection: "closed" });
            return "done";
        }
      },
      (error) => this.patch({ connection: "error", error }),
    );
  };
}

type ReportTask = (projectId: ProjectId, owner: AgentRef, task: BackgroundTaskRecord) => void;

export class TaskLogHub {
  #logs = new StoreCache<TaskLogStore>(24);
  #api: LogClient;
  #report?: ReportTask;

  constructor(api: LogClient, report?: ReportTask) {
    this.#api = api;
    this.#report = report;
  }

  get(projectId: ProjectId, owner: AgentRef, taskId: BackgroundTaskId) {
    const key = `${agentKey(projectId, owner)}/${taskId}`;
    return this.#logs.get(
      key,
      () =>
        new TaskLogStore(
          (signal) =>
            this.#api.streamTask(projectId, owner, taskId, {
              signal,
              mode: "tail",
              bytes: 48 * 1024,
            }),
          (task) => this.#report?.(projectId, owner, task),
        ),
    );
  }
}
