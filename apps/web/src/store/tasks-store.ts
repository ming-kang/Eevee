import {
  type AgentRef,
  type BackgroundTaskId,
  isTerminalTaskStatus,
  type OwnedTask,
  type ProjectId,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import { client } from "../lib/client.ts";
import { type ProjectSnapshot, projectStore } from "./projects-store.ts";
import { agentKey, type Listener, SharedStore, StoreCache, useShared } from "./shared.ts";
import { TaskLogHub } from "./task-log.ts";
import { partitionTasks } from "./task-state.ts";

export { TaskLogHub, type TaskLogSnapshot } from "./task-log.ts";
export { mergeTaskRecords, partitionTasks } from "./task-state.ts";

export type TasksSnapshot = ReturnType<typeof partitionTasks<OwnedTask>> & {
  loading: boolean;
  loaded: boolean;
  ownerRevision: string;
  error?: unknown;
};

function taskWindow(previous: OwnedTask[], incoming: OwnedTask[]) {
  const result = partitionTasks(previous, incoming);
  if (result.finishedTasks.length <= 100) return result;
  const finishedTasks = result.finishedTasks.slice(0, 100);
  return { ...result, finishedTasks, tasks: [...result.activeTasks, ...finishedTasks] };
}

type Revisions = Pick<SharedStore<ProjectSnapshot>, "subscribe" | "getSnapshot">;
type TasksClient = Pick<EeveeClient, "listTasks" | "listProjectTasks" | "lookupTask">;
export class TasksStore extends SharedStore<TasksSnapshot> {
  #projectId: ProjectId;
  #owner: AgentRef | undefined;
  #api: TasksClient;
  #feed: () => Revisions;
  #signal?: AbortSignal;
  #timer?: ReturnType<typeof setTimeout>;
  #loading?: Promise<void>;
  #refreshAgain = false;
  #readers = 0;
  #writes = new Map<BackgroundTaskId, OwnedTask>();

  constructor(
    projectId: ProjectId,
    owner: AgentRef | undefined,
    api: TasksClient,
    feed: () => Revisions,
  ) {
    super({ ...partitionTasks([], []), loading: false, loaded: false, ownerRevision: "0:0" });
    this.#projectId = projectId;
    this.#owner = owner;
    this.#api = api;
    this.#feed = feed;
  }

  subscribeList = (listener: Listener) => {
    const upgrade = this.retained && !this.#readers;
    this.#readers++;
    const stop = this.subscribe(listener);
    if (upgrade) this.#invalidate();
    return () => {
      this.#readers--;
      stop();
    };
  };

  protected start(signal: AbortSignal) {
    this.#signal = signal;
    const feed = this.#feed();
    let last: string | undefined;
    const check = () => {
      const { revisions, seq, reconnects, connection } = feed.getSnapshot();
      if (seq === undefined && connection !== "error") return;
      const revision =
        this.#owner?.kind === "router" ? revisions?.routerTasks : revisions?.projectTasks;
      const ownerRevision = `${reconnects}:${revisions?.taskOwners ?? 0}`;
      if (ownerRevision !== this.getSnapshot().ownerRevision) {
        this.#writes.clear();
        this.patch({ ...partitionTasks([], []), loaded: false, ownerRevision });
      }
      const key = `${ownerRevision}:${revision ?? 0}`;
      if (key === last) return;
      last = key;
      this.#invalidate();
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

  #invalidate() {
    if (this.#loading) this.#refreshAgain = true;
    else void this.refresh();
  }

  update = (task: OwnedTask) => {
    if (
      this.#owner &&
      agentKey(this.#projectId, this.#owner) !== agentKey(this.#projectId, task.owner)
    )
      return;
    const { tasks } = this.getSnapshot();
    if (this.#loading && isTerminalTaskStatus(task.status)) this.#writes.set(task.id, task);
    this.patch(taskWindow(tasks, [task, ...tasks.filter((t) => t.id !== task.id)]));
  };

  refresh = (): Promise<void> => {
    const signal = this.#signal;
    if (!signal || signal.aborted) return Promise.resolve();
    if (this.#loading) return this.#loading;
    clearTimeout(this.#timer);
    this.patch({ loading: true, error: undefined });
    this.#loading = this.#read(
      signal,
      this.#readers === 0,
      this.getSnapshot().ownerRevision,
    ).finally(() => {
      if (signal.aborted) return;
      this.#loading = undefined;
      this.#writes.clear();
      if (this.#refreshAgain) {
        this.#refreshAgain = false;
        void this.refresh();
      }
    });
    return this.#loading;
  };

  async #read(signal: AbortSignal, activeOnly: boolean, ownerRevision: string) {
    const stale = () => signal.aborted || ownerRevision !== this.getSnapshot().ownerRevision;
    try {
      const owner = this.#owner;
      const tasks = owner
        ? (
            await this.#api.listTasks(
              this.#projectId,
              owner,
              activeOnly ? { status: "active", signal } : { limit: 100, signal },
            )
          ).tasks.map((task) => ({ ...task, owner }))
        : (
            await this.#api.listProjectTasks(
              this.#projectId,
              activeOnly ? { status: "active", signal } : { signal },
            )
          ).tasks;
      if (stale()) return;
      const { activeTasks, finishedTasks } = this.getSnapshot();
      const retained = activeOnly ? finishedTasks : [];
      if (!activeOnly && owner) {
        const reported = new Set(tasks.map((task) => task.id));
        const missing = activeTasks.filter((task) => !reported.has(task.id));
        const recovered = await Promise.allSettled(
          missing.map((task) => this.#api.lookupTask(this.#projectId, task.owner, task.id, signal)),
        );
        if (stale()) return;
        for (const result of recovered) {
          if (result.status === "fulfilled") retained.push(result.value.task);
        }
      }
      this.patch({
        ...taskWindow(this.getSnapshot().tasks, [...tasks, ...retained, ...this.#writes.values()]),
        loading: false,
        loaded: !activeOnly,
      });
    } catch (error) {
      if (!stale()) this.patch({ loading: false, error });
    }
  }
}

const lists = new StoreCache<TasksStore>(24);
export function taskStore(projectId: ProjectId, owner?: AgentRef) {
  return lists.get(
    owner ? agentKey(projectId, owner) : projectId,
    () => new TasksStore(projectId, owner, client, () => projectStore(projectId)),
  );
}
const logs = new TaskLogHub(client, (projectId, owner, task) => {
  const record = { ...task, owner };
  for (const store of [taskStore(projectId, owner), taskStore(projectId)]) {
    if (store.getSnapshot().tasks.some((item) => item.id === task.id)) store.update(record);
  }
});

export function useTaskLog(
  projectId: ProjectId,
  owner: AgentRef,
  taskId: BackgroundTaskId,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const store = logs.get(projectId, owner, taskId);
  return { ...useShared(store, enabled), reconnect: store.reconnect };
}
