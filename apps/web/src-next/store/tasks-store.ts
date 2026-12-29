import type { AgentRef, BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import { client } from "../lib/client.ts";
import { type ProjectSnapshot, projectStore } from "./projects-store.ts";
import { type Activity, agentKey, SharedStore, StoreCache, useShared } from "./shared.ts";
import { TaskLogHub } from "./task-log.ts";
import { partitionTasks } from "./task-state.ts";

export { TaskLogHub, type TaskLogSnapshot } from "./task-log.ts";
export { mergeTaskRecords, partitionTasks } from "./task-state.ts";

export type TasksSnapshot = ReturnType<typeof partitionTasks> & {
  loading: boolean;
  loaded: boolean;
  error?: unknown;
};

type Revisions = Pick<SharedStore<ProjectSnapshot>, "subscribe" | "getSnapshot">;
type TasksClient = Pick<EeveeClient, "listTasks" | "readTask">;
export class TasksStore extends SharedStore<TasksSnapshot> {
  #projectId: ProjectId;
  #owner: AgentRef;
  #api: TasksClient;
  #missing = new Map<BackgroundTaskId, number>();
  #feed: () => Revisions;
  #signal?: AbortSignal;
  #timer?: ReturnType<typeof setTimeout>;
  #loading?: Promise<void>;
  #refreshAgain = false;
  #writes = new Map<BackgroundTaskId, BackgroundTaskRecord>();

  constructor(projectId: ProjectId, owner: AgentRef, api: TasksClient, feed: () => Revisions) {
    super({ ...partitionTasks([], []), loading: false, loaded: false });
    this.#projectId = projectId;
    this.#owner = owner;
    this.#api = api;
    this.#feed = feed;
  }

  protected start(signal: AbortSignal) {
    this.#signal = signal;
    const feed = this.#feed();
    let last: string | undefined;
    const check = () => {
      const { revisions, seq, reconnects, connection } = feed.getSnapshot();
      if (seq === undefined && connection !== "error") return;
      const revision =
        this.#owner.kind === "router"
          ? revisions?.routerTasks
          : revisions?.tickets[this.#owner.ticketId];
      const key = `${reconnects}:${revision ?? 0}`;
      if (key === last) return;
      last = key;
      if (this.#loading) this.#refreshAgain = true;
      else void this.refresh();
    };
    const stop = feed.subscribe(check);
    signal.addEventListener(
      "abort",
      () => {
        stop();
        clearTimeout(this.#timer);
        this.#loading = undefined;
        this.#refreshAgain = false;
        this.#writes.clear();
        this.patch({ loading: false });
      },
      { once: true },
    );
    check();
    if (last === undefined) this.#timer = setTimeout(this.refresh, 1500);
  }

  #schedule() {
    clearTimeout(this.#timer);
    if (this.retained && !this.#loading && this.getSnapshot().activeTasks.length) {
      this.#timer = setTimeout(this.refresh, 30_000);
    }
  }

  update = (task: BackgroundTaskRecord) => {
    const { tasks } = this.getSnapshot();
    if (this.#loading) this.#writes.set(task.id, task);
    this.patch(partitionTasks(tasks, [task, ...tasks.filter((t) => t.id !== task.id)]));
    this.#schedule();
  };

  refresh = (): Promise<void> => {
    const signal = this.#signal;
    if (!signal || signal.aborted) return Promise.resolve();
    if (this.#loading) return this.#loading;
    clearTimeout(this.#timer);
    this.patch({ loading: true, error: undefined });
    this.#loading = this.#read(signal).finally(() => {
      if (signal.aborted) return;
      this.#loading = undefined;
      this.#writes.clear();
      if (this.#refreshAgain) {
        this.#refreshAgain = false;
        void this.refresh();
      } else this.#schedule();
    });
    return this.#loading;
  };

  async #reconcile(tasks: BackgroundTaskRecord[], signal: AbortSignal) {
    const { activeTasks, finishedTasks } = this.getSnapshot();
    const now = Date.now();
    const reported = new Set(tasks.map((task) => task.id));
    const missing = activeTasks.filter((task) => !reported.has(task.id));
    const retained = finishedTasks.filter(
      (task) =>
        !reported.has(task.id) && task.endedAt !== undefined && now - task.endedAt < 300_000,
    );
    const recovered = await Promise.allSettled(
      missing.map((task) =>
        this.#api.readTask(this.#projectId, this.#owner, task.id, {
          signal,
          mode: "tail",
          bytes: 1,
        }),
      ),
    );
    if (signal.aborted) return;
    const deadlines = new Map<BackgroundTaskId, number>();
    for (const [i, task] of missing.entries()) {
      const result = recovered[i];
      if (result?.status === "fulfilled") retained.push(result.value.task);
      else {
        const deadline = this.#missing.get(task.id) ?? now + 120_000;
        if (now < deadline) {
          deadlines.set(task.id, deadline);
          retained.push(task);
        }
      }
    }
    this.#missing = deadlines;
    this.patch({
      ...partitionTasks(this.getSnapshot().tasks, [
        ...tasks,
        ...retained,
        ...this.#writes.values(),
      ]),
      loading: false,
      loaded: true,
    });
  }

  async #read(signal: AbortSignal) {
    try {
      const { tasks } = await this.#api.listTasks(this.#projectId, this.#owner, {
        limit: 100,
        signal,
      });
      if (!signal.aborted) await this.#reconcile(tasks, signal);
    } catch (error) {
      if (!signal.aborted) this.patch({ loading: false, error });
    }
  }
}

const lists = new StoreCache<TasksStore>(24);
function taskStore(projectId: ProjectId, owner: AgentRef) {
  return lists.get(
    agentKey(projectId, owner),
    () => new TasksStore(projectId, owner, client, () => projectStore(projectId)),
  );
}
const logs = new TaskLogHub(client, (projectId, owner, task) =>
  taskStore(projectId, owner).update(task),
);

export function useTasks(projectId: ProjectId, owner: AgentRef, { active }: Activity = {}) {
  const store = taskStore(projectId, owner);
  return { ...useShared(store, active), refresh: store.refresh, update: store.update };
}

export function useTaskLog(
  projectId: ProjectId,
  owner: AgentRef,
  taskId: BackgroundTaskId,
  { enabled = true }: { enabled?: boolean } = {},
) {
  return useShared(logs.get(projectId, owner, taskId), enabled);
}
